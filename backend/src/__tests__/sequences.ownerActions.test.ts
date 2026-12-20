/**
 * ENG-3401 (B2, design v2.4 PR 3): the owner's End (DELETE .../enrollments/:id) and Continue (POST .../enrollments/:id/continue-held) through the real route,
 * the real permission check (personRequest) and the real dripSequenceDb writes on an in-memory table.
 * Edge cases: End 9, 9a, 9b, 9c, 10, 11, hostile ids; Continue 2, 3, 4, 5, 6, a hold from before B2, hostile bodies. The bodies of 404 and 409 carry a
 * `message` sentence, which is what the portal shows (src/lib/serverRefusal.ts: `message` wins).
 */
jest.mock('aws-sdk', () => {
  const { InMemoryDynamo } = jest.requireActual('./helpers/inMemoryDynamo');
  const idx = { 'sequenceId-status-index': { hash: 'sequenceId' }, 'userId-nextSendAt-index': { hash: 'userId', range: 'nextSendAt' } };
  const fake = new InMemoryDynamo({
    'AW-SequenceEnrollments': { hash: 'enrollmentId', indexes: idx },
    'Dev-AW-SequenceEnrollments': { hash: 'enrollmentId', indexes: idx },
    'AW-DripSequences': { hash: 'sequenceId', indexes: { 'userId-createdAt-index': { hash: 'userId' } } },
    'Dev-AW-DripSequences': { hash: 'sequenceId', indexes: { 'userId-createdAt-index': { hash: 'userId' } } },
  });
  (global as any).__routeFake = fake;
  const Base = fake.documentClient;
  class Client extends Base {
    get(p: any) { (global as any).__gets?.push(p); return super.get(p); }
    update(p: any) { (global as any).__updates?.push(p); return super.update(p); }
  }
  const stub = jest.fn(() => ({ getSecretValue: () => ({ promise: async () => ({}) }) }));
  const sdk = { DynamoDB: { DocumentClient: Client }, SecretsManager: stub, S3: stub, SES: stub, config: { update: jest.fn() } };
  return { __esModule: true, default: sdk, ...sdk };
});

// Who is calling comes from test headers; personRequest is the real one.
jest.mock('../middleware/auth', () => {
  const actual = jest.requireActual('../middleware/auth');
  return {
    ...actual,
    authenticateToken: (req: any, _res: any, next: any) => {
      req.user = { userId: req.headers['x-user'] ?? 'owner-1', email: 'o@acme.io', isAdmin: false };
      if (req.headers['x-delegate']) req.delegateInfo = { adminUserId: req.headers['x-delegate'], adminEmail: 'staff@agentweb.pro', isDelegated: true };
      if (req.headers['x-self']) req.isSelfCall = true;
      if (req.headers['x-rp']) req.restrictionProfile = req.headers['x-rp'];
      if (req.headers['x-ext']) req.isOutsideAgentCall = true;
      next();
    },
  };
});
jest.mock('../services/resendService', () => ({ resendService: { sendEmail: jest.fn() } }));
jest.mock('../services/agentMode/linkedInDailyVolumeGate', () => ({ resolveLinkedInAccountForWrite: jest.fn() }));
jest.mock('../services/settingsService', () => ({ settingsService: { getSetting: jest.fn(), getSettingConsistent: jest.fn(), setSetting: jest.fn() } }));
jest.mock('../services/emailProviderService', () => ({ getEmailProvider: jest.fn(), bootstrapEmailProviders: jest.fn() }));
jest.mock('../services/db', () => ({ crmDb: {}, userDb: { getUserById: jest.fn() } }));

import request from 'supertest';
import express from 'express';
import sequenceRoutes from '../routes/sequences';

const app = express();
app.use(express.json());
app.use('/', sequenceRoutes);

const fake = () => (global as any).__routeFake;
const dev = process.env.NODE_ENV === 'development' ? 'Dev-' : '';
const ENR = `${dev}AW-SequenceEnrollments`;
const SEQ = `${dev}AW-DripSequences`;
const row = (id = 'e1') => fake().items(ENR).find((r: any) => r.enrollmentId === id);
const updates = () => (global as any).__updates as any[];
const T0 = '2026-12-20T00:00:00.000Z';
const ACCOUNT = { provider: 'gmail', accountId: 'a@x.com', label: 'a@x.com' };
const K1 = 'gmail|a@x.com|m1';

