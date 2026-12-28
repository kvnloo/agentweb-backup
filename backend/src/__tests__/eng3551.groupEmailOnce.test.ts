/**
 * ENG-3551: a CRM group email never reaches the same person twice, and a resume reaches only the people still owed it.
 *
 * Driven through the real routes and the real store, on an in-memory AW-Configs. Only the send itself (sendAsSender) is a stub.
 */
jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null) }));
jest.mock('../server', () => ({ io: { to: jest.fn().mockReturnValue({ emit: jest.fn() }), emit: jest.fn() }, app: {} }));
jest.mock('../controllers/templates', () => ({ createTemplate: jest.fn(), getTemplates: jest.fn(), getTemplate: jest.fn(), updateTemplate: jest.fn(), deleteTemplate: jest.fn(), publishTemplate: jest.fn() }));

const mockStore: { client: any } = { client: null };
jest.mock('aws-sdk', () => {
  const real = jest.requireActual('../__mocks__/aws-sdk').default;
  const DocumentClient = jest.fn(() => new Proxy({}, { get: (_t, op: string) => (...args: any[]) => mockStore.client[op](...args) }));
  const sdk = { ...real, DynamoDB: { ...real.DynamoDB, DocumentClient } };
  return { __esModule: true, ...sdk, default: sdk };
});

jest.mock('../services/db', () => ({
  crmDb: { getLeadListById: jest.fn(), getLeadsByListId: jest.fn(), findAllLeadsByEmail: jest.fn().mockResolvedValue([]) },
  taskDb: { getTaskById: jest.fn() },
  subscriberDb: { getAllTaskSubscribers: jest.fn() },
  userDb: { getUserById: jest.fn().mockResolvedValue({ userId: 'owner', emailDomains: [{ domain: 'test.com' }] }) },
  orgDb: { getOrgMembers: jest.fn().mockResolvedValue([]) },
}));
jest.mock('../services/crmAccessControl', () => ({ ...jest.requireActual('../services/crmAccessControl'), canAccessCrmList: jest.fn(async () => true), canDestructiveCrmList: jest.fn(async () => true) }));
jest.mock('../services/emailEventsDb', () => ({ emailEventsDb: { getEventsByEmailDomain: jest.fn(), getEventsByEmailDomainAndLeadEmail: jest.fn() } }));
jest.mock('../services/agentModeService', () => ({ agentModeService: { searchWeb: jest.fn() } }));
jest.mock('../utils/llmService', () => ({ createLLMService: jest.fn(), LLMService: jest.fn() }));
jest.mock('../services/mailingAddress', () => ({ ...jest.requireActual('../services/mailingAddress'), getMailingAddress: jest.fn(async () => 'Acme, 1 Main St, Austin TX') }));
jest.mock('../services/settingsService', () => {
  const senders = [
    { id: 'gm-1', email: 'a@test.com', fromName: 'A', senderType: 'gmail', connectedAccountId: 'a@test.com' },
    { id: 'gm-2', email: 'b@test.com', fromName: 'B', senderType: 'gmail', connectedAccountId: 'b@test.com' },
    { id: 'rs-1', email: 'news@test.com', fromName: 'News' },
  ];
  const getSetting = async () => ({ settingValue: JSON.stringify({ senders }) });
  return { settingsService: { getSetting, getSettingConsistent: getSetting, setSetting: jest.fn() } };
});
const mockStoppedAmong = jest.fn();
jest.mock('../services/outreachStop', () => ({ ...jest.requireActual('../services/outreachStop'), stoppedAmong: (...a: any[]) => mockStoppedAmong(...a) }));
jest.mock('../services/leadListAlertService', () => ({ leadListAlertService: { handleLeadEvent: jest.fn() } }));
jest.mock('../utils/s3Utils', () => ({ uploadFileToS3: jest.fn() }));
jest.mock('../middleware/auth', () => ({ authenticateToken: (_q: any, _s: any, next: any) => next(), AuthenticatedRequest: {} }));
const mockSend = jest.fn();
jest.mock('../services/sendAsSender', () => ({ ...jest.requireActual('../services/sendAsSender'), sendAsSender: (...a: any[]) => mockSend(...a) }));

import router from '../routes/crm';
import { crmDb } from '../services/db';
import { OutreachPausedError } from '../services/outreachPause';
import * as store from '../services/groupEmailPendingBatchService';
import { SenderDailyLimitExceededError } from '../services/senderUsageTracker';
import { InMemoryDynamo } from './helpers/inMemoryDynamo';

const TABLE = 'Dev-AW-Configs';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const T0 = new Date('2026-12-28T10:00:00.000Z').getTime();
const MAIL = { subject: 'Offer', htmlContent: '<p>Hi</p>' };
const FROM_GMAIL = { senderId: 'gm-1', senderEmail: 'a@test.com', senderName: 'A' };
const FROM_RESEND = { senderId: 'rs-1', senderEmail: 'news@test.com', senderName: 'News' };

let db: InMemoryDynamo;
let lists: Record<string, any[]>;
/** Every address handed to the sender and not refused by it, in order. */
let emailed: string[];

const people = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ leadId: `L${from + i}`, email: `p${from + i}@x.com` }));
const ids = (leads: any[]) => leads.map((l) => l.leadId);
const addresses = (leads: any[]) => leads.map((l) => l.email);

