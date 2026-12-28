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
  crmDb: { getLeadListById: jest.fn(), getLeadById: jest.fn(), getLeadsByListId: jest.fn(), findAllLeadsByEmail: jest.fn().mockResolvedValue([]) },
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
import { markNotSent } from '../services/sendOutcome';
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
/** A send the provider refused for this one address: certainly not sent. */
const refused = (why = 'mailbox unavailable') => markNotSent(Object.assign(new Error(why), { statusCode: 422 }));
const capped = () => new SenderDailyLimitExceededError('gm-1', 20);

beforeEach(() => {
  jest.useFakeTimers({ now: T0, doNotFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'nextTick', 'queueMicrotask', 'performance', 'hrtime'] });
  Object.assign((store as any).GROUP_EMAIL_STORE_RETRY ?? {}, { attempts: 8, baseDelayMs: 0, maxDelayMs: 0 });
  db = new InMemoryDynamo({ [TABLE]: { hash: 'userId', range: 'configId', indexes: { ConfigIdIndex: { hash: 'configId' } } } });
  mockStore.client = new db.documentClient();
  emailed = [];
  normalSending();
  mockStoppedAmong.mockResolvedValue(new Map());
  lists = { 'list-1': people(0, 60), 'list-2': people(0, 60) };
  (crmDb.getLeadListById as jest.Mock).mockImplementation(async (listId: string) => ({ listId, userId: 'owner' }));
  (crmDb.getLeadsByListId as jest.Mock).mockImplementation(async (listId: string) => ({ items: lists[listId], lastEvaluatedKey: undefined }));
  (crmDb.getLeadById as jest.Mock).mockImplementation(async (listId: string, leadId: string) => lists[listId].find((l) => l.leadId === leadId) ?? null);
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
    expect(late).toEqual({ status: 200, body: { alreadySent: true, sent: 0, total: 0, uncertainCount: 0, message: expect.stringContaining('already finished or was dismissed') } });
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
    expect(await send({}, { user: 'mate' })).toEqual({ status: 409, body: { code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 60, uncertainCount: 0, notYetSentCount: 0, message: expect.any(String) } });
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
        if (once && String(p.ExpressionAttributeValues[':from'] ?? '').startsWith('ended:2')) {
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
    expect((await send()).body).toEqual(expect.objectContaining({ code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 59, uncertainCount: 1, notYetSentCount: 0 }));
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
    expect(await pendingNow()).toEqual({ batch: null, lastFinished: expect.objectContaining({ sentSoFar: 5, totalOriginal: 60, uncertainSoFar: 1, uncertainLeadIds: ['L5'], subject: 'Offer' }) });
    expect((await send()).body).toEqual(expect.objectContaining({ alreadySentCount: 5, uncertainCount: 1, notYetSentCount: 54 }));
  });

  it('of failed leads: only those, and only once', async () => {
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { if (['p3@x.com', 'p59@x.com'].includes(m.to)) throw refused(); emailed.push(m.to); });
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
    expect((await send()).body).toEqual(expect.objectContaining({ code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 0, uncertainCount: 20, notYetSentCount: 40 }));
    expect((await send({ repeat: 'skip' })).body).toEqual(expect.objectContaining({ background: true, total: 40, skippedMaybeSent: 20 }));
    await settled();
    expect(emailed).toEqual(addresses(people(20, 60)));
  });

  it('an old tab whose ids were all sent: refused as a repeat', async () => {
    db.seed(TABLE, old());
    expect((await send({ leadIds: ids(people(0, 20)) })).body).toEqual(expect.objectContaining({ code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 0, uncertainCount: 20, notYetSentCount: 0 }));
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
    expect(await pendingNow()).toEqual({ batch: null });
    expect((await send()).body).toEqual(expect.objectContaining({ uncertainCount: 20, notYetSentCount: 40 })); // those it may have reached are asked about
  });
});

