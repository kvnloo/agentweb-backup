/**
 * ENG-3261 merged after ENG-3401: the reply rule's conditional writes (a hold keeps `heldAt` only while the reason is the same; B1-M deleted 'keep', which ended a
 * `mailbox_unreadable` hold only while that is the reason) under the LinkedIn PR's pass guard (a pass that outlived its claim writes nothing), and each
 * cause's streak of failed reads kept apart (the mailbox's, the LinkedIn conversation's, the profile's).
 *
 * The table is in memory (helpers/fakeEnrollmentTable) and keeps DynamoDB's promises for these expressions: a condition that does not hold changes nothing
 * and fails with ConditionalCheckFailedException; a name or value the expressions do not use (or use without giving) is refused.
 */
const mockUpdate = jest.fn();
const mockGet = jest.fn();
jest.mock('aws-sdk', () => {
  const client = () => ({ update: mockUpdate, get: mockGet });
  return {
    __esModule: true,
    default: { DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) }, config: { update: jest.fn() } },
    DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) },
    config: { update: jest.fn() },
  };
});

import { dripSequenceDb } from '../services/dripSequenceDb';
import { FakeEnrollmentTable } from './helpers/fakeEnrollmentTable';

let table: FakeEnrollmentTable;
let rows: Record<string, any>;

const T0 = '2026-12-20T10:00:00.000Z'; // this pass (B) claims
const T1 = '2026-12-20T10:11:00.000Z'; // B's claim is stale: server A takes it
const NOW = '2026-12-20T10:20:00.000Z';
const NEXT = '2026-12-20T10:50:00.000Z';
const OLD = '2026-12-17T12:00:00.000Z'; // a streak or a hold that began 70 hours ago
const LAST = '2026-12-20T09:50:00.000Z';
const B = { step: 0, claimedAt: T0 };

const row = (over: Record<string, any> = {}) => {
  rows.e1 = { enrollmentId: 'e1', status: 'active', currentStep: 0, nextSendAt: T0, claimedAt: T0, ...over };
  return rows.e1;
};
/** Every streak of failed reads, 70 hours old and last seen 30 minutes ago. */
const streaks = {
  mailDeferredSince: OLD, mailDeferredAt: LAST,
  linkedInDeferredSince: OLD, linkedInDeferredAt: LAST,
  profileCheckDeferredSince: OLD, profileCheckDeferredAt: LAST,
};
/** What a server that took B's stale claim left: its own claim on the same step. */
const takenByA = (over: Record<string, any> = {}) => row({ claimedAt: T1, claimedBy: 'server-A', ...over });

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'], now: new Date(NOW) });
  table = new FakeEnrollmentTable();
  rows = table.rows;
  mockUpdate.mockReset();
  mockGet.mockReset();
  mockUpdate.mockImplementation((p: any) => table.update(p));
  mockGet.mockImplementation((p: any) => table.get(p));
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const hold = (why: 'mailbox_unreadable' | 'sender_not_allowed' | 'sender_check_unavailable', guard: any = B) =>
  dripSequenceDb.snoozeEnrollment('e1', NEXT, undefined, why, 'mailbox', guard);