async function call(method: 'get' | 'post' | 'delete', path: string, body: any = {}, who: { user?: string; list?: string } = {}) {
  const layer = (router as any).stack.find((r: any) => r.route?.path === `/lists/:listId/group-email/${path}` && r.route?.methods?.[method]);
  const out: { status: number; body: any } = { status: 200, body: undefined };
  const res: any = { status: (s: number) => { out.status = s; return res; }, json: (b: any) => { out.body = JSON.parse(JSON.stringify(b)); return res; } };
  const userId = who.user ?? 'owner';
  await layer.route.stack[layer.route.stack.length - 1].handle({ user: { userId, email: `${userId}@test.com` }, params: { listId: who.list ?? 'list-1' }, query: {}, body }, res, jest.fn());
  return out;
}
const send = (body: any = {}, who?: { user?: string; list?: string }) => call('post', 'send', { ...FROM_GMAIL, ...MAIL, ...body }, who);
const pendingNow = async (user = 'owner') => (await call('get', 'pending', {}, { user })).body;
const tick = () => new Promise((r) => setImmediate(r));
/** Waits until no send holds the list any more. */
async function settled(user = 'owner') {
  for (let i = 0; i < 20000; i++) {
    if (!(await pendingNow(user)).backgroundStatus) return;
    await tick();
  }
  throw new Error('still sending');
}
const nobodyTwice = () => expect(emailed.length).toBe(new Set(emailed).size);
/** The nth send (1-based, counted from now) and every later one meets `err`. */
function stopAfter(n: number, err: Error) {
  let k = 0;
  mockSend.mockImplementation(async (_u: string, _s: any, m: any) => {
    if (++k > n) throw err;
    emailed.push(m.to);
  });
}
const normalSending = () => mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { emailed.push(m.to); });
const capped = () => new SenderDailyLimitExceededError('gm-1', 20);

beforeEach(() => {
  jest.useFakeTimers({ now: T0, doNotFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'nextTick', 'queueMicrotask', 'performance', 'hrtime'] });
  Object.assign((store as any).GROUP_EMAIL_STORE_RETRY ?? {}, { attempts: 8, baseDelayMs: 0, maxDelayMs: 0 });
  db = new InMemoryDynamo({ [TABLE]: { hash: 'userId', range: 'configId' } });
  mockStore.client = new db.documentClient();
  emailed = [];
  normalSending();
  mockStoppedAmong.mockResolvedValue(new Map());
  lists = { 'list-1': people(0, 60), 'list-2': people(0, 60) };
  (crmDb.getLeadListById as jest.Mock).mockImplementation(async (listId: string) => ({ listId, userId: 'owner' }));
  (crmDb.getLeadsByListId as jest.Mock).mockImplementation(async (listId: string) => ({ items: lists[listId], lastEvaluatedKey: undefined }));
  (crmDb.findAllLeadsByEmail as jest.Mock).mockResolvedValue([]);
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('ENG-3551 replay: the background send finishes, then a resume with the old ids arrives', () => {
  async function stoppedThenFinished() {
    stopAfter(20, capped());
    expect((await send()).status).toBe(202);
    await settled();
    const { batch } = await pendingNow();
    expect(batch.skippedLeadIds).toEqual(ids(people(20, 60)));
    normalSending();
    lists['list-1'] = people(0, 120); // still over 50, so the resume runs in the background too
    expect((await send({ leadIds: [...batch.skippedLeadIds, ...ids(people(60, 120))] })).status).toBeLessThan(500);
    await settled();
    return batch;
  }

  it('from an old tab (no resumeOf): nobody is emailed again', async () => {
    lists['list-1'] = people(0, 60);
    stopAfter(20, capped());
    await send();
    await settled();
    const { batch } = await pendingNow();
    normalSending();
    await send({ leadIds: batch.skippedLeadIds });
    await settled();
    expect(emailed).toHaveLength(60);
    await send({ leadIds: batch.skippedLeadIds });
    await settled();
    expect(emailed).toHaveLength(60);
    nobodyTwice();
  });

  it('naming what it resumes: answered as already sent', async () => {
    const batch = await stoppedThenFinished();
    const before = emailed.length;
    const late = await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt });
    expect(late).toEqual({ status: 200, body: { alreadySent: true, sent: 0, total: 0, message: expect.any(String) } });
    expect(emailed).toHaveLength(before);
    nobodyTwice();
  });
});

describe('one send per list at a time', () => {
  it.each([['in the request', 10], ['in the background', 60]])('a double click (%s) sends once and answers the other 409', async (_n, count) => {
    lists['list-1'] = people(0, count);
    const answers = await Promise.all([send(), send(), send()]);
    await settled();
    expect(answers.filter((a) => a.status === 409).map((a) => a.body.code)).toEqual(['GROUP_EMAIL_ALREADY_SENDING', 'GROUP_EMAIL_ALREADY_SENDING']);
    expect(emailed).toEqual(addresses(people(0, count)));
  });

  it("a teammate's running send is seen, and so is theirs that finished", async () => {
    let finish: () => void = () => undefined;
    mockSend.mockImplementationOnce(async (_u: string, _s: any, m: any) => { await new Promise<void>((r) => { finish = r; }); emailed.push(m.to); });
    expect((await send({}, { user: 'owner' })).status).toBe(202);
    for (let i = 0; i < 5; i++) await tick();
    expect((await send({}, { user: 'mate' })).body.code).toBe('GROUP_EMAIL_ALREADY_SENDING');
    expect((await pendingNow('mate')).backgroundStatus).toBe('running');
    finish();
    await settled();
    expect(await send({}, { user: 'mate' })).toEqual({ status: 409, body: { code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 60, notYetSentCount: 0, message: expect.any(String) } });
    expect(emailed).toHaveLength(60);
  });

  it('the loser is recognised from the message alone, which is all aws-sdk v2 gives', async () => {
    lists['list-1'] = people(0, 5);
    const transactWrite = mockStore.client.transactWrite.bind(mockStore.client);
    mockStore.client.transactWrite = (p: any) => ({
      promise: () => transactWrite(p).promise().catch((e: any) => {
        const codes = e.CancellationReasons.map((r: any) => r.Code ?? 'None').join(', ');
        throw Object.assign(new Error(`Transaction cancelled, please refer cancellation reasons for specific reasons [${codes}]`), { code: e.code });
      }),
    });
    const answers = await Promise.all([send(), send()]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(emailed).toHaveLength(5);
  });

  it.each([['with nothing else on the list', false], ['with another email waiting', true]])('the same email finishing between the reads and the claim of another request is still noticed (%s)', async (_n, otherWaiting) => {
    lists['list-1'] = people(0, 5);
    if (otherWaiting) {
      stopAfter(1, capped());
      await send({ subject: 'Other' });
      normalSending();
      await send({ subject: 'Third' }); // sets it aside, and finishes
      emailed = [];
    }
    const query = mockStore.client.query.bind(mockStore.client);
    let once = true;
    mockStore.client.query = (p: any) => ({
      promise: async () => {
        const answer = await query(p).promise();
        if (once && String(p.ExpressionAttributeValues[':from'] ?? '').startsWith('sent:2')) {
          once = false;
          expect((await send({}, { user: 'mate' })).body.sent).toBe(5);
        }
        return answer; // as it was before the teammate's send
      },
    });
    expect((await send()).body).toEqual(expect.objectContaining({ code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 5 }));
    expect(emailed).toHaveLength(5);
    const { batch, backgroundStatus } = await pendingNow(); // its claim was given back
    expect(backgroundStatus).toBeUndefined();
    expect(batch?.subject).toBe(otherWaiting ? 'Other' : undefined);
  });

  it('a resume in the second the run finishes: 409 before, already sent after', async () => {
    stopAfter(20, capped());
    await send();
    await settled();
    const { batch } = await pendingNow();
    let finish: () => void = () => undefined;
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => {
      if (m.to === 'p59@x.com') await new Promise<void>((r) => { finish = r; });
      emailed.push(m.to);
    });
    const running = send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt });
    while (emailed.length < 59) await tick();
    for (let i = 0; i < 5; i++) await tick();
    expect((await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt })).status).toBe(409);
    finish();
    await running;
    expect((await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt })).body.alreadySent).toBe(true);
    expect(emailed).toHaveLength(60);
    nobodyTwice();
  });
});