describe('a repeat of the same email asks first', () => {
  beforeEach(() => { lists['list-1'] = people(0, 10); });

  it("new leads added later: 409 with the counts, 'skip' emails only them, 'send' emails everyone", async () => {
    await send();
    lists['list-1'] = people(0, 13);
    expect((await send()).body).toEqual({ code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 10, uncertainCount: 0, notYetSentCount: 3, message: expect.any(String) });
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
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { if (m.to === 'p4@x.com') throw refused(); emailed.push(m.to); });
    expect((await send()).body).toEqual(expect.objectContaining({ sent: 9, failed: 1, failedEmails: ['p4@x.com'] }));
    expect(await pendingNow()).toEqual({ batch: null }); // as before: a request's failures are reported, not kept
    normalSending();
    expect((await send()).body).toEqual(expect.objectContaining({ alreadySentCount: 9, notYetSentCount: 1 }));
    expect((await send({ repeat: 'skip' })).body.sent).toBe(1);
    nobodyTwice();
  });

  it.each([['the sent records', 'sent:'], ['the end markers', 'ended:2'], ['the pending records', 'pending:'], ['old records', 'groupEmailPendingBatch:']])('when %s cannot be read: 503, nothing sent', async (_n, what) => {
    await send();
    emailed = [];
    const get = mockStore.client.get.bind(mockStore.client);
    mockStore.client.get = (p: any) => (String(p.Key.configId).startsWith(what) ? { promise: async () => { throw new Error('dynamo down'); } } : get(p));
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
    expect((await send()).body).toEqual(expect.objectContaining({ code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 9, uncertainCount: 1 })); // of the last one only its start is known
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
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { if (m.to === 'p5000@x.com') throw refused(); emailed.push(m.to); });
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

  it('what ended over a day ago is deleted, unless an older email is unfinished', async () => {
    lists['list-1'] = people(0, 3);
    await send();
    jest.setSystemTime(T0 + 26 * HOUR);
    stopAfter(1, capped());
    await send({ subject: 'Later' });
    normalSending();
    const kinds = () => db.items(TABLE).map((i) => i.configId.split(':')[0]).sort();
    expect(kinds()).toEqual(['pending', 'sent']);
    await send({ subject: 'Third' });
    jest.setSystemTime(T0 + 80 * HOUR);
    await send({ subject: 'Fourth' });
    expect(kinds()).toEqual(['ended', 'ended', 'pending', 'pending', 'sent', 'sent', 'sent']); // 'Third' is kept for a resume of 'Later'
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
    expect((await send({ repeat: 'skip' })).body).toEqual(expect.objectContaining({ sent: 2, skippedDuplicate: 2, skippedAlreadySent: 10 }));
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
    expect((await send()).body).toEqual(expect.objectContaining({ alreadySentCount: 1, uncertainCount: 1, notYetSentCount: 1 }));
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
      expect((await resume(['B', 'C'])).body).toEqual(expect.objectContaining({ sent: 1, skippedDuplicate: 0, skippedMaybeSent: 1 })); // not proven, so not called a duplicate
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

describe('what is remembered, and until when (the model in the store)', () => {
  const parts = async (hours: number[], cap: number) => {
    let batch: any = null;
    for (const h of hours) {
      jest.setSystemTime(T0 + h * HOUR);
      stopAfter(cap, capped());
      await send(batch ? { leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt } : {});
      await settled();
      batch = (await pendingNow()).batch;
    }
    normalSending();
  };

  it('an email that took days is remembered whole for 24 hours after its end', async () => {
    await parts([0, 25, 50], 20);
    expect(await pendingNow()).toEqual({ batch: null });
    expect((await send()).body).toEqual(expect.objectContaining({ alreadySentCount: 60, notYetSentCount: 0 }));
    expect((await send({ repeat: 'skip' })).body.alreadySent).toBe(true);
    jest.setSystemTime(T0 + 73 * HOUR);
    expect((await send()).status).toBe(409);
    expect(emailed).toHaveLength(60);
    jest.setSystemTime(T0 + 75 * HOUR);
    expect((await send()).status).toBe(202);
  });

  it('stopped, dismissed 25 hours later: the 24 hours run from the dismissal', async () => {
    await parts([0], 20);
    jest.setSystemTime(T0 + 25 * HOUR);
    await call('delete', 'pending');
    expect((await send()).body).toEqual(expect.objectContaining({ alreadySentCount: 20, notYetSentCount: 40 }));
    jest.setSystemTime(T0 + 50 * HOUR);
    expect((await send()).body.total).toBe(60);
  });

  it('a send that may have gone out is not owed, not sent again, and told', async () => {
    lists['list-1'] = people(0, 4);
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => {
      if (m.to === 'p1@x.com') throw new Error('socket hang up');
      if (m.to === 'p2@x.com') throw refused();
      emailed.push(m.to);
    });
    expect((await send()).body).toEqual(expect.objectContaining({ total: 4, sent: 2, failed: 1, failedEmails: ['p2@x.com'], uncertain: 1, uncertainEmails: ['p1@x.com'], skippedLeadIds: [] }));
    normalSending();
    expect((await pendingNow()).lastFinished).toEqual(expect.objectContaining({ uncertainSoFar: 1, uncertainLeadIds: ['L1'] }));
    expect((await send()).body).toEqual(expect.objectContaining({ alreadySentCount: 2, uncertainCount: 1, notYetSentCount: 1 }));
    expect((await send({ repeat: 'skip' })).body).toEqual(expect.objectContaining({ sent: 1, skippedMaybeSent: 1, skippedAlreadySent: 2 }));
    expect((await send({ leadIds: ['L1'] })).body).toEqual(expect.objectContaining({ code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 0, uncertainCount: 1, notYetSentCount: 0 }));
    expect(emailed).not.toContain('p1@x.com');
  });

  it('in the background: refused leads are owed, uncertain ones are shown and are not', async () => {
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => {
      if (m.to === 'p1@x.com') throw new Error('timeout');
      if (m.to === 'p2@x.com') throw refused();
      emailed.push(m.to);
    });
    await send();
    await settled();
    const { batch } = await pendingNow();
    expect(batch).toEqual(expect.objectContaining({ skippedLeadIds: ['L2'], sentSoFar: 58, uncertainSoFar: 1, uncertainLeadIds: ['L1'] }));
    normalSending();
    await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt });
    expect((await pendingNow()).lastFinished).toEqual(expect.objectContaining({ uncertainLeadIds: ['L1'], sentSoFar: 59 }));
  });

  it("a resume leaves out people who got the text from a teammate's old email or through an edit", async () => {
    // V1 stops at 20. V2 goes to everyone. V1 is resumed with its text changed to V2.
    await parts([0], 20);
    const v1 = (await pendingNow()).batch;
    jest.setSystemTime(T0 + HOUR);
    await send({ subject: 'V2', leadIds: ids(people(0, 58)) });
    await settled();
    jest.setSystemTime(T0 + 100 * HOUR); // however long ago
    emailed = [];
    expect((await send({ subject: 'V2', leadIds: v1.skippedLeadIds, resumeOf: v1.createdAt })).body).toEqual(expect.objectContaining({ sent: 2, total: 2, skippedAlreadySent: 38 }));
    expect(emailed).toEqual(['p58@x.com', 'p59@x.com']);
    expect(await pendingNow()).toEqual({ batch: null });
  });

  it('an email changed to a text that people got before it was created does not repeat that either', async () => {
    lists['list-1'] = people(0, 10);
    await send({ subject: 'V2', leadIds: ids(people(0, 8)) });
    jest.setSystemTime(T0 + HOUR);
    stopAfter(3, capped());
    await send();
    normalSending();
    const v1 = (await pendingNow()).batch;
    emailed = [];
    expect((await send({ subject: 'V2', leadIds: v1.skippedLeadIds, resumeOf: v1.createdAt })).body).toEqual(expect.objectContaining({ sent: 2, skippedAlreadySent: 5 }));
    expect(emailed).toEqual(['p8@x.com', 'p9@x.com']);
  });

  it("a teammate's old email is seen by everybody, and one resumed after the same text went out reaches nobody twice", async () => {
    const seed = (userId: string, skippedLeadIds: string[], createdAt: string) => db.seed(TABLE, {
      userId, configId: 'groupEmailPendingBatch:list-1', senderId: 'gm-1', senderEmail: 'a@test.com', senderName: 'A', ...MAIL,
      skippedLeadIds, sentSoFar: 60 - skippedLeadIds.length, totalOriginal: 60, createdAt, updatedAt: createdAt,
    });
    seed('other-mate', ids(people(20, 60)), '2026-12-27T00:00:00.000Z');
    expect((await pendingNow('owner')).batch.createdAt).toBe('2026-12-27T00:00:00.000Z');
    expect((await send({ repeat: 'send' })).body.total).toBe(60);
    await settled();
    expect((await send({ leadIds: ids(people(20, 60)), resumeOf: '2026-12-27T00:00:00.000Z' }, { user: 'other-mate' })).body.alreadySent).toBe(true);
    expect(emailed).toHaveLength(60);
  });

  it('an old email that finishes: those it reached before are said to be unknown, and are never offered as "the others"', async () => {
    db.seed(TABLE, {
      userId: 'owner', configId: 'groupEmailPendingBatch:list-1', senderId: 'gm-1', senderEmail: 'a@test.com', senderName: 'A', ...MAIL,
      skippedLeadIds: ids(people(20, 60)), sentSoFar: 20, totalOriginal: 60, createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:10:00.000Z',
    });
    await send({ leadIds: ids(people(20, 60)), resumeOf: '2026-12-20T00:00:00.000Z' });
    expect((await send()).body).toEqual(expect.objectContaining({ code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 40, uncertainCount: 20, notYetSentCount: 0, message: expect.stringContaining('cannot tell') }));
    expect((await send({ repeat: 'skip' })).body).toEqual(expect.objectContaining({ alreadySent: true, total: 0, uncertainCount: 20 }));
    lists['list-1'].push({ leadId: 'new', email: 'new@x.com', createdAt: '2026-12-28T09:00:00.000Z' });
    expect((await send({ repeat: 'skip' })).body).toEqual(expect.objectContaining({ total: 1, skippedMaybeSent: 20 }));
    await settled();
    expect(emailed).toHaveLength(41);
  });

  it('a corrected address gets the email', async () => {
    lists['list-1'] = people(0, 3);
    await send();
    lists['list-1'][1] = { ...lists['list-1'][1], email: 'right@x.com' };
    expect((await send()).body).toEqual(expect.objectContaining({ alreadySentCount: 2, notYetSentCount: 1 }));
    expect((await send({ repeat: 'skip' })).body.sent).toBe(1);
    expect(emailed[3]).toBe('right@x.com');
  });

  it('new leads after an edited resume stopped: they get it, and nothing is claimed about them', async () => {
    await parts([0], 20);
    const v1 = (await pendingNow()).batch;
    stopAfter(5, capped());
    await send({ subject: 'V2', leadIds: v1.skippedLeadIds, resumeOf: v1.createdAt });
    normalSending();
    lists['list-1'] = people(0, 62);
    expect((await send({ subject: 'V2', leadIds: ['L60', 'L61'] })).body).toEqual(expect.objectContaining({ sent: 2, total: 2 }));
    const left = (await pendingNow()).batch;
    expect(left).toEqual(expect.objectContaining({ createdAt: v1.createdAt, skippedLeadIds: ids(people(25, 60)) }));
    expect((await send({ subject: 'V2', leadIds: left.skippedLeadIds, resumeOf: left.createdAt })).body.sent).toBe(35);
    nobodyTwice();
  });

  it('a new send to everyone of the text an email was changed to also reaches those who got the first text', async () => {
    await parts([0], 20);
    const v1 = (await pendingNow()).batch;
    stopAfter(5, capped());
    await send({ subject: 'V2', leadIds: v1.skippedLeadIds, resumeOf: v1.createdAt });
    normalSending();
    emailed = [];
    expect((await send({ subject: 'V2', repeat: 'skip' })).body).toEqual(expect.objectContaining({ total: 55, skippedAlreadySent: 5 }));
    await settled();
    expect(emailed).toEqual([...addresses(people(0, 20)), ...addresses(people(25, 60))]);
    expect(await pendingNow()).toEqual({ batch: null }); // everyone it still owed has it now
  });

  it('unfinished emails do not pile up, and one that is dropped is still remembered', async () => {
    lists['list-1'] = people(0, 3);
    for (let n = 0; n < 9; n++) {
      jest.setSystemTime(T0 + n * MIN);
      stopAfter(1, capped());
      await send({ subject: `Email ${n}` });
    }
    normalSending();
    const waiting = () => db.items(TABLE).filter((i) => i.configId.startsWith('pending:waiting:')).map((i) => i.subject).sort();
    expect(waiting()).toEqual(['Email 3', 'Email 4', 'Email 5', 'Email 6', 'Email 7']);
    expect((await send({ subject: 'Email 0' })).body).toEqual(expect.objectContaining({ alreadySentCount: 1, notYetSentCount: 2 }));
    jest.setSystemTime(T0 + 31 * 24 * HOUR);
    await send({ subject: 'Much later' });
    expect(waiting()).toEqual(['Email 8']); // the slot's own is set aside now; the others are over 30 days old
    expect((await send({ subject: 'Email 7' })).body).toEqual(expect.objectContaining({ alreadySentCount: 1, notYetSentCount: 2 }));
  });

  it('a delayed copy of an earlier progress write does not move it back', async () => {
    const late: any[] = [];
    const update = mockStore.client.update.bind(mockStore.client);
    mockStore.client.update = (p: any) => { late.push(p); return update(p); };
    let hang = true;
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { if (hang && m.to === 'p10@x.com') await new Promise(() => undefined); emailed.push(m.to); });
    await send();
    while (late.length < 11) await tick();
    await expect(update(late[4]).promise()).rejects.toMatchObject({ code: 'ConditionalCheckFailedException' });
    hang = false;
    jest.setSystemTime(T0 + 3 * MIN);
    const { batch } = await pendingNow();
    await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt });
    nobodyTwice();
  });

  it('deleting the list deletes everything about its group emails, of every version', async () => {
    db.seed(TABLE, { userId: 'mate', configId: 'groupEmailPendingBatch:list-1', skippedLeadIds: ['L1'], updatedAt: 'x', createdAt: 'c', subject: 'Old', htmlContent: 'x' });
    await parts([0], 20);
    await send({ subject: 'Second', leadIds: ['L1'] }, { list: 'list-2' });
    lists['list-2'] = people(0, 3);
    await send({ subject: 'Third' }, { list: 'list-2' });
    await store.deleteGroupEmailRecords('list-1');
    expect(new Set(db.items(TABLE).map((i) => i.userId))).toEqual(new Set(['__system__:groupEmail:list-2']));
  });
});