/** ENG-3401 B1-M: our reply record could not be read after the mailbox and the LinkedIn conversation were (replaces the deleted 'keep' branch). */
const recordHold = (guard: any = B) => dripSequenceDb.snoozeEnrollment('e1', NEXT, undefined, 'reply_record_unavailable', 'mailbox', guard, { keepProfileStreak: true });
/** The first request carries the pass guard AND the reason, never one in place of the other, each in its own parentheses. */
const guardedOnReason = (p: any, value: string) => {
  expect(p.ConditionExpression).toMatch(/^\(#gPassStatus = :gPassActive AND currentStep = :gPassStep AND claimedAt = :gPassClaim\) AND \(heldReason = :(why|mailbox)\)$/);
  expect(p.ExpressionAttributeValues).toMatchObject({ ':gPassActive': 'active', ':gPassStep': 0, ':gPassClaim': T0 });
  expect(Object.values(p.ExpressionAttributeValues)).toContain(value);
};
const guardedOnly = (p: any) => expect(p.ConditionExpression).toBe('#gPassStatus = :gPassActive AND currentStep = :gPassStep AND claimedAt = :gPassClaim');

describe('a hold under the pass guard (heldAt is when the current reason began)', () => {
  it('the guard refuses (another server holds the claim), same reason: nothing written, and no second write is tried', async () => {
    const before = { ...takenByA({ heldReason: 'mailbox_unreadable', heldAt: OLD, ...streaks }) };
    await hold('mailbox_unreadable');
    expect(rows.e1).toEqual(before);
    expect(table.updates).toHaveLength(1);
    guardedOnReason(table.updates[0], 'mailbox_unreadable');
  });

  it('the guard refuses, the reason differs: nothing written (no fallback that would put B\'s reason and time on A\'s row)', async () => {
    const before = { ...takenByA({ heldReason: 'sender_not_allowed', heldAt: OLD, ...streaks }) };
    await hold('mailbox_unreadable');
    expect(rows.e1).toEqual(before);
    expect(table.updates).toHaveLength(1);
    expect((console.log as jest.Mock).mock.calls.map((c) => c[0])).toEqual(['[dripSequenceDb] Enrollment e1 moved on since this pass took it at step 0: its hold not written']);
  });

  it('the guard refuses because the row moved on to the next step, or ended: nothing written', async () => {
    for (const over of [{ currentStep: 1, claimedAt: undefined, nextSendAt: '2026-12-21T10:00:00.000Z' }, { status: 'exited', exitReason: 'replied', exitNote: 'note' }]) {
      table.updates.length = 0;
      const before = { ...row({ ...over, heldReason: 'sender_check_unavailable', heldAt: OLD }) };
      if (before.claimedAt === undefined) { delete rows.e1.claimedAt; delete before.claimedAt; }
      await hold('mailbox_unreadable');
      expect(rows.e1).toEqual(before);
      expect(table.updates).toHaveLength(1);
    }
  });

  it('the row is gone: nothing written (an unguarded fallback would create a row with only a hold on it)', async () => {
    await hold('mailbox_unreadable');
    expect(rows).toEqual({});
    expect(table.updates).toHaveLength(1);
  });

  it('the guard holds, same reason: the time the hold began is kept, the next look moves, every streak and B\'s claim end', async () => {
    row({ heldReason: 'mailbox_unreadable', heldAt: OLD, holdStartedAt: OLD, ...streaks });
    await hold('mailbox_unreadable');
    expect(rows.e1).toEqual({ enrollmentId: 'e1', status: 'active', currentStep: 0, nextSendAt: NEXT, heldReason: 'mailbox_unreadable', heldAt: OLD, holdStartedAt: OLD });
    expect(table.updates).toHaveLength(1);
  });

  it('the guard holds, the reason differs: the fallback starts the new reason now, and carries the guard too', async () => {
    row({ heldReason: 'sender_not_allowed', heldAt: OLD, ...streaks });
    await hold('mailbox_unreadable');
    expect(rows.e1).toEqual({ enrollmentId: 'e1', status: 'active', currentStep: 0, nextSendAt: NEXT, heldReason: 'mailbox_unreadable', heldAt: NOW, holdStartedAt: NOW });
    expect(table.updates).toHaveLength(2);
    guardedOnReason(table.updates[0], 'mailbox_unreadable');
    guardedOnly(table.updates[1]);
    expect(console.log).not.toHaveBeenCalled(); // a reason that differs is not a refusal of the pass
  });

  it('the guard holds and there was no hold: the fallback starts it now', async () => {
    row({ ...streaks });
    await hold('sender_check_unavailable');
    expect(rows.e1).toEqual({ enrollmentId: 'e1', status: 'active', currentStep: 0, nextSendAt: NEXT, heldReason: 'sender_check_unavailable', heldAt: NOW });
  });

  it('the guard held for the first write but the claim was taken before the fallback: the fallback is refused too, nothing written', async () => {
    row({ heldReason: 'sender_not_allowed', heldAt: OLD });
    const realGet = mockGet.getMockImplementation()!;
    // Server A takes the claim right after B's re-read said B still held it.
    mockGet.mockImplementationOnce((p: any) => ({ promise: async () => { const r = await realGet(p).promise(); takenByA({ heldReason: 'sender_not_allowed', heldAt: OLD }); return r; } }));
    const before = { ...rows.e1, claimedAt: T1, claimedBy: 'server-A' };
    await hold('mailbox_unreadable');
    expect(rows.e1).toEqual(before);
    expect(table.updates).toHaveLength(2);
  });

  it('a hold with no guard (a caller outside a pass) still works as before: the reason decides, with no re-read', async () => {
    row({ heldReason: 'sender_not_allowed', heldAt: OLD });
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, undefined, 'sender_not_allowed');
    expect(rows.e1).toMatchObject({ heldReason: 'sender_not_allowed', heldAt: OLD });
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, undefined, 'mailbox_unreadable');
    expect(rows.e1).toMatchObject({ heldReason: 'mailbox_unreadable', heldAt: NOW });
    expect(table.updates[0].ConditionExpression).toBe('heldReason = :why');
    expect(table.updates[2].ConditionExpression).toBeUndefined();
    expect(mockGet).not.toHaveBeenCalled();
  });
});