function seedRow(over: Record<string, any> = {}, id = 'e1') {
  fake().seed(ENR, {
    enrollmentId: id, sequenceId: 's1', userId: 'owner-1', listId: 'l1', leadId: 'lead-1', leadEmail: 'lead@x.com', status: 'active',
    currentStep: 1, nextSendAt: '2026-12-21T00:00:00.000Z', enrolledAt: '2026-12-01T00:00:00.000Z', ...over,
  });
}
const heldThread = (over: Record<string, any> = {}, id = 'e1') => seedRow({
  heldReason: 'message_unreadable', heldDetail: 'thread_missing', heldAt: '2026-12-19T00:00:00.000Z', heldAccount: ACCOUNT, heldSend: { sendKey: K1 }, ...over,
}, id);
const end = (id = 'e1', headers: Record<string, string> = {}, sid = 's1') => request(app).delete(`/${encodeURIComponent(sid)}/enrollments/${encodeURIComponent(id)}`).set(headers);
const cont = (body: any, headers: Record<string, string> = {}, id = 'e1', sid = 's1') =>
  request(app).post(`/${encodeURIComponent(sid)}/enrollments/${encodeURIComponent(id)}/continue-held`).set(headers).send(body);
const THREAD = { heldReason: 'message_unreadable', heldDetail: 'thread_missing', sendKey: K1 };
const THREAD_NO_KEY = { heldReason: 'message_unreadable', heldDetail: 'thread_missing' };

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout'], now: new Date(T0) });
  fake().tables.get(ENR).clear();
  fake().tables.get(SEQ).clear();
  (global as any).__updates = [];
  (global as any).__gets = [];
  fake().seed(SEQ, { sequenceId: 's1', userId: 'owner-1', createdAt: '1', name: 'Q1', status: 'active', steps: [] });
  fake().seed(SEQ, { sequenceId: 's2', userId: 'owner-1', createdAt: '2', name: 'Q2', status: 'active', steps: [] });
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