/** Pauses of the send take no time, but move the clock. */
function pausesAtOnce(pauses: number[] = []) {
  const real = global.setTimeout;
  jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...rest: any[]) => {
    if (!ms || ms < 1000) return real(fn, ms, ...rest);
    pauses.push(ms);
    jest.setSystemTime(Date.now() + ms);
    return setImmediate(fn) as any;
  }) as any);
  return pauses;
}

describe('an outage does not use up the list', () => {
  beforeEach(() => { pausesAtOnce(); });
  const down = (code: string) => markNotSent(Object.assign(new Error(`getaddrinfo ${code}`), { code }));
  const failFrom = (from: number, err: () => Error, until = Infinity) => {
    let n = 0;
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { n++; if (n > from && n <= until) throw err(); emailed.push(m.to); });
  };

  it.each([
    ['no connection', () => down('ENOTFOUND'), { failed: 6, uncertain: 0, stopReason: 'provider_unreachable' }],
    ['no answer', () => new Error('socket hang up'), { failed: 0, uncertain: 3, stopReason: 'provider_unreachable' }],
    ['the login revoked', () => markNotSent(Object.assign(new Error('Gmail access was revoked'), { statusCode: 401 })), { failed: 3, uncertain: 0, stopReason: 'sender_refused' }],
  ])('in the background, %s after 50 of 300: stops, everyone else is still owed, and a resume reaches them', async (_n, err, want) => {
    lists['list-1'] = people(0, 300);
    failFrom(50, err);
    mockSend.mockClear();
    await send();
    await settled();
    const { batch } = await pendingNow();
    expect(mockSend).toHaveBeenCalledTimes(50 + want.failed + want.uncertain);
    expect(batch).toEqual(expect.objectContaining({ sentSoFar: 50, stopReason: want.stopReason, skippedLeadIds: ids(people(want.failed ? 50 : 53, 300)) }));
    expect(batch.uncertainSoFar ?? 0).toBe(want.uncertain);
    normalSending();
    await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt });
    await settled();
    expect(emailed).toHaveLength(300 - want.uncertain);
    nobodyTwice();
  });

  it('in the request: the same, and the answer says so', async () => {
    lists['list-1'] = people(0, 20);
    failFrom(5, () => down('ECONNREFUSED'));
    const { body } = await send(FROM_RESEND);
    expect(body).toEqual(expect.objectContaining({ sent: 5, failed: 4, uncertain: 0, skippedDueToLimit: 15, skippedLeadIds: ids(people(5, 20)), stoppedEarlyReason: expect.stringContaining('could not be reached') }));
    const { batch } = await pendingNow();
    expect(batch).toEqual(expect.objectContaining({ stopReason: 'provider_unreachable', skippedLeadIds: ids(people(5, 20)) }));
    normalSending();
    expect((await send({ ...FROM_RESEND, leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt })).body.sent).toBe(15);
    expect(emailed).toEqual(addresses(people(0, 20)));
  });

  it('a short one in the request does not stop it, and whoever it hit is still owed', async () => {
    lists['list-1'] = people(0, 10);
    failFrom(4, () => down('EAI_AGAIN'), 6);
    expect((await send()).body).toEqual(expect.objectContaining({ sent: 8, failed: 2, stoppedEarlyReason: null, skippedLeadIds: ['L4', 'L5'], skippedDueToLimit: 2 }));
    expect((await pendingNow()).batch.skippedLeadIds).toEqual(['L4', 'L5']);
  });

  it('refused addresses in a row are not an outage', async () => {
    failFrom(4, refused, 14);
    await send();
    await settled();
    expect(emailed).toHaveLength(50);
    expect((await pendingNow()).batch).toEqual(expect.objectContaining({ skippedLeadIds: ids(people(4, 14)) }));
    expect((await pendingNow()).batch).not.toHaveProperty('stopReason');
  });

  it('an outage right from the start: nobody is asked about, the whole list is owed', async () => {
    lists['list-1'] = people(0, 10);
    failFrom(0, () => down('ENOTFOUND'));
    await send();
    normalSending();
    expect((await send()).body.sent).toBe(10);
    expect(emailed).toEqual(addresses(people(0, 10)));
  });
});

