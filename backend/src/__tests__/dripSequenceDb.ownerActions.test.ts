/**
 * ENG-3401 (B2, design v2.4 PR 3): the real dripSequenceDb writes behind the owner's End and Continue, the busy back-off count, the send a hold is about,
 * and the reconnect hook's reads, against an in-memory table that evaluates the expressions and conditions as DynamoDB does.
 * Edge cases: 9, 9a, 9b, 9c (two Ends at once), 10, 11 (by), 12 (a later exit removes the cause), End racing the worker's send, Continue's conditions
 * (2 at once, hold changed), 18 (a good read removes busyCount).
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
  (global as any).__ownerActionsFake = fake;
  const Base = fake.documentClient;
  // An update can be replaced by a test (to refuse every write), otherwise the in-memory one answers.
  class Client extends Base {
    update(p: any) { const o = (global as any).__updateOverride; return o ? o(p) : super.update(p); }
  }
  const sdk = { DynamoDB: { DocumentClient: Client }, config: { update: jest.fn() } };
  return { __esModule: true, default: sdk, ...sdk };
});

import { dripSequenceDb } from '../services/dripSequenceDb';

const fake = () => (global as any).__ownerActionsFake;
const dev = process.env.NODE_ENV === 'development' ? 'Dev-' : '';
const ENR = `${dev}AW-SequenceEnrollments`;
const SEQ = `${dev}AW-DripSequences`;
const row = (id = 'e1') => fake().items(ENR).find((r: any) => r.enrollmentId === id);
const T0 = '2026-12-20T00:00:00.000Z';
const ACCOUNT = { provider: 'gmail', accountId: 'a@x.com', label: 'a@x.com' };
const OWNER = { actor: 'owner' as const, by: 'u1' };

function seedRow(over: Record<string, any> = {}, id = 'e1') {
  fake().seed(ENR, {
    enrollmentId: id, sequenceId: 's1', userId: 'u1', listId: 'l1', leadId: 'lead-1', leadEmail: 'lead@x.com', status: 'active',
    currentStep: 1, nextSendAt: '2026-12-21T00:00:00.000Z', enrolledAt: '2026-12-01T00:00:00.000Z', ...over,
  });
  return row(id);
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'], now: new Date(T0) });
  fake().tables.get(ENR).clear();
  fake().tables.get(SEQ).clear();
  (global as any).__updateOverride = undefined;
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

describe('End (endEnrollmentByOwner): one conditional write', () => {
  it('an active, not held row exits manual with no cause (test 10, second half)', async () => {
    const read = seedRow({ claimedAt: '2026-12-19T23:59:00.000Z' });
    expect(await dripSequenceDb.endEnrollmentByOwner('s1', read, OWNER)).toEqual({ outcome: 'ended', cause: false });
    expect(row()).toMatchObject({ status: 'exited', exitReason: 'manual', completedAt: T0 });
    expect(row().exitCause).toBeUndefined();
    expect(row().claimedAt).toBeUndefined();
  });

  it('a held row exits with exitCause owner_ended_held, by the person who ended it, and every hold field goes (tests 10, 11)', async () => {
    const read = seedRow({ heldReason: 'message_unreadable', heldDetail: 'thread_missing', heldAt: '2026-12-19T00:00:00.000Z', heldAccount: ACCOUNT, holdStartedAt: '2026-12-18T00:00:00.000Z', heldSend: { sendKey: 'gmail|a@x.com|m1' }, busyCount: 2 });
    expect(await dripSequenceDb.endEnrollmentByOwner('s1', read, { actor: 'staff', by: 'admin-7' })).toEqual({ outcome: 'ended', cause: true });
    expect(row().exitCause).toEqual({ cause: 'owner_ended_held', at: T0, actor: 'staff', by: 'admin-7' });
    for (const f of ['heldReason', 'heldAt', 'heldDetail', 'heldAccount', 'holdStartedAt', 'heldSend', 'busyCount']) expect(row()[f]).toBeUndefined();
  });

  it("an agent's End (a call an MCP tool made) records that an agent ended it, and names no person", async () => {
    const read = seedRow({ heldReason: 'mailbox_busy' });
    await dripSequenceDb.endEnrollmentByOwner('s1', read, { actor: 'agent' });
    expect(row().exitCause).toEqual({ cause: 'owner_ended_held', at: T0, actor: 'agent' });
  });

  it('the hold ended between the read and the write: the exit is written without a cause', async () => {
    const read = seedRow({ heldReason: 'mailbox_busy', heldAt: '2026-12-19T00:00:00.000Z' });
    fake().seed(ENR, { ...read, heldReason: undefined, heldAt: undefined }); // the worker read the mailbox fine and the hold ended
    delete row().heldReason;
    expect(await dripSequenceDb.endEnrollmentByOwner('s1', read, OWNER)).toEqual({ outcome: 'ended', cause: false });
    expect(row()).toMatchObject({ status: 'exited', exitReason: 'manual' });
    expect(row().exitCause).toBeUndefined();
  });

  it('the hold changed to another reason in between: still on hold, so the cause is written for the hold in force', async () => {
    const read = seedRow({ heldReason: 'mailbox_busy' });
    fake().seed(ENR, { ...read, heldReason: 'mailbox_disconnected' });
    expect(await dripSequenceDb.endEnrollmentByOwner('s1', read, OWNER)).toEqual({ outcome: 'ended', cause: true });
    expect(row().exitCause.cause).toBe('owner_ended_held');
  });

  it('an unknown id creates nothing (test 9a, at the write)', async () => {
    const ghost = { enrollmentId: 'nope', sequenceId: 's1', status: 'active' } as any;
    expect(await dripSequenceDb.endEnrollmentByOwner('s1', ghost, OWNER)).toEqual({ outcome: 'not_found' });
    expect(fake().items(ENR)).toEqual([]);
  });

  it("another sequence's row is not touched (test 9, at the write)", async () => {
    const read = seedRow({ sequenceId: 's2' });
    expect(await dripSequenceDb.endEnrollmentByOwner('s1', { ...read, sequenceId: 's1' }, OWNER)).toEqual({ outcome: 'not_found' });
    expect(row()).toMatchObject({ status: 'active', sequenceId: 's2' });
  });

  it.each([
    ['exited', 'replied'], ['unsubscribed', 'unsubscribed'], ['bounced', 'bounced'], ['completed', 'completed'], ['exited', 'manual'],
  ])('a row already %s/%s keeps its exit (test 9b, at the write)', async (status, exitReason) => {
    const read = seedRow();
    fake().seed(ENR, { ...read, status, exitReason, completedAt: '2026-12-19T12:00:00.000Z' });
    const result = await dripSequenceDb.endEnrollmentByOwner('s1', read, OWNER);
    expect(result).toEqual({ outcome: 'already_ended', enrollment: expect.objectContaining({ status, exitReason, completedAt: '2026-12-19T12:00:00.000Z' }) });
    expect(row()).toMatchObject({ status, exitReason, completedAt: '2026-12-19T12:00:00.000Z' });
  });

  it('two Ends at once: one is written, the other finds it already ended and writes nothing (test 9c)', async () => {
    const read = seedRow({ heldReason: 'mailbox_busy' });
    const [a, b] = await Promise.all([dripSequenceDb.endEnrollmentByOwner('s1', { ...read }, OWNER), dripSequenceDb.endEnrollmentByOwner('s1', { ...read }, { actor: 'staff', by: 'admin-7' })]);
    expect([a.outcome, b.outcome].sort()).toEqual(['already_ended', 'ended']);
    const winner = a.outcome === 'ended' ? { actor: 'owner', by: 'u1' } : { actor: 'staff', by: 'admin-7' };
    expect(row().exitCause).toEqual({ cause: 'owner_ended_held', at: T0, ...winner });
  });

  it('a row that keeps changing under every attempt is never written unconditionally: three conditional writes (the last without a cause), then a failure to retry', async () => {
    const read = seedRow({ heldReason: 'mailbox_busy' });
    const conditions: string[] = [];
    (global as any).__updateOverride = (p: any) => {
      conditions.push(p.ConditionExpression);
      return { promise: () => Promise.reject(Object.assign(new Error('c'), { code: 'ConditionalCheckFailedException' })) };
    };
    await expect(dripSequenceDb.endEnrollmentByOwner('s1', read, OWNER)).rejects.toThrow(/kept changing/);
    expect(conditions).toEqual([
      'attribute_exists(enrollmentId) AND sequenceId = :sid AND #s = :active AND heldReason = :readReason',
      'attribute_exists(enrollmentId) AND sequenceId = :sid AND #s = :active AND heldReason = :readReason',
      'attribute_exists(enrollmentId) AND sequenceId = :sid AND #s = :active',
    ]);
    expect(row()).toMatchObject({ status: 'active', heldReason: 'mailbox_busy' });
  });

  it('a later exit on a row with a cause (archive, a reply) removes the cause; one with its own cause writes it (test 12)', async () => {
    const read = seedRow({ heldReason: 'mailbox_busy' });
    await dripSequenceDb.endEnrollmentByOwner('s1', read, OWNER);
    expect(row().exitCause).toBeDefined();
    await dripSequenceDb.exitEnrollment('e1', 'replied'); // an unguarded exit (the worker's)
    expect(row()).toMatchObject({ status: 'exited', exitReason: 'replied' });
    expect(row().exitCause).toBeUndefined();
    await dripSequenceDb.exitEnrollment('e1', 'manual', undefined, undefined, { cause: 'owner_ended_held', at: T0, by: 'u9' });
    expect(row().exitCause).toEqual({ cause: 'owner_ended_held', at: T0, by: 'u9' });
    await dripSequenceDb.completeEnrollment('e1', 'completed', 'completed', 'email', false);
    expect(row().exitCause).toBeUndefined();
  });
});

describe("End racing the worker's send", () => {
  it('ended before the claim renewal: the renewal is refused, so nothing is sent', async () => {
    const read = seedRow({ currentStep: 1, nextSendAt: '2026-12-19T00:00:00.000Z' });
    expect(await dripSequenceDb.claimEnrollment('e1', 'worker-A', undefined, 1, T0)).toBe(true);
    await dripSequenceDb.endEnrollmentByOwner('s1', read, OWNER);
    expect(await dripSequenceDb.renewEnrollmentClaim('e1', { step: 1, claimedAt: T0 }, '2026-12-20T00:00:01.000Z')).toBe(false);
    expect(row()).toMatchObject({ status: 'exited', exitReason: 'manual' });
  });

  it('ended while the step was being sent: the move on is refused (the exit stays), and the send is still recorded', async () => {
    const read = seedRow({ currentStep: 1, nextSendAt: '2026-12-19T00:00:00.000Z' });
    await dripSequenceDb.claimEnrollment('e1', 'worker-A', undefined, 1, T0);
    expect(await dripSequenceDb.renewEnrollmentClaim('e1', { step: 1, claimedAt: T0 }, T0)).toBe(true);
    await dripSequenceDb.endEnrollmentByOwner('s1', read, OWNER); // the owner's End lands while the email goes out
    const send = { provider: 'gmail' as const, accountId: 'a@x.com', messageId: 'm2', to: 'lead@x.com' };
    expect(await dripSequenceDb.advanceEnrollment('e1', 2, '2026-12-23T00:00:00.000Z', 'email', true, send, { step: 1, claimedAt: T0 })).toBe(false);
    expect(await dripSequenceDb.recordStepSent('e1', 1, 'email', send)).toBe(true);
    expect(row()).toMatchObject({ status: 'exited', exitReason: 'manual', currentStep: 1, emailSends: [send] });
  });

  it('the worker moved the step on first: End still ends the row (it is active), at the new step', async () => {
    const read = seedRow({ currentStep: 1 });
    await dripSequenceDb.advanceEnrollment('e1', 2, '2026-12-23T00:00:00.000Z', 'email', true);
    expect(await dripSequenceDb.endEnrollmentByOwner('s1', read, OWNER)).toEqual({ outcome: 'ended', cause: false });
    expect(row()).toMatchObject({ status: 'exited', currentStep: 2 });
  });
});

describe('Continue (excuseSend)', () => {
  const held = (over: Record<string, any> = {}) => seedRow({
    heldReason: 'message_unreadable', heldDetail: 'thread_missing', heldAt: '2026-12-19T00:00:00.000Z', heldAccount: ACCOUNT, heldSend: { sendKey: 'gmail|a@x.com|m1' }, ...over,
  });
  const expectThread = { heldReason: 'message_unreadable', heldDetail: 'thread_missing' };

  it('excuses the send, marks the hold continued, and has the lead looked at now; the hold itself stays until that look', async () => {
    held();
    expect(await dripSequenceDb.excuseSend('e1', { sendKey: 'gmail|a@x.com|m1' }, 'u1', expectThread)).toBe('written');
    expect(row().excusedSends).toEqual([{ sendKey: 'gmail|a@x.com|m1', by: 'u1', at: T0 }]);
    expect(row()).toMatchObject({ nextSendAt: T0, heldReason: 'message_unreadable', heldSend: { sendKey: 'gmail|a@x.com|m1', excusedAt: T0 } });
  });

  it('a bounce notice: one entry per unreadable notice, so the rest of the conversation is still read', async () => {
    held({ heldDetail: 'bounce_unclassified', heldSend: { sendKey: 'gmail|a@x.com|m1', noticeIds: ['n1', 'n2'] } });
    expect(await dripSequenceDb.excuseSend('e1', { sendKey: 'gmail|a@x.com|m1', noticeIds: ['n1', 'n2'] }, 'u1', { heldReason: 'message_unreadable', heldDetail: 'bounce_unclassified' })).toBe('written');
    expect(row().excusedSends).toEqual([
      { sendKey: 'gmail|a@x.com|m1', noticeId: 'n1', by: 'u1', at: T0 }, { sendKey: 'gmail|a@x.com|m1', noticeId: 'n2', by: 'u1', at: T0 },
    ]);
  });

  it('earlier excuses are kept; a second Continue of the same hold, also at the same moment, writes nothing (test 2)', async () => {
    held({ excusedSends: [{ sendKey: 'gmail|a@x.com|m0', by: 'u1', at: '2026-12-10T00:00:00.000Z' }] });
    const [a, b] = await Promise.all([
      dripSequenceDb.excuseSend('e1', { sendKey: 'gmail|a@x.com|m1' }, 'u1', expectThread),
      dripSequenceDb.excuseSend('e1', { sendKey: 'gmail|a@x.com|m1' }, 'u1', expectThread),
    ]);
    expect([a, b].sort()).toEqual(['changed', 'written']);
    expect(row().excusedSends.map((x: any) => x.sendKey)).toEqual(['gmail|a@x.com|m0', 'gmail|a@x.com|m1']);
  });

  it.each([
    ['the hold changed reason', { heldReason: 'mailbox_busy' }],
    ['the hold changed detail', { heldDetail: 'bounce_unclassified' }],
    ['it is about another send now', { heldSend: { sendKey: 'gmail|a@x.com|m9' } }],
    ['the lead is no longer held', { heldReason: undefined, heldDetail: undefined, heldSend: undefined }],
    ['the row ended', { status: 'exited', exitReason: 'replied' }],
  ])('%s: nothing written (test 6)', async (_n, over) => {
    const before = { ...held(), ...over };
    fake().seed(ENR, before);
    for (const k of Object.keys(over)) if ((over as any)[k] === undefined) delete row()[k];
    const snapshot = JSON.stringify(row());
    expect(await dripSequenceDb.excuseSend('e1', { sendKey: 'gmail|a@x.com|m1' }, 'u1', expectThread)).toBe('changed');
    expect(JSON.stringify(row())).toBe(snapshot);
  });

  it('an id that does not exist creates nothing', async () => {
    expect(await dripSequenceDb.excuseSend('nope', { sendKey: 'k' }, 'u1', expectThread)).toBe('changed');
    expect(fake().items(ENR)).toEqual([]);
  });

  it('a lead held before this change (no heldSend) is looked at now, only while that hold is in force', async () => {
    held({ heldSend: undefined });
    delete row().heldSend;
    await dripSequenceDb.lookAtHeldNow('e1', expectThread);
    expect(row().nextSendAt).toBe(T0);
    seedRow({ heldReason: 'mailbox_busy', nextSendAt: '2026-12-21T00:00:00.000Z' }, 'e2');
    await dripSequenceDb.lookAtHeldNow('e2', expectThread);
    expect(row('e2').nextSendAt).toBe('2026-12-21T00:00:00.000Z');
    await expect(dripSequenceDb.lookAtHeldNow('nope', expectThread)).resolves.toBeUndefined();
    expect(row('nope')).toBeUndefined();
  });
});

describe('the hold write: the send it is about and the busy count', () => {
  it('a message hold names its send; a busy hold carries its count; any other outcome removes both (test 18)', async () => {
    seedRow();
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-20T00:30:00.000Z', undefined, 'message_unreadable', 'mailbox', undefined, { detail: 'thread_missing', account: ACCOUNT as any, send: { sendKey: 'gmail|a@x.com|m1' } });
    expect(row()).toMatchObject({ heldReason: 'message_unreadable', heldSend: { sendKey: 'gmail|a@x.com|m1' } });
    expect(row().busyCount).toBeUndefined();
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-20T01:00:00.000Z', undefined, 'mailbox_busy', 'mailbox', undefined, { account: ACCOUNT as any, busyCount: 1 });
    expect(row()).toMatchObject({ heldReason: 'mailbox_busy', busyCount: 1 });
    expect(row().heldSend).toBeUndefined(); // a hold not about one send drops the old one
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-20T02:00:00.000Z', undefined, 'mailbox_busy', 'mailbox', undefined, { account: ACCOUNT as any, busyCount: 2 });
    expect(row().busyCount).toBe(2);
    // A good read: the step goes out (or any plain snooze, or the claim released after the reply checks): the count is gone.
    await dripSequenceDb.advanceEnrollment('e1', 2, '2026-12-23T00:00:00.000Z', 'email', true);
    expect(row().busyCount).toBeUndefined();
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-20T01:00:00.000Z', undefined, 'mailbox_busy', 'mailbox', undefined, { account: ACCOUNT as any, busyCount: 1 });
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-20T03:00:00.000Z');
    expect(row().busyCount).toBeUndefined();
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-20T01:00:00.000Z', undefined, 'mailbox_busy', 'mailbox', undefined, { account: ACCOUNT as any, busyCount: 1 });
    await dripSequenceDb.releaseEnrollmentClaim('e1', undefined, false); // an error before the reply checks: the count stays
    expect(row().busyCount).toBe(1);
    await dripSequenceDb.releaseEnrollmentClaim('e1', undefined, true);
    expect(row().busyCount).toBeUndefined();
  });

  it('excused sends survive holds, steps and exits (kept for the life of the enrollment)', async () => {
    seedRow({ excusedSends: [{ sendKey: 'k', by: 'u1', at: T0 }] });
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-20T01:00:00.000Z', undefined, 'mailbox_busy', 'mailbox', undefined, { busyCount: 1 });
    await dripSequenceDb.advanceEnrollment('e1', 2, '2026-12-23T00:00:00.000Z', 'email', true);
    await dripSequenceDb.exitEnrollment('e1', 'manual');
    expect(row().excusedSends).toHaveLength(1);
  });
});

describe('the reconnect hook reads', () => {
  it("lists the user's sequences with their problems, and only this user's rows held disconnected on exactly this account", async () => {
    fake().seed(SEQ, { sequenceId: 's1', userId: 'u1', createdAt: '1', mailboxHolds: { 'disconnected|gmail|a@x.com': { held: true } } });
    fake().seed(SEQ, { sequenceId: 's2', userId: 'u1', createdAt: '2' });
    fake().seed(SEQ, { sequenceId: 's3', userId: 'u2', createdAt: '3', mailboxHolds: { 'disconnected|gmail|a@x.com': { held: true } } });
    expect((await dripSequenceDb.listMailboxHoldsForUser('u1')).map((s) => s.sequenceId).sort()).toEqual(['s1', 's2']);
    seedRow({ heldReason: 'mailbox_disconnected', heldAccount: ACCOUNT }, 'mine');
    seedRow({ heldReason: 'mailbox_disconnected', heldAccount: { ...ACCOUNT, accountId: 'b@x.com' } }, 'other-account');
    seedRow({ heldReason: 'mailbox_disconnected', heldAccount: { ...ACCOUNT, provider: 'outlook' } }, 'other-provider');
    seedRow({ heldReason: 'mailbox_busy', heldAccount: ACCOUNT }, 'busy');
    seedRow({ heldReason: 'mailbox_disconnected', heldAccount: ACCOUNT, status: 'exited' }, 'ended');
    seedRow({ heldReason: 'mailbox_disconnected', heldAccount: ACCOUNT, userId: 'u2' }, 'someone-else');
    expect((await dripSequenceDb.listHeldEnrollmentsForAccount('u1', 'mailbox_disconnected', 'gmail', 'a@x.com')).map((r) => r.enrollmentId)).toEqual(['mine']);
    expect(await dripSequenceDb.wakeHeldEnrollment('mine', 'mailbox_disconnected', 'gmail', 'a@x.com')).toBe(true);
    expect(row('mine').nextSendAt).toBe(T0);
    expect(await dripSequenceDb.wakeHeldEnrollment('busy', 'mailbox_disconnected', 'gmail', 'a@x.com')).toBe(false); // its hold is not that one
    expect(row('busy').nextSendAt).toBe('2026-12-21T00:00:00.000Z');
    expect(await dripSequenceDb.wakeHeldEnrollment('gone', 'mailbox_disconnected', 'gmail', 'a@x.com')).toBe(false);
    expect(row('gone')).toBeUndefined();
  });
});