describe('resume', () => {
  const stopped = async (err: Error = capped(), at = 20) => {
    stopAfter(at, err);
    await send();
    await settled();
    normalSending();
    return (await pendingNow()).batch;
  };

  it.each([['the daily cap', capped(), 'daily_cap'], ['the outreach pause', new OutreachPausedError('gm-1'), 'outreach_paused']])('after %s: exactly the rest', async (_n, err, stopReason) => {
    const batch = await stopped(err);
    expect(batch).toEqual(expect.objectContaining({ skippedLeadIds: ids(people(20, 60)), sentSoFar: 20, totalOriginal: 60, stopReason }));
    expect(batch).not.toHaveProperty('backgroundRunId');
    jest.setSystemTime(T0 + 30 * HOUR);
    expect((await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt })).body.sent).toBe(40);
    expect(emailed).toEqual(addresses(people(0, 60)));
    expect(await pendingNow()).toEqual({ batch: null });
  });

  it('from two tabs at once: one sends', async () => {
    const batch = await stopped();
    const answers = await Promise.all([1, 2].map(() => send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt })));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    nobodyTwice();
    expect(emailed).toHaveLength(60);
  });

  it('that stops again, then the first tab resumes with its old ids: only the leads still owed', async () => {
    const batch = await stopped();
    stopAfter(15, capped());
    await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt });
    normalSending();
    const again = (await pendingNow()).batch;
    expect(again).toEqual(expect.objectContaining({ createdAt: batch.createdAt, sentSoFar: 35, totalOriginal: 60 }));
    expect((await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt })).body.sent).toBe(25);
    expect(emailed).toEqual(addresses(people(0, 60)));
  });

  it('after it was dismissed: nothing, also from an old tab for the people already emailed', async () => {
    const batch = await stopped();
    expect((await call('delete', 'pending')).status).toBe(200);
    expect((await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt })).body).toEqual(expect.objectContaining({ alreadySent: true, sent: 0 }));
    expect((await send()).body).toEqual(expect.objectContaining({ code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 20, notYetSentCount: 40 }));
    expect(emailed).toHaveLength(20);
  });

  it('after a crash: everyone but the lead that was being sent, and the old run cannot send again if it wakes up', async () => {
    let wake: (v?: unknown) => void = () => undefined;
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => {
      if (m.to === 'p20@x.com') await new Promise((r) => { wake = r; });
      emailed.push(m.to);
    });
    await send();
    while (emailed.length < 20) await tick();
    for (let i = 0; i < 5; i++) await tick();
    jest.setSystemTime(T0 + 3 * MIN);
    const { batch, backgroundStatus } = await pendingNow();
    expect(backgroundStatus).toBe('stalled');
    expect(batch).toEqual(expect.objectContaining({ sentSoFar: 20, totalOriginal: 60, skippedLeadIds: ids(people(21, 60)) }));
    normalSending();
    expect((await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt })).body.sent).toBe(39);
    wake();
    for (let i = 0; i < 20; i++) await tick();
    nobodyTwice();
    expect(emailed).toHaveLength(60); // p20 went out once, late, from the old run
    expect((await send()).body).toEqual(expect.objectContaining({ code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 60 }));
  });

  it('a run taken for dead that wakes up while the resume is sending stops, and one that wakes up first keeps the list', async () => {
    const wake: Record<string, (v?: unknown) => void> = {};
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => {
      if (['p20@x.com', 'p40@x.com'].includes(m.to)) await new Promise((r) => { wake[m.to] = r; });
      emailed.push(m.to);
    });
    await send();
    while (!wake['p20@x.com']) await tick();
    jest.setSystemTime(T0 + 3 * MIN);
    const { batch } = await pendingNow();

    // It writes progress again just before the resume's claim: the claim is refused and the resume finds it alive.
    const transactWrite = mockStore.client.transactWrite.bind(mockStore.client);
    mockStore.client.transactWrite = (p: any) => {
      mockStore.client.transactWrite = transactWrite;
      return { promise: async () => { const n = emailed.length; wake['p20@x.com'](); while (emailed.length < n + 3) await tick(); return transactWrite(p).promise(); } };
    };
    expect((await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt })).body.code).toBe('GROUP_EMAIL_ALREADY_SENDING');

    // It hangs again, at p40, and this time the resume gets the list.
    while (!wake['p40@x.com']) await tick();
    jest.setSystemTime(T0 + 6 * MIN);
    let hold: (v?: unknown) => void = () => undefined;
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { if (m.to === 'p45@x.com') await new Promise((r) => { hold = r; }); emailed.push(m.to); });
    const resumed = send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt });
    while (!emailed.includes('p44@x.com')) await tick();
    wake['p40@x.com']();
    for (let i = 0; i < 20; i++) await tick();
    expect(emailed).not.toContain('p46@x.com');
    hold();
    expect((await resumed).body.sent).toBe(19);
    nobodyTwice();
    expect(emailed).toHaveLength(60);
  });

  it('a crashed send that is dismissed still counts for the repeat question', async () => {
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { if (m.to === 'p5@x.com') await new Promise(() => undefined); emailed.push(m.to); });
    await send();
    while (emailed.length < 5) await tick();
    for (let i = 0; i < 5; i++) await tick();
    jest.setSystemTime(T0 + 3 * MIN);
    expect((await call('delete', 'pending')).status).toBe(200);
    expect(await pendingNow()).toEqual({ batch: null });
    expect((await send()).body).toEqual(expect.objectContaining({ alreadySentCount: 6, notYetSentCount: 54 }));
  });

  it('of failed leads: only those, and only once', async () => {
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { if (['p3@x.com', 'p59@x.com'].includes(m.to)) throw new Error('gmail 500'); emailed.push(m.to); });
    await send();
    await settled();
    normalSending();
    const { batch } = await pendingNow();
    expect(batch.skippedLeadIds).toEqual(['L3', 'L59']);
    expect((await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt })).body.sent).toBe(2);
    expect(emailed).toHaveLength(60);
    nobodyTwice();
  });

  it('leaves out leads deleted, unsubscribed or replied in between, and does not keep them owed', async () => {
    const batch = await stopped();
    lists['list-1'] = people(0, 60).filter((l) => l.leadId !== 'L30').map((l) => (l.leadId === 'L31' ? { ...l, unsubscribedFromGroupEmail: true } : l));
    mockStoppedAmong.mockResolvedValue(new Map([['p32@x.com', { at: 'x' }]]));
    const answer = await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt });
    expect(answer.body).toEqual(expect.objectContaining({ sent: 37, total: 37, skippedReplied: 1, skippedDoNotContact: 1 }));
    expect(emailed).not.toEqual(expect.arrayContaining(['p31@x.com']));
    expect(emailed).not.toEqual(expect.arrayContaining(['p32@x.com']));
    expect(await pendingNow()).toEqual({ batch: null });
  });

  it('when nobody still owed may be emailed any more: sends nothing and closes the record', async () => {
    const batch = await stopped();
    lists['list-1'] = people(0, 20);
    expect((await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt })).body).toEqual(expect.objectContaining({ sent: 0, total: 0 }));
    expect(await pendingNow()).toEqual({ batch: null });
  });

  it('with another sender, and by a teammate', async () => {
    const batch = await stopped();
    await send({ senderId: 'gm-2', senderEmail: 'b@test.com', senderName: 'B', leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt }, { user: 'mate' });
    expect(emailed).toEqual(addresses(people(0, 60)));
    expect(mockSend.mock.calls[mockSend.mock.calls.length - 1][1].id).toBe('gm-2');
  });

  it('with an edited subject: still only the leads owed', async () => {
    const batch = await stopped();
    await send({ subject: 'Offer, last day', leadIds: ids(people(0, 60)), resumeOf: batch.createdAt });
    await settled();
    expect(emailed).toEqual(addresses(people(0, 60)));
  });

  it('of some of the owed leads keeps the others owed', async () => {
    const batch = await stopped();
    expect((await send({ leadIds: ['L20', 'L21'], resumeOf: batch.createdAt })).body.sent).toBe(2);
    const left = (await pendingNow()).batch;
    expect(left).toEqual(expect.objectContaining({ createdAt: batch.createdAt, sentSoFar: 22, skippedLeadIds: ids(people(22, 60)) }));
    await send({ leadIds: left.skippedLeadIds, resumeOf: batch.createdAt });
    expect(emailed).toEqual(addresses(people(0, 60)));
  });

  it('from an old portal (no resumeOf), days later: only the rest', async () => {
    const batch = await stopped();
    jest.setSystemTime(T0 + 72 * HOUR);
    expect((await send({ leadIds: batch.skippedLeadIds })).body.sent).toBe(40);
    expect(emailed).toEqual(addresses(people(0, 60)));
  });
});