describe('a glitch does not stop a long send', () => {
  const down = () => markNotSent(Object.assign(new Error('getaddrinfo ENOTFOUND x'), { code: 'ENOTFOUND' }));
  const quota = (retryAfter?: string) => markNotSent(Object.assign(new Error('slow down'), { httpStatus: 429, retryAfter }));
  /** Sends from the 51st on fail, `count` times in a row. */
  const glitch = (count: number, err: () => Error, after = 50) => {
    let n = 0;
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { n++; if (n > after && n <= after + count) throw err(); emailed.push(m.to); });
  };
  beforeEach(() => { lists['list-1'] = people(0, 200); });

  it.each([
    [1, [], 199, null], [2, [], 198, null], [3, [5000], 197, null], [4, [5000, 30000], 196, null], [5, [5000, 30000, 60000], 195, null],
    [6, [5000, 30000, 60000], 50, 'provider_unreachable'], [10, [5000, 30000, 60000], 50, 'provider_unreachable'],
  ])('%i failures without a connection: pauses %j, %i of 200 delivered', async (count, want, delivered, stopReason) => {
    const pauses = pausesAtOnce();
    glitch(count, down);
    await send();
    await settled();
    expect(pauses).toEqual(want);
    expect(emailed).toHaveLength(delivered);
    const { batch } = await pendingNow();
    expect(batch.stopReason ?? null).toBe(stopReason);
    expect(batch.skippedLeadIds).toHaveLength(200 - delivered); // everyone else is owed: nobody is uncertain
    expect(batch).not.toHaveProperty('uncertainSoFar');
    nobodyTwice();
  });

  it('a success between two glitches starts the count again', async () => {
    const pauses = pausesAtOnce();
    let n = 0;
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { n++; if (n % 6 !== 0) throw down(); emailed.push(m.to); });
    await send();
    await settled();
    expect(pauses.slice(0, 6)).toEqual([5000, 30000, 60000, 5000, 30000, 60000]);
    expect(emailed).toHaveLength(33);
  });

  it('sends that may have gone out: stops at the third, also while it tries again after a pause; never more than three uncertain', async () => {
    const pauses = pausesAtOnce();
    glitch(200, () => new Error('timeout'));
    await send();
    await settled();
    expect(pauses).toEqual([]);
    expect((await pendingNow()).batch).toEqual(expect.objectContaining({ uncertainSoFar: 3, stopReason: 'provider_unreachable' }));

    let n = 0;
    mockSend.mockImplementation(async () => { throw ++n <= 3 ? down() : new Error('timeout'); });
    await send({ subject: 'Second' });
    await settled();
    expect(pauses).toEqual([5000]);
    expect((await pendingNow()).batch).toEqual(expect.objectContaining({ subject: 'Second', uncertainSoFar: 1, stopReason: 'provider_unreachable' }));
  });

  it('a sender that may not send is not waited for', async () => {
    const pauses = pausesAtOnce();
    glitch(200, () => markNotSent(Object.assign(new Error('revoked'), { statusCode: 401 })));
    await send();
    await settled();
    expect(pauses).toEqual([]);
    expect((await pendingNow()).batch.stopReason).toBe('sender_refused');
  });

  it.each([['20', [20000]], ['3', [5000]], ['600', [60000]], [undefined, [5000]]])('a Retry-After of %s is honoured, up to a minute', async (retryAfter, want) => {
    const pauses = pausesAtOnce();
    glitch(3, () => quota(retryAfter));
    await send();
    await settled();
    expect(pauses).toEqual(want);
    expect(emailed).toHaveLength(197);
  });

  it('in the request: one short pause, and only when the answer still comes in time', async () => {
    lists['list-1'] = people(0, 20);
    let pauses = pausesAtOnce();
    glitch(3, down, 5);
    expect((await send({ subject: 'One' })).body).toEqual(expect.objectContaining({ sent: 17, failed: 3, stoppedEarlyReason: null }));
    glitch(4, down, 5);
    expect((await send({ subject: 'Two' })).body).toEqual(expect.objectContaining({ sent: 5, failed: 4, skippedDueToLimit: 15 }));
    let n = 0; // twice three failures: the second time there is no pause left
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { n++; if ([3, 4, 5, 8, 9, 10].includes(n)) throw down(); emailed.push(m.to); });
    expect((await send({ subject: 'Three' })).body).toEqual(expect.objectContaining({ sent: 4, failed: 6 }));
    expect(pauses).toEqual([5000, 5000, 5000]);

    pauses = pausesAtOnce();
    const slowly = (perSend: number) => {
      let k = 0;
      mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { jest.setSystemTime(Date.now() + perSend); if (++k > 5 && k <= 8) throw down(); emailed.push(m.to); });
    };
    slowly(2100); // 20 of them take 42 s: 5 s more is still in time
    expect((await send({ subject: 'Four' })).body.sent).toBe(17);
    slowly(2400); // 48 s: not any more
    expect((await send({ subject: 'Five' })).body).toEqual(expect.objectContaining({ sent: 5, failed: 3, skippedDueToLimit: 15 }));
    glitch(3, () => quota('55'), 5);
    expect((await send({ subject: 'Six' })).body.sent).toBe(5);
    expect(pauses).toEqual([5000]);
  });

  describe('during a pause', () => {
    const paused = async () => {
      jest.useFakeTimers({ now: T0, doNotFake: ['setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'nextTick', 'queueMicrotask', 'performance', 'hrtime'] });
      glitch(5, down);
      await send();
      const settle = async (ms: number) => { await jest.advanceTimersByTimeAsync(ms); for (let i = 0; i < 40; i++) { await tick(); await jest.advanceTimersByTimeAsync(0); } };
      for (let i = 0; i < 400 && !(await pendingNow()).batch?.pausedUntil; i++) await settle(0);
      await settle(5000); // the first pause, then one more failure, then the second
      return settle;
    };

    it('it is running, says until when, and goes on by itself', async () => {
      const settle = await paused();
      const { batch, backgroundStatus } = await pendingNow();
      expect(backgroundStatus).toBe('running');
      expect(batch.pausedUntil).toBe(new Date(T0 + 35_000).toISOString());
      expect(batch.sentSoFar).toBe(50);
      expect((await send()).body.code).toBe('GROUP_EMAIL_ALREADY_SENDING');
      await settle(29_000);
      expect(mockSend).toHaveBeenCalledTimes(54);
      await settle(1000);
      expect((await pendingNow()).batch.pausedUntil).toBe(new Date(T0 + 95_000).toISOString());
      await settle(59_000);
      expect((await pendingNow()).backgroundStatus).toBe('running'); // never stale while it waits
      await settle(1000);
      for (let i = 0; i < 100; i++) await settle(0);
      expect(emailed).toHaveLength(195);
      expect((await pendingNow()).batch).not.toHaveProperty('pausedUntil');
    });

    it('it can be dismissed: it sends nothing more, and who got it stays known', async () => {
      const settle = await paused();
      expect((await call('delete', 'pending')).status).toBe(200);
      await settle(120_000);
      expect(mockSend).toHaveBeenCalledTimes(54);
      expect(await pendingNow()).toEqual({ batch: null });
      normalSending();
      expect((await send()).body).toEqual(expect.objectContaining({ alreadySentCount: 50, uncertainCount: 0, notYetSentCount: 150 }));
    });

    it('taken over (its instance looked dead): it sends nothing more', async () => {
      const settle = await paused();
      const { batch } = await pendingNow();
      const progress = db.items(TABLE).find((i) => i.configId === 'pending:progress')!;
      db.seed(TABLE, { ...progress, heartbeatAt: new Date(T0 - 10 * MIN).toISOString() });
      normalSending();
      await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt });
      await settle(0);
      await settle(120_000);
      for (let i = 0; i < 100; i++) await settle(0);
      expect(emailed).toHaveLength(200);
      nobodyTwice();
    });

    it('the daily limit reached after it stops the send for that reason', async () => {
      const settle = await paused();
      mockSend.mockImplementation(async () => { throw capped(); });
      await settle(30_000);
      expect((await pendingNow()).batch).toEqual(expect.objectContaining({ stopReason: 'daily_cap', sentSoFar: 50 }));
      expect((await pendingNow()).batch.skippedLeadIds).toHaveLength(150);
    });
  });

  it('resuming in an outage costs one person at most, and nothing when there is no connection', async () => {
    const pauses = pausesAtOnce();
    glitch(200, () => new Error('timeout'));
    await send();
    await settled();
    let { batch } = await pendingNow();
    for (let n = 1; n <= 3; n++) {
      await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt });
      await settled();
      batch = (await pendingNow()).batch;
      expect(batch).toEqual(expect.objectContaining({ uncertainSoFar: 3 + n, stopReason: 'provider_unreachable' }));
    }
    mockSend.mockClear();
    mockSend.mockImplementation(async () => { throw down(); });
    await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt });
    await settled();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect((await pendingNow()).batch).toEqual(expect.objectContaining({ skippedLeadIds: expect.arrayContaining(batch.skippedLeadIds), uncertainSoFar: 6 }));
    expect(pauses).toEqual([]);
    // One send works: from then on it is patient again.
    glitch(3, down, 1);
    batch = (await pendingNow()).batch;
    await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt });
    await settled();
    expect(pauses).toEqual([5000]);
    expect((await pendingNow()).batch).toEqual(expect.objectContaining({ sentSoFar: 191 }));
    expect((await pendingNow()).batch).not.toHaveProperty('stopReason');
  });
});