describe("a reply-record hold under the pass guard (B1-M: replaces 'keep'; our record of replies could not be read after the mailbox and the LinkedIn conversation were)", () => {
  it("a stale pass cannot overwrite another server's hold, nor its streaks", async () => {
    const before = { ...takenByA({ heldReason: 'mailbox_busy', heldAt: OLD, heldAccount: { provider: 'gmail', accountId: 'a@x.com', label: 'a@x.com' }, ...streaks }) };
    await recordHold();
    expect(rows.e1).toEqual(before);
    expect(table.updates).toHaveLength(1);
    guardedOnReason(table.updates[0], 'reply_record_unavailable');
  });

  it('the guard refuses and the reason differs: nothing written (no fallback)', async () => {
    const before = { ...takenByA({ heldReason: 'sender_not_allowed', heldAt: OLD, ...streaks }) };
    await recordHold();
    expect(rows.e1).toEqual(before);
    expect(table.updates).toHaveLength(1);
  });

  it('the guard holds, a mailbox hold: it becomes a reply-record hold from now (heldAt) while the run of read failures goes on (holdStartedAt); the mailbox and LinkedIn streaks, the account and the claim end; the profile streak is kept', async () => {
    row({ heldReason: 'mailbox_busy', heldAt: OLD, holdStartedAt: OLD, heldDetail: 'revoked', heldAccount: { provider: 'gmail', accountId: 'a@x.com', label: 'a@x.com' }, ...streaks });
    await recordHold();
    expect(rows.e1).toEqual({
      enrollmentId: 'e1', status: 'active', currentStep: 0, nextSendAt: NEXT, heldReason: 'reply_record_unavailable', heldAt: NOW, holdStartedAt: OLD, // the run goes on
      profileCheckDeferredSince: OLD, profileCheckDeferredAt: LAST,
    });
    expect(table.updates).toHaveLength(2);
    guardedOnly(table.updates[1]);
  });

  it('the guard holds, the same reason again: the time it began is kept, the profile streak too', async () => {
    row({ heldReason: 'reply_record_unavailable', heldAt: OLD, ...streaks });
    await recordHold();
    expect(rows.e1).toEqual({
      enrollmentId: 'e1', status: 'active', currentStep: 0, nextSendAt: NEXT, heldReason: 'reply_record_unavailable', heldAt: OLD, holdStartedAt: NOW, // none was there: from now
      profileCheckDeferredSince: OLD, profileCheckDeferredAt: LAST,
    });
    expect(table.updates).toHaveLength(1);
  });

  it("the guard holds, a sender hold: replaced by the reply-record hold, which is what holds the lead now (the deleted 'keep' left the sender hold in place)", async () => {
    row({ heldReason: 'sender_not_allowed', heldAt: OLD, ...streaks });
    await recordHold();
    expect(rows.e1).toMatchObject({ holdStartedAt: NOW });
    expect(rows.e1).toMatchObject({ heldReason: 'reply_record_unavailable', heldAt: NOW, profileCheckDeferredSince: OLD, profileCheckDeferredAt: LAST });
    expect(rows.e1).not.toHaveProperty('mailDeferredSince');
    expect(rows.e1).not.toHaveProperty('linkedInDeferredSince');
  });
});