describe('End (DELETE)', () => {
  it('an active lead is ended (exited, manual), with no cause when it was not held (test 10)', async () => {
    seedRow();
    const res = await end();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, endedWhileHeld: false });
    expect(row()).toMatchObject({ status: 'exited', exitReason: 'manual', completedAt: T0 });
    expect(row().exitCause).toBeUndefined();
  });

  it('a held lead is ended with exitCause owner_ended_held, by the owner (test 10)', async () => {
    heldThread();
    const res = await end();
    expect(res.body).toEqual({ success: true, endedWhileHeld: true });
    expect(row().exitCause).toEqual({ cause: 'owner_ended_held', at: T0, actor: 'owner', by: 'owner-1' });
  });

  it('staff signed in as the customer may end it; the cause names the staff member (test 11)', async () => {
    heldThread();
    const res = await end('e1', { 'x-delegate': 'staff-9' });
    expect(res.status).toBe(200);
    expect(row().exitCause).toEqual({ cause: 'owner_ended_held', at: T0, actor: 'staff', by: 'staff-9' });
  });

  it.each([
    ['an agent (a self-call)', { 'x-self': '1' }, 'agent'],
    ['a share-link visitor', { 'x-self': '1', 'x-rp': 'share_link_visitor' }, 'share_link_visitor'],
    ['an outside agent', { 'x-self': '1', 'x-ext': '1' }, 'outside_agent'],
  ])('%s may end it (as before); the cause says who, never the owner', async (_n, headers, actor) => {
    heldThread();
    expect((await end('e1', headers as any)).status).toBe(200);
    expect(row().exitCause).toEqual({ cause: 'owner_ended_held', at: T0, actor });
  });

  it("another sequence's enrollment: 404 with a sentence, the row unchanged (test 9)", async () => {
    seedRow({ sequenceId: 's2' });
    const res = await end('e1');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'enrollment_not_found', message: "This lead isn't in this sequence." });
    expect(row()).toMatchObject({ status: 'active', sequenceId: 's2' });
    expect(updates()).toEqual([]);
  });

  it('an unknown enrollment id: 404, no item created (test 9a)', async () => {
    const res = await end('enr_does_not_exist');
    expect(res.status).toBe(404);
    expect(fake().items(ENR)).toEqual([]);
    expect(updates()).toEqual([]);
  });

  it.each([
    ['exited', 'replied', 'they replied'],
    ['unsubscribed', 'unsubscribed', 'they unsubscribed'],
    ['bounced', 'bounced', 'their email bounced'],
    ['completed', 'completed', 'every step was done'],
    ['exited', 'manual', 'someone ended it'],
    ['exited', 'some_future_reason', 'for another reason'],
    ['exited', 'constructor', 'for another reason'], // an inherited name is not one of ours
    ['exited', '__proto__', 'for another reason'],
  ])('a lead already %s/%s: 409 with the current state and a sentence; exitReason unchanged (test 9b)', async (status, exitReason, words) => {
    seedRow({ status, exitReason, completedAt: '2026-12-19T12:00:00.000Z' });
    const res = await end();
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      code: 'enrollment_already_ended', status, exitReason, completedAt: '2026-12-19T12:00:00.000Z', message: `This lead's sequence had already ended (${words}).`,
    });
    expect(row()).toMatchObject({ status, exitReason, completedAt: '2026-12-19T12:00:00.000Z' });
    expect(updates()).toEqual([]);
  });

  it('two Ends at once: one 200, the other 409 with the state the first wrote (test 9c)', async () => {
    seedRow();
    const [a, b] = await Promise.all([end(), end()]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const refused = a.status === 409 ? a : b;
    expect(refused.body).toMatchObject({ code: 'enrollment_already_ended', status: 'exited', exitReason: 'manual' });
    expect(row()).toMatchObject({ status: 'exited', exitReason: 'manual', completedAt: T0 }); // (two writes landing at the write itself: dripSequenceDb.ownerActions test 9c)
  });

  it('only the sequence owner: a teammate is refused 403; an unknown sequence is 404', async () => {
    seedRow();
    expect((await end('e1', { 'x-user': 'teammate-2' })).status).toBe(403);
    const gone = await end('e1', {}, 'nope');
    expect(gone.status).toBe(404);
    expect(gone.body).toEqual({ error: 'Sequence not found', message: "This sequence doesn't exist anymore." });
    expect(row().status).toBe('active');
  });

  it.each([
    ['a claim row', 'claim#s1#lead@x.com'],
    ['the owner email claim row', 'claim#mailbox-hold#owner-1#disconnected|gmail|a@x.com'],
    ['an id far over the key size', 'e'.repeat(3000)],
    ['an id with control characters', 'e1\u0000'],
  ])('hostile id (%s): 404, nothing read or written', async (_n, id) => {
    fake().seed(ENR, { enrollmentId: 'claim#s1#lead@x.com', sequenceId: 's1' }); // a claim row that even carries the sequence id
    const res = await end(id);
    expect(res.status).toBe(404);
    expect(updates()).toEqual([]);
    expect(row('claim#s1#lead@x.com')).toEqual({ enrollmentId: 'claim#s1#lead@x.com', sequenceId: 's1' });
  });
});