describe('an email too large to keep', () => {
  const HUGE = { subject: 'Offer', htmlContent: `<p><img src="data:${'x'.repeat(600_000)}"></p>` };

  it('is sent, remembered and gone on with by sending it again', async () => {
    lists['list-1'] = people(0, 5);
    stopAfter(2, capped());
    expect((await send(HUGE)).body.sent).toBe(2);
    normalSending();
    const { batch } = await pendingNow();
    expect(batch).toEqual(expect.objectContaining({ contentNotKept: true, subject: 'Offer', senderEmail: 'a@test.com', skippedLeadIds: ['L2', 'L3', 'L4'], sentSoFar: 2, stopReason: 'daily_cap' }));
    expect(batch).not.toHaveProperty('htmlContent');
    expect(batch).not.toHaveProperty('textHash');
    expect((await send({ subject: 'Offer', htmlContent: '<p>small</p>', leadIds: ['L0'] })).body.sent).toBe(1); // another email: this one is set aside
    expect((await pendingNow()).batch).toEqual(expect.objectContaining({ contentNotKept: true, createdAt: batch.createdAt }));
    expect((await send(HUGE)).body).toEqual(expect.objectContaining({ code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 2, notYetSentCount: 3 }));
    expect((await send({ ...HUGE, repeat: 'skip' })).body.sent).toBe(3);
    expect(await pendingNow()).toEqual({ batch: null });
    expect((await send(HUGE)).body).toEqual(expect.objectContaining({ alreadySentCount: 5, notYetSentCount: 0 }));
    expect(emailed).toEqual([...addresses(people(0, 2)), 'p0@x.com', ...addresses(people(2, 5))]);
    for (const item of db.items(TABLE)) expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThan(400 * 1024);
  });

  it('one that fits alone but not beside its people is not kept either', async () => {
    lists['list-1'] = Array.from({ length: 8000 }, (_, i) => ({ leadId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, email: `p${i}@x.com` }));
    stopAfter(1, capped());
    expect((await send({ htmlContent: 'x'.repeat(100_000) })).status).toBe(202);
    await settled();
    expect((await pendingNow()).batch).toEqual(expect.objectContaining({ contentNotKept: true, sentSoFar: 1 }));
  }, 30000);
});