describe('each cause keeps its own streak (ENG-3401 mailbox and profile, ENG-3261 LinkedIn conversation)', () => {
  it('a mailbox outage (mailbox_unreadable hold) never counts toward the LinkedIn 72-hour stop: the LinkedIn streak ends, and the next unreadable conversation starts one from now', async () => {
    row({ linkedInDeferredSince: OLD, linkedInDeferredAt: LAST });
    await hold('mailbox_unreadable');
    expect(rows.e1).not.toHaveProperty('linkedInDeferredSince');
    expect(rows.e1).not.toHaveProperty('linkedInDeferredAt');
    row({ ...rows.e1, claimedAt: T0 });
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, 'continue', undefined, 'linkedIn', B);
    expect(rows.e1).toMatchObject({ linkedInDeferredSince: NOW, linkedInDeferredAt: NOW });
    expect(rows.e1).not.toHaveProperty('heldReason'); // the mailbox was read on that pass: its hold is over
  });

  it('a mailbox streak leaves the LinkedIn and profile streaks as they are (not reached on that pass), and feeds neither', async () => {
    row({ linkedInDeferredSince: OLD, linkedInDeferredAt: LAST, profileCheckDeferredSince: OLD, profileCheckDeferredAt: LAST });
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, 'continue', undefined, 'mailbox', B);
    expect(rows.e1).toMatchObject({
      mailDeferredSince: NOW, mailDeferredAt: NOW,
      linkedInDeferredSince: OLD, linkedInDeferredAt: LAST, profileCheckDeferredSince: OLD, profileCheckDeferredAt: LAST,
    });
  });

  it('an unreadable LinkedIn conversation feeds only its own streak: the mailbox streak and a mailbox hold end (read before it), the profile streak is not touched', async () => {
    row({ ...streaks, heldReason: 'mailbox_unreadable', heldAt: OLD });
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, 'continue', undefined, 'linkedIn', B);
    expect(rows.e1).toEqual({
      enrollmentId: 'e1', status: 'active', currentStep: 0, nextSendAt: NEXT,
      linkedInDeferredSince: OLD, linkedInDeferredAt: NOW, profileCheckDeferredSince: OLD, profileCheckDeferredAt: LAST,
    });
  });

  it('a LinkedIn wait feeds no streak and ends them all, the profile\'s too, and a mailbox hold', async () => {
    row({ ...streaks, heldReason: 'mailbox_unreadable', heldAt: OLD });
    expect(await dripSequenceDb.waitForLinkedIn('e1', NEXT, T0, 0, 0, 'the daily limit of your LinkedIn account was used up', B)).toBe(true);
    for (const k of [...Object.keys(streaks), 'heldReason', 'heldAt', 'claimedAt']) expect(rows.e1).not.toHaveProperty(k);
    expect(rows.e1).toMatchObject({ nextSendAt: NEXT, linkedInWaitSince: T0, linkedInWaitReason: 'the daily limit of your LinkedIn account was used up' });
  });

  it('a profile that cannot be checked feeds only its own streak; the mailbox and LinkedIn conversation were read before it, so theirs end', async () => {
    row({ ...streaks });
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, 'continue', undefined, 'profile', B);
    expect(rows.e1).toEqual({ enrollmentId: 'e1', status: 'active', currentStep: 0, nextSendAt: NEXT, profileCheckDeferredSince: OLD, profileCheckDeferredAt: NOW });
  });

  it('a profile streak, a mailbox outage, a LinkedIn streak: none lends its start to another', async () => {
    row();
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, 'restart', undefined, 'profile', B);
    row({ ...rows.e1, claimedAt: T0 });
    await hold('mailbox_unreadable');
    row({ ...rows.e1, claimedAt: T0 });
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, 'continue', undefined, 'linkedIn', B);
    expect(rows.e1).toMatchObject({ linkedInDeferredSince: NOW });
    expect(rows.e1).not.toHaveProperty('profileCheckDeferredSince'); // ended by the hold
    expect(rows.e1).not.toHaveProperty('mailDeferredSince');
  });
});

describe('an end the reply rule wrote stays as it is', () => {
  it('the send record of a step that went out on an enrollment the reply rule ended keeps the exit and its note', async () => {
    row({ status: 'exited', exitReason: 'reply_check_unavailable', exitNote: 'Stopped: ...', completedAt: T1 });
    delete rows.e1.claimedAt;
    expect(await dripSequenceDb.recordStepSent('e1', 0, 'linkedin')).toBe(true);
    expect(rows.e1).toMatchObject({ status: 'exited', exitReason: 'reply_check_unavailable', exitNote: 'Stopped: ...', completedAt: T1, lastLinkedInSentAt: NOW });
  });

  it('a guarded exit with a note writes the note and ends the wait reason; refused, it writes nothing', async () => {
    const before = { ...takenByA({ linkedInWaitReason: 'x' }) };
    expect(await dripSequenceDb.exitEnrollment('e1', 'reply_check_unavailable', 'the note', B)).toBe(false);
    expect(rows.e1).toEqual(before);
    row({ linkedInWaitReason: 'x' });
    expect(await dripSequenceDb.exitEnrollment('e1', 'reply_check_unavailable', 'the note', B)).toBe(true);
    expect(rows.e1).toMatchObject({ status: 'exited', exitReason: 'reply_check_unavailable', exitNote: 'the note' });
    expect(rows.e1).not.toHaveProperty('linkedInWaitReason');
    expect(rows.e1).not.toHaveProperty('claimedAt');
  });
});