describe('records saved before this change', () => {
  const old = (over: any = {}) => ({
    configId: 'groupEmailPendingBatch:list-1', userId: 'owner', senderId: 'gm-1', senderEmail: 'a@test.com', senderName: 'A', ...MAIL,
    skippedLeadIds: ids(people(20, 60)), sentSoFar: 20, totalOriginal: 60, createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:10:00.000Z', stopReason: 'daily_cap', ...over,
  });

  it.each([["the list owner's", 'owner'], ["a teammate's own", 'mate']])('%s is shown and resumed once, then gone', async (_n, user) => {
    db.seed(TABLE, old({ userId: user }));
    const { userId: _u, configId: _c, ...stored } = old();
    const { batch } = await pendingNow(user);
    expect(batch).toEqual({ listId: 'list-1', ...stored });
    expect((await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt }, { user })).body.sent).toBe(40);
    expect(emailed).toEqual(addresses(people(20, 60)));
    expect(await pendingNow(user)).toEqual({ batch: null });
    expect((await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt }, { user })).body.alreadySent).toBe(true);
    expect(emailed).toHaveLength(40);
  });

  it('a whole-list send of the same email reaches only its owed leads, though who got it is not known', async () => {
    db.seed(TABLE, old());
    expect((await send()).body).toEqual(expect.objectContaining({ background: true, total: 40 }));
    await settled();
    expect(emailed).toEqual(addresses(people(20, 60)));
  });

  it('an old tab whose ids were all sent: refused as a repeat', async () => {
    db.seed(TABLE, old());
    expect((await send({ leadIds: ids(people(0, 20)) })).body).toEqual(expect.objectContaining({ code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 20, notYetSentCount: 0 }));
    expect(emailed).toEqual([]);
  });

  it('one that a send of the old version is still working on blocks another send, until it is stale', async () => {
    db.seed(TABLE, old({ backgroundRunId: 'old-run', backgroundHeartbeatAt: new Date(T0 - MIN).toISOString() }));
    expect((await send()).body.code).toBe('GROUP_EMAIL_ALREADY_SENDING');
    jest.setSystemTime(T0 + 5 * MIN);
    expect((await pendingNow()).backgroundStatus).toBe('stalled');
    await send({ leadIds: ids(people(20, 60)), resumeOf: old().createdAt });
    expect(emailed).toEqual(addresses(people(20, 60)));
  });

  it('can be dismissed', async () => {
    db.seed(TABLE, old());
    expect((await call('delete', 'pending')).status).toBe(200);
    expect(db.items(TABLE)).toEqual([]);
  });
});