describe('what the answers say', () => {
  it('who is still owed is the same in the answer and on the list page, whatever stopped the send', async () => {
    for (const [n, err] of [capped(), new Error('timeout'), markNotSent(Object.assign(new Error('x'), { code: 'ENOTFOUND' }))].entries()) {
      lists['list-1'] = people(0, 12);
      let k = 0;
      mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { if (++k === 2) throw refused(); if (k > 5) throw err; emailed.push(m.to); });
      const { body } = await send({ subject: `Email ${n}`, leadIds: ids(people(0, 10)) });
      const { batch } = await pendingNow();
      expect(body.skippedLeadIds).toEqual(batch.skippedLeadIds);
      expect(body.skippedDueToLimit).toBe(batch.skippedLeadIds.length);
      // A resume of some of them: the others are still owed, and are still named.
      normalSending();
      const some = batch.skippedLeadIds.slice(0, 1);
      const resumed = await send({ subject: `Email ${n}`, leadIds: some, resumeOf: batch.createdAt });
      expect(resumed.body.skippedLeadIds).toEqual((await pendingNow()).batch.skippedLeadIds);
      expect(resumed.body.skippedLeadIds).toHaveLength(batch.skippedLeadIds.length - 1);
    }
  });

  it.each([['taken over', true], ['dismissed', false]])('a send %s midway says how many it did not get to', async (_n, takenOver) => {
    lists['list-1'] = people(0, 10);
    let wake: (v?: unknown) => void = () => undefined;
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { if (m.to === 'p3@x.com') await new Promise((r) => { wake = r; }); emailed.push(m.to); });
    const first = send();
    while (emailed.length < 3) await tick();
    for (let i = 0; i < 5; i++) await tick();
    jest.setSystemTime(T0 + 3 * MIN);
    if (takenOver) {
      const { batch } = await pendingNow();
      stopAfter(1, capped());
      await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt });
    } else await call('delete', 'pending');
    wake();
    const { body } = await first;
    expect(body.stoppedEarlyReason).toContain('replaced or dismissed');
    expect(body).toEqual(expect.objectContaining(takenOver ? { skippedLeadIds: ids(people(5, 10)), skippedDueToLimit: 5 } : { skippedLeadIds: [], skippedDueToLimit: 6 }));
    if (takenOver) expect((await pendingNow()).batch.skippedLeadIds).toEqual(body.skippedLeadIds);
  });

  it('nothing sent: why, and how many may have got it', async () => {
    lists['list-1'] = people(0, 4);
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { if (m.to !== 'p0@x.com') throw new Error('timeout'); emailed.push(m.to); });
    stopAfter(1, capped());
    await send();
    const { batch } = await pendingNow();
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { if (m.to !== 'p3@x.com') throw new Error('timeout'); emailed.push(m.to); });
    expect((await send({ leadIds: ['L1', 'L2'], resumeOf: batch.createdAt })).body).toEqual(expect.objectContaining({ uncertain: 2 }));
    // Unfinished (L3), but it owes nobody who is named.
    expect((await send({ leadIds: ['L0', 'L1'], resumeOf: batch.createdAt })).body).toEqual({ alreadySent: true, sent: 0, total: 0, uncertainCount: 2, message: 'Nothing was sent. Nobody in this request is still waiting for this group email. 2 people may or may not have got it: we cannot tell.' });
    await send({ leadIds: ['L3'], resumeOf: batch.createdAt });
    // Finished.
    expect((await send({ leadIds: ['L3'], resumeOf: batch.createdAt })).body).toEqual({ alreadySent: true, sent: 0, total: 0, uncertainCount: 2, message: 'Nothing was sent. This group email has already finished or was dismissed, so nobody is waiting for it any more. 2 people may or may not have got it: we cannot tell.' });
    // "Only the others", when there are none.
    expect((await send({ repeat: 'skip' })).body).toEqual({ alreadySent: true, sent: 0, total: 0, uncertainCount: 2, message: 'Nothing was sent. 2 people in this send already got this exact email. 2 people may or may not have got it: we cannot tell.' });
    expect((await send({ repeat: 'skip', leadIds: ['L1'] })).body.message).toBe('Nothing was sent. 1 person may or may not have got it: we cannot tell.');
    // Too long ago to know.
    jest.setSystemTime(T0 + 30 * HOUR);
    expect((await send({ leadIds: ['L3'], resumeOf: batch.createdAt })).body).toEqual({ alreadySent: true, sent: 0, total: 0, message: expect.stringContaining('already finished or was dismissed') });
  });

  it('the page gets the addresses of uncertain people, 50 at most, as they are now', async () => {
    lists['list-1'] = people(0, 130);
    let k = 0;
    // Every other send is uncertain, so it is not an outage; the last one is refused, so the email stays unfinished.
    mockSend.mockImplementation(async (_u: string, _s: any, m: any) => { if (m.to === 'p129@x.com') throw refused(); if (k++ % 2) throw new Error('timeout'); emailed.push(m.to); });
    await send();
    await settled();
    lists['list-1'][1] = { ...lists['list-1'][1], email: 'corrected@x.com' };
    lists['list-1'].splice(3, 1);
    const { batch } = await pendingNow();
    expect(batch.uncertainLeadIds).toHaveLength(64);
    expect(batch.uncertainSoFar).toBe(64);
    expect(batch.uncertainEmails).toHaveLength(49); // one of the first 50 is not on the list any more
    expect(batch.uncertainEmails.slice(0, 2)).toEqual(['corrected@x.com', 'p5@x.com']);
    await call('delete', 'pending');
    expect((await pendingNow()).lastFinished.uncertainEmails).toHaveLength(49);
    (crmDb.getLeadById as jest.Mock).mockRejectedValue(new Error('slow down'));
    const unread = (await pendingNow()).lastFinished;
    expect(unread).not.toHaveProperty('uncertainEmails');
    expect(unread.uncertainLeadIds).toHaveLength(64);
    (crmDb.getLeadById as jest.Mock).mockClear();
    jest.requireMock('../services/crmAccessControl').canDestructiveCrmList.mockResolvedValueOnce(false);
    const seen = (await pendingNow('viewer')).lastFinished;
    expect(seen).toEqual({ createdAt: expect.any(String), endedAt: expect.any(String), sentSoFar: 65, totalOriginal: 130, uncertainSoFar: 64 });
    expect(crmDb.getLeadById).not.toHaveBeenCalled();
    let hold: (v?: unknown) => void = () => undefined;
    mockSend.mockImplementation(async () => { await new Promise((r) => { hold = r; }); });
    const running = send({ subject: 'Another', leadIds: ['L0'] });
    while (!(await pendingNow()).backgroundStatus) await tick();
    (crmDb.getLeadById as jest.Mock).mockClear();
    expect((await pendingNow()).lastFinished).toEqual(expect.objectContaining({ uncertainSoFar: 64 }));
    expect(crmDb.getLeadById).not.toHaveBeenCalled(); // asked every 10 seconds while it runs
    hold();
    await running;
  });
});