describe('Continue (POST continue-held)', () => {
  it('continues past the one email: excused, looked at now, 200', async () => {
    heldThread();
    const res = await cont(THREAD);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ continued: true });
    expect(row().excusedSends).toEqual([{ sendKey: K1, by: 'owner-1', at: T0 }]);
    expect(row()).toMatchObject({ nextSendAt: T0, heldSend: { sendKey: K1, excusedAt: T0 } });
  });

  it('a bounce notice: each unreadable notice named on the hold is excused', async () => {
    heldThread({ heldDetail: 'bounce_unclassified', heldSend: { sendKey: K1, noticeIds: ['n1'] } });
    const res = await cont({ heldReason: 'message_unreadable', heldDetail: 'bounce_unclassified', sendKey: K1 });
    expect(res.status).toBe(200);
    expect(row().excusedSends).toEqual([{ sendKey: K1, noticeId: 'n1', by: 'owner-1', at: T0 }]);
  });

  it('Continue twice: the second writes nothing (test 2)', async () => {
    heldThread();
    await cont(THREAD);
    const before = updates().length;
    const res = await cont(THREAD);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ continued: true, alreadyContinued: true });
    expect(updates().length).toBe(before);
    expect(row().excusedSends).toHaveLength(1);
  });

  it('two Continues at once: one writes, the other is the same no-op answer', async () => {
    heldThread();
    const [a, b] = await Promise.all([cont(THREAD), cont(THREAD)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([a.body.alreadyContinued, b.body.alreadyContinued].filter(Boolean)).toHaveLength(1);
    expect(row().excusedSends).toHaveLength(1);
  });

  it.each([
    ['busy (no detail)', { heldReason: 'mailbox_busy', heldDetail: undefined }, "This lead can't be continued until a@x.com can be read again."],
    ['disconnected', { heldReason: 'mailbox_disconnected', heldDetail: 'revoked' }, "This lead can't be continued until a@x.com can be read again."],
    ['unknown (no detail)', { heldReason: 'mailbox_unknown_error', heldDetail: undefined }, "This lead can't be continued until a@x.com can be read again."],
    ['incomplete send record', { heldReason: 'message_unreadable', heldDetail: 'send_record_incomplete', heldAccount: undefined }, "This lead can't be continued: our record of the email it was sent is incomplete, so it can't be checked for a reply. You can end the sequence for this lead instead."],
    ['a LinkedIn conversation', { heldReason: 'message_unreadable', heldDetail: 'linkedin_conversation', heldAccount: { provider: 'linkedin', accountId: 'li-1', label: 'x' } }, "This lead can't be continued until your LinkedIn Outreach account can be read again."],
    ['our reply record', { heldReason: 'reply_record_unavailable', heldDetail: 'x', heldAccount: undefined }, "This lead can't be continued from here: it isn't waiting on an email we couldn't check."],
    ['a refused sender', { heldReason: 'sender_not_allowed', heldDetail: 'x', heldAccount: undefined }, "This lead can't be continued from here: it isn't waiting on an email we couldn't check."],
  ])('a hold of the wrong class (%s): 409 with a sentence, whatever the page sent, nothing written (test 3)', async (_n, over, message) => {
    heldThread({ ...(over as any), heldSend: undefined });
    for (const k of [...Object.keys(over), 'heldSend']) if ((over as any)[k] === undefined) delete row()[k];
    const own = { heldReason: (over as any).heldReason, ...((over as any).heldDetail ? { heldDetail: (over as any).heldDetail } : {}) };
    for (const body of [own, THREAD, THREAD_NO_KEY]) {
      const res = await cont(body);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'not_continuable', message });
    }
    expect(updates()).toEqual([]);
  });

  it.each([
    ['a teammate', { 'x-user': 'teammate-2' }],
    ['staff signed in as the customer', { 'x-delegate': 'staff-9' }],
    ['a self-call (an agent through MCP)', { 'x-self': '1' }],
    ['a share-link visitor (a restricted self-call)', { 'x-self': '1', 'x-rp': 'share_link_visitor' }],
    ['an outside agent', { 'x-ext': '1' }],
  ])('%s: 403, nothing written (test 4)', async (_n, headers) => {
    heldThread();
    const res = await cont(THREAD, headers as any);
    expect(res.status).toBe(403);
    expect(typeof res.body.message).toBe('string');
    expect(updates()).toEqual([]);
    expect(row().excusedSends).toBeUndefined();
  });

  it("another sequence's enrollment, an unknown id, a hostile id: 404, nothing written (test 5)", async () => {
    heldThread({ sequenceId: 's2' });
    expect((await cont(THREAD)).status).toBe(404);
    expect((await cont(THREAD, {}, 'enr_nope')).status).toBe(404);
    expect((await cont(THREAD, {}, 'claim#s1#x')).status).toBe(404);
    expect((await cont(THREAD, {}, 'e'.repeat(3000))).status).toBe(404);
    expect(updates()).toEqual([]);
    expect(fake().items(ENR)).toHaveLength(1);
  });

  it('the hold changed between page load and click: 409 with the fresh state, nothing written (test 6)', async () => {
    heldThread({ heldDetail: 'bounce_unclassified', heldSend: { sendKey: K1, noticeIds: ['n1'] } });
    const res = await cont(THREAD);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'hold_changed', heldReason: 'message_unreadable', heldDetail: 'bounce_unclassified', message: expect.any(String) });
    expect(res.body.leadEmail).toBeUndefined();
    // ...also when the page sent the time or the email it showed and those changed
    fake().seed(ENR, { ...row(), heldDetail: 'thread_missing', heldSend: { sendKey: K1 } });
    expect((await cont({ ...THREAD, heldAt: '2026-12-01T00:00:00.000Z' })).body.code).toBe('hold_changed');
    expect((await cont({ ...THREAD, sendKey: 'gmail|a@x.com|m9' })).body.code).toBe('hold_changed');
    expect(updates()).toEqual([]);
    // the page must say which email it showed when the row names one
    const missing = await cont(THREAD_NO_KEY);
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({ code: 'send_key_required', message: 'Reload the page to see which email this lead is waiting on, then try again.' });
    expect(updates()).toEqual([]);
    expect((await cont({ ...THREAD, heldAt: '2026-12-19T00:00:00.000Z', sendKey: K1 })).status).toBe(200);
  });

  it('the lead was no longer held, or ended: 409 with its state', async () => {
    seedRow();
    expect((await cont(THREAD)).body).toMatchObject({ code: 'hold_changed', status: 'active' });
    seedRow({ status: 'exited', exitReason: 'replied' });
    expect((await cont(THREAD)).body).toMatchObject({ code: 'enrollment_already_ended', status: 'exited', exitReason: 'replied', message: "This lead's sequence had already ended (they replied)." });
    expect(updates()).toEqual([]);
  });

  it('a hold written before this change (which email is not on the row): 409 with a sentence, and the lead is looked at now so the next look names it', async () => {
    heldThread({ heldSend: undefined });
    delete row().heldSend;
    const res = await cont(THREAD_NO_KEY); // the page has no email to name
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'hold_not_identified', message: expect.any(String) });
    expect(row().nextSendAt).toBe(T0);
    expect(row().excusedSends).toBeUndefined();
  });

  it.each(['__proto__', 'constructor', 'toString'])('a hold reason named like an inherited property (%s) is not continuable, never a crash', async (why) => {
    heldThread({ heldReason: why, heldDetail: 'thread_missing' });
    const res = await cont({ heldReason: why, heldDetail: 'thread_missing' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('not_continuable');
    expect(updates()).toEqual([]);
  });

  it('a bounce hold that does not name its notices is never excused as a whole conversation: 409 hold_not_identified, looked at now', async () => {
    heldThread({ heldDetail: 'bounce_unclassified', heldSend: { sendKey: K1 } });
    const res = await cont({ heldReason: 'message_unreadable', heldDetail: 'bounce_unclassified', sendKey: K1 });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('hold_not_identified');
    expect(row().excusedSends).toBeUndefined();
    expect(row().nextSendAt).toBe(T0);
  });

  it.each([
    ['no body', undefined],
    ['an array', [1, 2]],
    ['non-string reason', { heldReason: { $ne: 1 }, heldDetail: 'thread_missing' }],
    ['an empty detail', { heldReason: 'message_unreadable', heldDetail: '' }],
    ['missing reason', { heldDetail: 'thread_missing' }],
    ['a huge reason', { heldReason: 'x'.repeat(10_000), heldDetail: 'thread_missing' }],
    ['a non-string time', { ...{ heldReason: 'message_unreadable', heldDetail: 'thread_missing' }, heldAt: 5 }],
    ['a huge send key', { ...{ heldReason: 'message_unreadable', heldDetail: 'thread_missing' }, sendKey: 'k'.repeat(5000) }],
  ])('hostile body (%s): 400 with a sentence, nothing written', async (_n, body) => {
    heldThread();
    const res = await cont(body as any);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Reload the page and try again.');
    expect(updates()).toEqual([]);
  });
});