describe('a repeat of the same email asks first', () => {
  beforeEach(() => { lists['list-1'] = people(0, 10); });

  it("new leads added later: 409 with the counts, 'skip' emails only them, 'send' emails everyone", async () => {
    await send();
    lists['list-1'] = people(0, 13);
    expect((await send()).body).toEqual({ code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 10, notYetSentCount: 3, message: expect.any(String) });
    expect((await send({ repeat: 'maybe' })).status).toBe(409); // not a choice: asked again
    expect(emailed).toHaveLength(10);
    expect((await send({ repeat: 'skip' })).body).toEqual(expect.objectContaining({ sent: 3, total: 3 }));
    expect(emailed).toEqual(addresses(people(0, 13)));
    expect((await send({ repeat: 'skip' })).body).toEqual(expect.objectContaining({ alreadySent: true, sent: 0, total: 0 }));
    expect((await send({ repeat: 'send' })).body.sent).toBe(13);
    expect(emailed).toHaveLength(26);
  });

  it('only the new leads named: not questioned', async () => {
    await send();
    lists['list-1'] = people(0, 13);
    expect((await send({ leadIds: ['L10', 'L11'] })).body.sent).toBe(2);
  });

  it('an edited subject or body, or another list, is not questioned', async () => {
    await send();
    expect((await send({ subject: 'Offer 2' })).body.sent).toBe(10);
    expect((await send({ htmlContent: '<p>Hello</p>' })).body.sent).toBe(10);
    lists['list-2'] = people(0, 10);
    expect((await send({}, { list: 'list-2' })).body.sent).toBe(10);
    expect((await send()).status).toBe(409); // the first one is still known after the others
  });

  it('is asked for 24 hours', async () => {
    await send();
    jest.setSystemTime(T0 + 23 * HOUR);
    expect((await send()).status).toBe(409);
    jest.setSystemTime(T0 + 25 * HOUR);
    expect((await send()).body.sent).toBe(10);
  });

  it('of an email still unfinished after days: everyone who got it is still known, and new leads can be added', async () => {
    stopAfter(4, capped());
    await send();
    normalSending();
    jest.setSystemTime(T0 + 72 * HOUR);
    lists['list-1'] = people(0, 12);
    expect((await send()).body).toEqual(expect.objectContaining({ code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 4, notYetSentCount: 8 }));
    expect((await send({ repeat: 'skip' })).body.sent).toBe(8);
    expect(emailed).toEqual(addresses(people(0, 12)));
    expect(await pendingNow()).toEqual({ batch: null });
  });

  it('sync leads that failed count as not sent', async () => {
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { if (m.to === 'p4@x.com') throw new Error('550'); emailed.push(m.to); });
    expect((await send()).body).toEqual(expect.objectContaining({ sent: 9, failed: 1, failedEmails: ['p4@x.com'] }));
    expect(await pendingNow()).toEqual({ batch: null }); // as before: a request's failures are reported, not kept
    normalSending();
    expect((await send()).body).toEqual(expect.objectContaining({ alreadySentCount: 9, notYetSentCount: 1 }));
    expect((await send({ repeat: 'skip' })).body.sent).toBe(1);
    nobodyTwice();
  });

  it.each([['the sent records', 'sent:2'], ['the pending records', 'pending:']])('when %s cannot be read: 503, nothing sent', async (_n, what) => {
    const query = mockStore.client.query.bind(mockStore.client);
    mockStore.client.query = (p: any) => (Object.values(p.ExpressionAttributeValues).some((v) => String(v).startsWith(what)) ? { promise: async () => { throw new Error('dynamo down'); } } : query(p));
    expect(await send()).toEqual({ status: 503, body: { code: 'repeat_unverified', message: expect.stringContaining('Nothing was sent') } });
    expect(emailed).toEqual([]);
  });
});