describe('small things about a resume', () => {
  it('says how many people it owed are not on the list any more', async () => {
    lists['list-1'] = people(0, 10);
    stopAfter(4, capped());
    await send();
    normalSending();
    const { batch } = await pendingNow();
    lists['list-1'] = people(0, 4);
    expect((await send({ leadIds: batch.skippedLeadIds, resumeOf: batch.createdAt })).body).toEqual(expect.objectContaining({ sent: 0, total: 0, skippedNoLongerOnList: 6 }));
  });

  it('an old email to three ticked leads: a later send to forty asks before it leaves anybody out', async () => {
    lists['list-1'] = people(0, 40);
    db.seed(TABLE, {
      userId: 'owner', configId: 'groupEmailPendingBatch:list-1', senderId: 'gm-1', senderEmail: 'a@test.com', senderName: 'A', ...MAIL,
      skippedLeadIds: ['L1', 'L2'], sentSoFar: 1, totalOriginal: 3, createdAt: '2026-12-27T00:00:00.000Z', updatedAt: '2026-12-27T00:10:00.000Z',
    });
    expect((await send()).body).toEqual(expect.objectContaining({ code: 'GROUP_EMAIL_REPEAT', alreadySentCount: 0, uncertainCount: 38, notYetSentCount: 2 }));
    expect(emailed).toEqual([]);
  });

  it('one failed read does not refuse a send', async () => {
    lists['list-1'] = people(0, 3);
    const failed = new Set<string>();
    for (const op of ['query', 'get'] as const) {
      const real = mockStore.client[op].bind(mockStore.client);
      mockStore.client[op] = (p: any) => {
        const what = JSON.stringify([op, p.IndexName, p.Key, p.KeyConditionExpression]);
        if (failed.has(what)) return real(p);
        failed.add(what);
        return { promise: async () => { throw Object.assign(new Error('slow down'), { code: 'ThrottlingException' }); } };
      };
    }
    expect((await send()).body.sent).toBe(3);
    expect(failed.size).toBeGreaterThan(3);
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