describe('another email while one is unfinished', () => {
  it('goes to everyone it names, and the unfinished one can still be resumed, exactly to the rest', async () => {
    stopAfter(20, capped());
    await send();
    await settled();
    normalSending();
    const first = (await pendingNow()).batch;
    emailed = [];
    jest.setSystemTime(T0 + HOUR);
    expect((await send({ subject: 'Quick note', leadIds: ['L0', 'L40'] }, { user: 'mate' })).body.sent).toBe(2);
    expect(emailed).toEqual(['p0@x.com', 'p40@x.com']);
    emailed = [];
    const shown = (await pendingNow()).batch;
    expect({ ...shown, updatedAt: first.updatedAt }).toEqual(first);
    expect((await send({ leadIds: first.skippedLeadIds, resumeOf: first.createdAt })).body.sent).toBe(40);
    expect(emailed).toEqual(addresses(people(20, 60)));
    expect(await pendingNow()).toEqual({ batch: null });
  });

  it('both unfinished: the newest is shown, each resumes to its own leads', async () => {
    stopAfter(20, capped());
    await send();
    await settled();
    jest.setSystemTime(T0 + HOUR);
    stopAfter(1, capped());
    await send({ subject: 'Second', leadIds: ids(people(0, 3)) });
    normalSending();
    const second = (await pendingNow()).batch;
    expect(second).toEqual(expect.objectContaining({ subject: 'Second', skippedLeadIds: ['L1', 'L2'] }));
    emailed = [];
    await send({ leadIds: ids(people(20, 60)), resumeOf: new Date(T0).toISOString() });
    expect(emailed).toEqual(addresses(people(20, 60)));
    emailed = [];
    await send({ subject: 'Second', leadIds: second.skippedLeadIds, resumeOf: second.createdAt });
    expect(emailed).toEqual(['p1@x.com', 'p2@x.com']);
    expect(await pendingNow()).toEqual({ batch: null });
  });
});

describe('storage', () => {
  const throttled = () => Object.assign(new Error('The level of configured provisioned throughput for the table was exceeded.'), { code: 'ProvisionedThroughputExceededException' });

  it('a throttled progress write is retried and never counts as a failed lead', async () => {
    const update = mockStore.client.update.bind(mockStore.client);
    let n = 0;
    mockStore.client.update = (p: any) => (++n % 3 ? { promise: async () => { throw throttled(); } } : update(p));
    await send();
    await settled();
    expect(emailed).toEqual(addresses(people(0, 60)));
    expect(await pendingNow()).toEqual({ batch: null });
  });

  it.each([['in the request', 10], ['in the background', 60]])('progress that cannot be saved at all (%s) stops the send, and the rest stays owed', async (_n, count) => {
    lists['list-1'] = people(0, count);
    const update = mockStore.client.update.bind(mockStore.client);
    let n = 0;
    mockStore.client.update = (p: any) => (++n > 5 ? { promise: async () => { throw throttled(); } } : update(p));
    const answer = await send();
    if (count === 10) expect(answer.body).toEqual(expect.objectContaining({ sent: 5, failed: 0, skippedLeadIds: ids(people(5, 10)), stoppedEarlyReason: expect.stringContaining('progress could not be saved') }));
    await settled();
    expect(emailed).toHaveLength(5);
    expect((await pendingNow()).batch).toEqual(expect.objectContaining({ skippedLeadIds: ids(people(5, count)), sentSoFar: 5, stopReason: 'progress_not_saved' }));
  });

  it('when who was emailed cannot be saved at the end, a resume or repeat still knows', async () => {
    lists['list-1'] = people(0, 10);
    const put = mockStore.client.put.bind(mockStore.client);
    mockStore.client.put = () => ({ promise: async () => { throw throttled(); } });
    expect((await send()).body.sent).toBe(10);
    mockStore.client.put = put;
    expect((await send()).body.code).toBe('GROUP_EMAIL_ALREADY_SENDING');
    jest.setSystemTime(T0 + 3 * MIN);
    expect(await pendingNow()).toEqual({ batch: null }); // nobody is owed
    expect((await send()).body).toEqual(expect.objectContaining({ code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 10 }));
    expect(emailed).toHaveLength(10);
  });

  it('when the claim cannot be saved: 503, nothing sent', async () => {
    mockStore.client.transactWrite = () => ({ promise: async () => { throw throttled(); } });
    expect((await send()).body.code).toBe('group_email_not_started');
    expect(emailed).toEqual([]);
  });

  it('a list over 5,000 leads: every item under 400 KB, per-lead writes under 1 KB, everyone once', async () => {
    const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    lists['list-1'] = Array.from({ length: 6000 }, (_, i) => ({ leadId: uuid(i), email: `p${i}@x.com` }));
    const biggest = { transactWrite: 0, update: 0, put: 0 };
    const bodyWrites: string[] = [];
    for (const op of ['transactWrite', 'update', 'put'] as const) {
      const real = mockStore.client[op].bind(mockStore.client);
      mockStore.client[op] = (p: any) => {
        for (const item of op === 'transactWrite' ? p.TransactItems : [p]) {
          const stored = item.Put?.Item ?? item.Item ?? item.ExpressionAttributeValues ?? {};
          biggest[op] = Math.max(biggest[op], Buffer.byteLength(JSON.stringify(stored)));
          if (stored.htmlContent) bodyWrites.push(op);
        }
        return real(p);
      };
    }
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { if (m.to === 'p5000@x.com') throw new Error('x'); emailed.push(m.to); });
    expect((await send({ htmlContent: `<p>${'x'.repeat(100_000)}</p>` })).status).toBe(202);
    while (emailed.length < 5999) await tick();
    await settled();
    expect(emailed).toHaveLength(5999);
    nobodyTwice();
    expect(biggest.transactWrite).toBeLessThan(400 * 1024);
    expect(biggest.put).toBeLessThan(400 * 1024);
    expect(biggest.update).toBeLessThan(1024);
    expect(bodyWrites).toHaveLength(2); // once at the start, once at the end (one failed lead is still owed)
    expect((await pendingNow()).batch.skippedLeadIds).toEqual([uuid(5000)]);
  }, 60000);

  it('too many leads for one record: refused clearly, nobody emailed, nobody silently dropped', async () => {
    lists['list-1'] = Array.from({ length: 12000 }, (_, i) => ({ leadId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, email: `p${i}@x.com` }));
    expect(await send()).toEqual({ status: 422, body: { code: 'group_email_too_large', message: expect.stringContaining('12000') } });
    expect(emailed).toEqual([]);
    expect(await pendingNow()).toEqual({ batch: null });
  });

  it('sent records are deleted after 60 days', async () => {
    lists['list-1'] = people(0, 3);
    await send();
    jest.setSystemTime(T0 + 61 * 24 * HOUR);
    await send({ subject: 'Later' });
    expect(db.items(TABLE)).toHaveLength(1);
  });
});

describe('one person, several leads', () => {
  const lead = (leadId: string, email: string, more: any = {}) => ({ leadId, email, ...more });
  const counts = async (body: any = {}) => ({
    preview: (await call('post', 'preview', body)).body,
    prepare: (await call('post', 'prepare', { ...MAIL, ...body })).body,
  });

  it.each([['in the request', 0], ['in the background', 60]])('the same address in other case or with spaces gets one email (%s), and every count agrees', async (_n, others) => {
    lists['list-1'] = [lead('A', 'Ann@X.com'), lead('B', 'bob@x.com'), lead('C', 'ann@x.com '), lead('D', 'ANN@x.com'), ...people(0, others)];
    const { preview, prepare } = await counts();
    expect(preview).toEqual(expect.objectContaining({ totalLeads: 4 + others, eligibleLeads: 2 + others, duplicateCount: 2 }));
    expect(prepare).toEqual(expect.objectContaining({ eligibleCount: 2 + others, readyCount: 2 + others, notReadyCount: 0, duplicateCount: 2 }));
    const answer = await send();
    expect(answer.status).toBe(others ? 202 : 200);
    expect(answer.body).toEqual(expect.objectContaining({ total: 2 + others, skippedDuplicate: 2 }));
    await settled();
    expect(emailed).toEqual(['Ann@X.com', 'bob@x.com', ...addresses(people(0, others))]);
    expect(JSON.stringify(db.items(TABLE))).not.toMatch(/@x\.com/i); // no plain addresses are kept
  });

  it('a duplicate that lacks a variable, or may not be emailed, never costs the person the email', async () => {
    const withName = { subject: 'Hi {{firstName}}' };
    lists['list-1'] = [lead('A', 'ann@x.com'), lead('B', 'Ann@x.com', { firstName: 'Ann' }), lead('C', 'bob@x.com', { firstName: 'Bob' }), lead('D', 'cy@x.com')];
    expect((await counts(withName)).prepare).toEqual(expect.objectContaining({
      eligibleCount: 3, readyCount: 2, notReadyCount: 1, duplicateCount: 1, variableCoverage: { firstName: { present: 2, missing: 1 } },
    }));
    expect((await send(withName)).body).toEqual(expect.objectContaining({ sent: 2, total: 2, skippedMissingVars: 2, skippedDuplicate: 0 }));
    expect(emailed).toEqual(['Ann@x.com', 'bob@x.com']);
    expect(mockSend.mock.calls[mockSend.mock.calls.length - 2][2].subject).toBe('Hi Ann');
  });

  it('ticking only the second of two leads with one address still emails the person', async () => {
    lists['list-1'] = [lead('A', 'ann@x.com'), lead('B', 'ann@x.com')];
    expect((await send({ leadIds: ['B'] })).body).toEqual(expect.objectContaining({ sent: 1, skippedDuplicate: 0 }));
  });

  it('the list imported again with new ids: asked about, and counted in people', async () => {
    lists['list-1'] = people(0, 10);
    await send();
    lists['list-1'] = [...people(0, 12).map((l) => ({ ...l, leadId: `new-${l.leadId}`, email: l.email.toUpperCase() })), lead('twin-0', 'p0@x.com'), lead('twin-11', 'p11@x.com')];
    expect((await send()).body).toEqual(expect.objectContaining({ code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 10, notYetSentCount: 2 }));
    expect((await send({ repeat: 'skip' })).body).toEqual(expect.objectContaining({ sent: 2, skippedDuplicate: 1 }));
    expect(emailed.slice(10)).toEqual(['P10@X.COM', 'P11@X.COM']);
    expect((await send({ repeat: 'send' })).body).toEqual(expect.objectContaining({ sent: 12, skippedDuplicate: 2 }));
  });

  it('a different email to the same person is not questioned', async () => {
    lists['list-1'] = [lead('A', 'ann@x.com')];
    await send();
    lists['list-1'] = [lead('B', 'ann@x.com')];
    expect((await send({ subject: 'Else' })).body.sent).toBe(1);
  });

  it('a send stopped between two leads of one person: the second is not owed, in the record nor by a resume that names it', async () => {
    lists['list-1'] = [lead('A', 'ann@x.com'), lead('B', 'bob@x.com'), lead('C', 'Ann@x.com'), lead('D', 'dan@x.com')];
    stopAfter(1, capped());
    expect((await send()).body.skippedLeadIds).toEqual(['B', 'D']);
    normalSending();
    const { batch } = await pendingNow();
    expect(batch.skippedLeadIds).toEqual(['B', 'D']);
    expect((await send({ leadIds: ['B', 'C', 'D'], resumeOf: batch.createdAt })).body.sent).toBe(2);
    expect(emailed).toEqual(['ann@x.com', 'bob@x.com', 'dan@x.com']);
  });

  it.each([['with the same text', {}], ['with an edited subject', { subject: 'Offer, last day' }]])('an owed lead whose address became that of somebody already emailed is no longer owed (resume %s)', async (_n, edit) => {
    lists['list-1'] = [lead('A', 'ann@x.com'), lead('B', 'bob@x.com'), lead('C', 'cy@x.com')];
    stopAfter(1, capped());
    await send();
    normalSending();
    const { batch } = await pendingNow();
    lists['list-1'] = [lead('A', 'ann@x.com'), lead('B', 'ann@x.com'), lead('C', 'cy@x.com')];
    jest.setSystemTime(T0 + 72 * HOUR);
    expect((await send({ ...edit, leadIds: ['B', 'C'], resumeOf: batch.createdAt })).body).toEqual(expect.objectContaining({ sent: 1, total: 1, skippedDuplicate: 1 }));
    expect(emailed).toEqual(['ann@x.com', 'cy@x.com']);
    expect(await pendingNow()).toEqual({ batch: null });
  });

  it('after a crash, the person the dead run was emailing is known by address', async () => {
    lists['list-1'] = [lead('A', 'ann@x.com'), lead('B', 'bob@x.com')];
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { if (m.to === 'bob@x.com') await new Promise(() => undefined); emailed.push(m.to); });
    void send();
    while (mockSend.mock.calls.filter((c) => c[2].to === 'bob@x.com').length === 0) await tick();
    jest.setSystemTime(T0 + 3 * MIN);
    lists['list-1'] = [lead('A2', 'ann@x.com'), lead('B2', 'bob@x.com'), lead('C2', 'cy@x.com')];
    normalSending();
    expect((await send()).body).toEqual(expect.objectContaining({ alreadySentCount: 2, notYetSentCount: 1 }));
  });

  it('emailing the person under a new lead takes their unnamed older lead off what is owed', async () => {
    lists['list-1'] = [lead('A', 'ann@x.com'), lead('B', 'bob@x.com'), lead('C', 'cy@x.com')];
    stopAfter(1, capped());
    await send();
    normalSending();
    lists['list-1'].push(lead('B2', 'Bob@x.com'));
    expect((await send({ leadIds: ['B2'] })).body.sent).toBe(1);
    expect((await pendingNow()).batch).toEqual(expect.objectContaining({ skippedLeadIds: ['C'], totalOriginal: 3, sentSoFar: 2 }));
  });

  describe('of an email saved before this change', () => {
    const old = (skippedLeadIds: string[], over: any = {}) => db.seed(TABLE, {
      userId: 'owner', configId: 'groupEmailPendingBatch:list-1', senderId: 'gm-1', senderEmail: 'a@test.com', senderName: 'A', ...MAIL,
      skippedLeadIds, sentSoFar: 1, totalOriginal: 4, createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:10:00.000Z', ...over,
    });
    const resume = (leadIds: string[], more: any = {}) => send({ leadIds, resumeOf: '2026-12-20T00:00:00.000Z', ...more });

    it('stopped between the two leads: the second is not emailed', async () => {
      lists['list-1'] = [lead('A', 'ann@x.com'), lead('B', 'bob@x.com'), lead('C', 'Ann@x.com')];
      old(['B', 'C']);
      expect((await resume(['B', 'C'])).body).toEqual(expect.objectContaining({ sent: 1, skippedDuplicate: 1 }));
      expect(emailed).toEqual(['bob@x.com']);
      expect(await pendingNow()).toEqual({ batch: null });
    });

    it('both still owed: one email', async () => {
      lists['list-1'] = [lead('A', 'ann@x.com'), lead('B', 'bob@x.com'), lead('C', 'Bob@x.com')];
      old(['B', 'C']);
      expect((await resume(['B', 'C'])).body).toEqual(expect.objectContaining({ sent: 1, skippedDuplicate: 1 }));
    });

    it('the other lead cannot have been emailed (added later, or without the variable): the owed one is', async () => {
      const named = { subject: 'Hi {{firstName}}' };
      lists['list-1'] = [lead('A', 'ann@x.com'), lead('B', 'ann@x.com', { firstName: 'Ann' }), lead('C', 'cy@x.com', { firstName: 'Cy' }), lead('D', 'cy@x.com', { firstName: 'Cy', createdAt: '2026-12-22T00:00:00.000Z' })];
      old(['B', 'C'], named);
      expect((await resume(['B', 'C'], named)).body.sent).toBe(2);
    });
  });
});

describe('who sees an unfinished email', () => {
  const access = jest.requireMock('../services/crmAccessControl');

  it('somebody who can only view the list gets how far it got, not the email or its sender', async () => {
    stopAfter(20, capped());
    await send();
    await settled();
    const full = (await pendingNow('mate')).batch;
    expect(full).toEqual(expect.objectContaining({ subject: 'Offer', htmlContent: '<p>Hi</p>', senderEmail: 'a@test.com' }));
    access.canDestructiveCrmList.mockResolvedValueOnce(false);
    expect((await pendingNow('viewer')).batch).toEqual({
      listId: 'list-1', skippedLeadIds: full.skippedLeadIds, sentSoFar: 20, totalOriginal: 60, createdAt: full.createdAt, updatedAt: full.updatedAt, stopReason: 'daily_cap',
    });
  });

  it('somebody without access to the list gets nothing', async () => {
    access.canAccessCrmList.mockResolvedValueOnce(false);
    expect(await call('get', 'pending', {}, { user: 'stranger' })).toEqual({ status: 403, body: { message: expect.any(String) } });
  });
});

it('a Resend sender with more than 50 leads sends in the request, under the same claim', async () => {
  const answers = await Promise.all([send(FROM_RESEND), send(FROM_RESEND)]);
  expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
  expect(answers.find((a) => a.status === 200)!.body).toEqual(expect.objectContaining({ sent: 60, total: 60, failed: 0 }));
  expect(emailed).toEqual(addresses(people(0, 60)));
  expect((await send(FROM_RESEND)).body.code).toBe('GROUP_EMAIL_REPEAT');
});

it('prepare counts only the ticked leads; an empty selection means the whole list, as in preview and send', async () => {
  const prepare = (body: any) => call('post', 'prepare', { ...MAIL, ...body }).then((r) => r.body.eligibleCount);
  expect(await prepare({ leadIds: ['L1', 'L2'] })).toBe(2);
  expect(await prepare({ leadIds: [] })).toBe(60);
  expect(await prepare({})).toBe(60);
});
