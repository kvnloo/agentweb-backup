/**
 * ENG-3261: a worker pass that outlived its 10-minute claim must not write over an enrollment another server moved on (found on the test server: pass B's
 * "contact or sequence changed" wait pulled the follow-up email of a request pass A had just sent from a day later to five minutes later, and left B's
 * step-0 wait reason on a row at step 1). The table here is in memory (helpers/fakeEnrollmentTable) and keeps DynamoDB's promises for the expressions these
 * writes use: a write with a condition that does not hold changes nothing and fails with ConditionalCheckFailedException, and a request with a name or value
 * its expressions do not use (or use without giving) is refused as DynamoDB refuses it.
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

beforeEach(() => {
  table = new FakeEnrollmentTable();
  rows = table.rows;
  mockUpdate.mockReset();
  mockGet.mockReset();
  mockUpdate.mockImplementation((p: any) => table.update(p));
  mockGet.mockImplementation((p: any) => table.get(p));
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const T0 = '2026-12-20T10:00:00.000Z'; // pass B claims
const T1 = '2026-12-20T10:11:00.000Z'; // B's claim is stale: server A takes it
const DAY_LATER = '2026-12-21T10:11:30.000Z';
const B = { step: 0, claimedAt: T0 };
const row = (over: Record<string, any> = {}) => {
  rows.e1 = { enrollmentId: 'e1', status: 'active', currentStep: 0, nextSendAt: T0, ...over };
  return rows.e1;
};
/** What server A's pass leaves after it sent the request: the next step, due a day later, its claim let go. */
const advancedByA = () => row({ currentStep: 1, nextSendAt: DAY_LATER, lastLinkedInSentAt: T1 });

describe('waitForLinkedIn under a pass guard', () => {
  it('the found race: A sent the request and moved the enrollment on; B\'s wait changes nothing and says so in one line', async () => {
    const before = { ...advancedByA() };
    const written = await dripSequenceDb.waitForLinkedIn('e1', '2026-12-20T10:16:00.000Z', T0, 0, 0, 'the contact or the sequence changed while the request was being prepared', B);
    expect(written).toBe(false);
    expect(rows.e1).toEqual(before); // the follow-up is still a day later, and no step-0 wait or reason is left on a row at step 1
    expect(console.log).toHaveBeenCalledTimes(1);
    expect((console.log as jest.Mock).mock.calls[0][0]).toBe('[dripSequenceDb] Enrollment e1 moved on since this pass took it at step 0: its LinkedIn wait not written');
  });

  it('A holds the stale claim now and is still working the same step: B neither writes nor removes A\'s claim', async () => {
    row({ claimedAt: T1, claimedBy: 'server-A' });
    const before = { ...rows.e1 };
    expect(await dripSequenceDb.waitForLinkedIn('e1', '2026-12-20T10:16:00.000Z', T0, 0, 0, 'why', B)).toBe(false);
    expect(rows.e1).toEqual(before);
  });

  it('A already wrote its own wait at the same step (its claim let go): B\'s older judgment does not replace it', async () => {
    row({ nextSendAt: '2026-12-20T11:11:00.000Z', linkedInWaitStep: 0, linkedInWaitSince: T1, linkedInWaitReason: 'your LinkedIn account had sent as many as it may in an hour' });
    const before = { ...rows.e1 };
    expect(await dripSequenceDb.waitForLinkedIn('e1', '2026-12-20T10:16:00.000Z', T0, 0, 0, 'why', B)).toBe(false);
    expect(rows.e1).toEqual(before);
  });

  it('the enrollment stopped meanwhile (paused, exited or completed): nothing written', async () => {
    for (const status of ['paused', 'exited', 'completed']) {
      row({ status, claimedAt: T0 });
      const before = { ...rows.e1 };
      expect(await dripSequenceDb.waitForLinkedIn('e1', '2026-12-20T10:16:00.000Z', T0, 0, 0, 'why', B)).toBe(false);
      expect(rows.e1).toEqual(before);
    }
  });

  it('the normal wait: the pass still holds its claim at its step, and the wait is written as before', async () => {
    row({ claimedAt: T0, claimedBy: 'server-B', mailDeferredSince: T0, heldReason: 'sender_not_allowed' });
    expect(await dripSequenceDb.waitForLinkedIn('e1', '2026-12-20T10:05:00.000Z', T0, 0, 7, 'your LinkedIn account is not connected', B)).toBe(true);
    expect(rows.e1).toEqual({
      enrollmentId: 'e1', status: 'active', currentStep: 0, claimedBy: 'server-B',
      nextSendAt: '2026-12-20T10:05:00.000Z', linkedInWaitSince: T0, linkedInWaitStep: 0, linkedInWaitPausedMs: 7, linkedInWaitReason: 'your LinkedIn account is not connected',
    });
    expect(mockUpdate.mock.calls[0][0]).toMatchObject({
      ConditionExpression: '#gPassStatus = :gPassActive AND currentStep = :gPassStep AND claimedAt = :gPassClaim',
      ExpressionAttributeNames: { '#gPassStatus': 'status' },
      ExpressionAttributeValues: expect.objectContaining({ ':gPassActive': 'active', ':gPassStep': 0, ':gPassClaim': T0 }),
    });
    expect(console.log).not.toHaveBeenCalled();
  });

  it('a pass that ran past its claim window with nobody taking it over still writes its wait (its claim is still on the row)', async () => {
    row({ claimedAt: T0 }); // 25 minutes later, no other server claimed it
    expect(await dripSequenceDb.waitForLinkedIn('e1', '2026-12-20T10:30:00.000Z', T0, 0, 0, 'why', B)).toBe(true);
    expect(rows.e1.nextSendAt).toBe('2026-12-20T10:30:00.000Z');
  });

  it('a guard without a claim checks the step and status only', async () => {
    row({ claimedAt: T1 });
    expect(await dripSequenceDb.waitForLinkedIn('e1', '2026-12-20T10:30:00.000Z', T0, 0, 0, 'why', { step: 0 })).toBe(true);
    expect(mockUpdate.mock.calls[0][0].ConditionExpression).toBe('#gPassStatus = :gPassActive AND currentStep = :gPassStep');
  });

  it('without a guard the write is exactly what it always was: no condition, no extra names or values', async () => {
    row();
    expect(await dripSequenceDb.waitForLinkedIn('e1', 'next', 'since', 0, 0, 'why')).toBe(true);
    const params = mockUpdate.mock.calls[0][0];
    expect(params).not.toHaveProperty('ConditionExpression');
    expect(params).not.toHaveProperty('ExpressionAttributeNames');
    expect(params.ExpressionAttributeValues).toEqual({ ':next': 'next', ':since': 'since', ':step': 0, ':paused': 0, ':why': 'why' });
  });

  it('a failure other than the condition is still thrown (the worker swallows it as before)', async () => {
    mockUpdate.mockReturnValue({ promise: () => Promise.reject(Object.assign(new Error('throttled'), { code: 'ProvisionedThroughputExceededException' })) });
    await expect(dripSequenceDb.waitForLinkedIn('e1', 'next', T0, 0, 0, 'why', B)).rejects.toThrow('throttled');
    expect(console.log).not.toHaveBeenCalled();
  });
});

describe('the other writes of a LinkedIn step under a pass guard', () => {
  it('a step note: never written over a row A moved on (the list comes from B\'s copy and would drop A\'s notes)', async () => {
    advancedByA().stepNotes = [{ stepNumber: 1, stepName: 'Request', note: 'from A', at: T1 }];
    const before = JSON.parse(JSON.stringify(rows.e1));
    expect(await dripSequenceDb.setEnrollmentStepNotes('e1', [{ stepNumber: 1, stepName: 'Request', note: 'from B', at: T0 }], B)).toBe(false);
    expect(rows.e1).toEqual(before);
  });

  it('a step note at the pass\'s own step and claim is written', async () => {
    row({ claimedAt: T0 });
    expect(await dripSequenceDb.setEnrollmentStepNotes('e1', [{ stepNumber: 1, stepName: 'Request', note: 'n', at: T0 }], B)).toBe(true);
    expect(rows.e1.stepNotes).toEqual([{ stepNumber: 1, stepName: 'Request', note: 'n', at: T0 }]);
  });

  it('a snooze (the LinkedIn conversation could not be read): never pulls a moved-on step back', async () => {
    const before = { ...advancedByA() };
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-20T10:41:00.000Z', 'restart', undefined, 'linkedIn', B);
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-20T16:11:00.000Z', undefined, undefined, 'mailbox', B);
    expect(rows.e1).toEqual(before);
  });

  it('a snooze at the pass\'s own step and claim is written as before', async () => {
    row({ claimedAt: T0 });
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-20T10:41:00.000Z', 'continue', undefined, 'linkedIn', B);
    expect(rows.e1).toMatchObject({ nextSendAt: '2026-12-20T10:41:00.000Z', linkedInDeferredSince: expect.any(String) });
    expect(rows.e1).not.toHaveProperty('claimedAt');
  });

  it('moving on: from the pass\'s step only, never back over a step another server already sent (a next step due at once)', async () => {
    row({ currentStep: 2, nextSendAt: DAY_LATER }); // A moved on to step 1 (no delay), and a later pass sent step 1 and moved on to 2
    const before = { ...rows.e1 };
    await dripSequenceDb.advanceEnrollment('e1', 1, T1, 'linkedin', false, undefined, { step: 0 });
    expect(rows.e1).toEqual(before);
  });

  it('moving on after a send lands while the row is still at the step, also when another server took the claim meanwhile (never sent twice)', async () => {
    row({ claimedAt: T1, claimedBy: 'server-A' });
    await dripSequenceDb.advanceEnrollment('e1', 1, DAY_LATER, 'linkedin', true, undefined, { step: 0 });
    expect(rows.e1).toMatchObject({ currentStep: 1, nextSendAt: DAY_LATER, lastLinkedInSentAt: expect.any(String) });
    expect(rows.e1).not.toHaveProperty('claimedAt');
  });

  it('completing: not over an enrollment that already ended or moved on', async () => {
    row({ status: 'exited', exitReason: 'replied' });
    const before = { ...rows.e1 };
    await dripSequenceDb.completeEnrollment('e1', 'completed_no_sends', 'completed', 'linkedin', false, undefined, { step: 0 });
    expect(rows.e1).toEqual(before);
    row({ currentStep: 0 });
    await dripSequenceDb.completeEnrollment('e1', 'completed', 'completed', 'linkedin', true, undefined, { step: 0 });
    expect(rows.e1.status).toBe('completed');
  });
});

describe('claimEnrollment keeps the time it is given as the claim', () => {
  it('writes the caller\'s time as claimedAt and judges "due" on it', async () => {
    row({ nextSendAt: T0 });
    expect(await dripSequenceDb.claimEnrollment('e1', 'server-B', undefined, 0, T0)).toBe(true);
    expect(rows.e1).toMatchObject({ claimedAt: T0, claimedBy: 'server-B' });
    expect(mockUpdate.mock.calls[0][0].ExpressionAttributeValues).toMatchObject({ ':now': T0, ':instanceId': 'server-B', ':atStep': 0 });
  });
});

describe('the review of the guard (ENG-3261): every write of a pass that outlived its claim', () => {
  const A = { claimedAt: T1, claimedBy: 'server-A' };

  it('M1: a release after an error never removes the claim of the server working the step now (a third could send it again)', async () => {
    row(A);
    const before = { ...rows.e1 };
    await dripSequenceDb.releaseEnrollmentClaim('e1', B);
    expect(rows.e1).toEqual(before);
  });

  it('M1: a release after A moved the row on writes nothing, and never throws', async () => {
    const before = { ...advancedByA() };
    await expect(dripSequenceDb.releaseEnrollmentClaim('e1', B)).resolves.toBeUndefined();
    expect(rows.e1).toEqual(before);
  });

  it('M1: the pass\'s own claim is released, with its streak and hold, as before', async () => {
    row({ claimedAt: T0, mailDeferredSince: T0, mailDeferredAt: T0, heldReason: 'sender_not_allowed', heldAt: T0 });
    await dripSequenceDb.releaseEnrollmentClaim('e1', B);
    expect(rows.e1).toEqual({ enrollmentId: 'e1', status: 'active', currentStep: 0, nextSendAt: T0 });
  });

  it('M1: a snooze for the pacer, the hold of a sender or a daily limit never pulls a moved-on row back, nor takes over A\'s claim', async () => {
    for (const make of [advancedByA, () => row(A)]) {
      const before = { ...make() };
      await dripSequenceDb.snoozeEnrollment('e1', '2026-12-20T10:20:00.000Z', undefined, undefined, 'mailbox', B);
      await dripSequenceDb.snoozeEnrollment('e1', '2026-12-20T10:50:00.000Z', undefined, 'sender_not_allowed', 'mailbox', B);
      await dripSequenceDb.snoozeEnrollment('e1', '2026-12-20T10:50:00.000Z', 'continue', undefined, 'mailbox', B);
      expect(rows.e1).toEqual(before);
    }
  });

  it('m3: the give-up exit never ends an enrollment A cleared and moved on, and says it was not written', async () => {
    const before = { ...advancedByA() };
    expect(await dripSequenceDb.exitEnrollment('e1', 'manual', undefined, B)).toBe(false);
    expect(rows.e1).toEqual(before);
    row({ claimedAt: T0 });
    expect(await dripSequenceDb.exitEnrollment('e1', 'manual', undefined, B)).toBe(true);
    expect(rows.e1).toMatchObject({ status: 'exited', exitReason: 'manual' });
    expect(rows.e1).not.toHaveProperty('claimedAt');
  });

  it('m4: a move on or completion that was refused says so; one that landed says so', async () => {
    advancedByA();
    expect(await dripSequenceDb.advanceEnrollment('e1', 1, DAY_LATER, 'linkedin', false, undefined, B)).toBe(false);
    expect(await dripSequenceDb.completeEnrollment('e1', 'completed', 'completed', 'linkedin', true, undefined, { step: 0 })).toBe(false);
    row({ claimedAt: T0 });
    expect(await dripSequenceDb.advanceEnrollment('e1', 1, DAY_LATER, 'linkedin', false, undefined, B)).toBe(true);
    expect(await dripSequenceDb.completeEnrollment('e1', 'completed', 'completed', 'linkedin', true, undefined, { step: 1 })).toBe(true);
  });

  it('m2: a note is never written over a note another server added since the pass read the list', async () => {
    row({ claimedAt: T0, stepNotes: [{ stepNumber: 1, stepName: 'Request', note: 'from A', at: T1, hold: true }] }); // A added it after B read none
    expect(await dripSequenceDb.setEnrollmentStepNotes('e1', [{ stepNumber: 1, stepName: 'Request', note: 'from B', at: T0 }], { step: 0 }, 0)).toBe(false);
    expect(rows.e1.stepNotes).toEqual([{ stepNumber: 1, stepName: 'Request', note: 'from A', at: T1, hold: true }]);
    // Built on the list as it is now: written, A's note kept.
    const both = [...rows.e1.stepNotes, { stepNumber: 1, stepName: 'Request', note: 'from B', at: T0 }];
    expect(await dripSequenceDb.setEnrollmentStepNotes('e1', both, { step: 0 }, 1)).toBe(true);
    expect(rows.e1.stepNotes).toEqual(both);
  });

  it('m2: the first note of a row with no notes yet, and a write with no count (as before), are written', async () => {
    row({ claimedAt: T0 });
    expect(await dripSequenceDb.setEnrollmentStepNotes('e1', [{ stepNumber: 1, stepName: 'R', note: 'n', at: T0 }], B, 0)).toBe(true);
    expect(await dripSequenceDb.setEnrollmentStepNotes('e1', [{ stepNumber: 2, stepName: 'R', note: 'n', at: T0 }])).toBe(true);
    expect(rows.e1.stepNotes).toEqual([{ stepNumber: 2, stepName: 'R', note: 'n', at: T0 }]);
  });

  it('a consistent read when asked for one, and the read as before otherwise', async () => {
    row({ claimedAt: T0 });
    expect(await dripSequenceDb.getEnrollment('e1', { consistentRead: true })).toMatchObject({ claimedAt: T0 });
    await dripSequenceDb.getEnrollment('e1');
    expect(mockGet.mock.calls[0][0]).toMatchObject({ ConsistentRead: true });
    expect(mockGet.mock.calls[1][0]).not.toHaveProperty('ConsistentRead');
  });
});

describe('every write a pass makes is a request DynamoDB accepts (no name or value left unused or undefined)', () => {
  const NOTE = [{ stepNumber: 1, stepName: 'R', note: 'n', at: T0 }];
  const SEND = { provider: 'resend', messageId: 'm1', to: 'lee@example.com' } as any;
  const writes: Array<[string, (g?: any) => Promise<unknown>]> = [
    ['snooze', (g) => dripSequenceDb.snoozeEnrollment('e1', 'next', undefined, undefined, 'mailbox', g)],
    ['snooze held', (g) => dripSequenceDb.snoozeEnrollment('e1', 'next', undefined, 'sender_not_allowed', 'mailbox', g)],
    ['snooze streak', (g) => dripSequenceDb.snoozeEnrollment('e1', 'next', 'continue', undefined, 'mailbox', g)],
    ['snooze restart LinkedIn', (g) => dripSequenceDb.snoozeEnrollment('e1', 'next', 'restart', undefined, 'linkedIn', g)],
    ['wait', (g) => dripSequenceDb.waitForLinkedIn('e1', 'next', T0, 0, 0, 'why', g)],
    ['notes', (g) => dripSequenceDb.setEnrollmentStepNotes('e1', NOTE, g)],
    ['notes on none', (g) => dripSequenceDb.setEnrollmentStepNotes('e1', NOTE, g, 0)],
    ['advance sent', (g) => dripSequenceDb.advanceEnrollment('e1', 1, 'next', 'email', true, SEND, g)],
    ['advance passed over', (g) => dripSequenceDb.advanceEnrollment('e1', 1, 'next', 'linkedin', false, undefined, g)],
    ['complete sent', (g) => dripSequenceDb.completeEnrollment('e1', 'completed', 'completed', 'linkedin', true, g)],
    ['complete passed over', (g) => dripSequenceDb.completeEnrollment('e1', 'completed_no_sends', 'completed', 'linkedin', false, g)],
    ['exit', (g) => dripSequenceDb.exitEnrollment('e1', 'manual', g)],
  ];
  it.each(writes)('%s: with the pass\'s guard, with a step-only guard and with none', async (_name, write) => {
    for (const guard of [B, { step: 0 }, undefined]) {
      row({ claimedAt: T0 });
      await expect(write(guard)).resolves.not.toBe(false);
    }
  });

  it('release: with the pass\'s guard and with none (it never throws, so the table\'s answer is checked)', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    for (const guard of [B, undefined]) {
      row({ claimedAt: T0 });
      await dripSequenceDb.releaseEnrollmentClaim('e1', guard);
      expect(rows.e1).not.toHaveProperty('claimedAt');
    }
    expect(console.error).not.toHaveBeenCalled();
  });

  it('claim: at a step and not', async () => {
    row();
    expect(await dripSequenceDb.claimEnrollment('e1', 'server-B', undefined, 0, T0)).toBe(true);
    row();
    expect(await dripSequenceDb.claimEnrollment('e1', 'server-B')).toBe(true);
  });
});

describe('the fake table refuses what DynamoDB refuses', () => {
  const update = (p: any) => table.update({ TableName: 't', Key: { enrollmentId: 'e1' }, ...p }).promise();
  beforeEach(() => { row(); });

  it('a value given and not used', async () => {
    await expect(update({ UpdateExpression: 'SET nextSendAt = :next', ExpressionAttributeValues: { ':next': 'n', ':spare': 1 } }))
      .rejects.toMatchObject({ code: 'ValidationException', message: expect.stringContaining('ExpressionAttributeValues unused') });
  });

  it('a name given and not used', async () => {
    await expect(update({ UpdateExpression: 'SET nextSendAt = :next', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':next': 'n' } }))
      .rejects.toMatchObject({ code: 'ValidationException', message: expect.stringContaining('ExpressionAttributeNames unused') });
  });

  it('a value or name used and not given, and a reserved word unaliased', async () => {
    await expect(update({ UpdateExpression: 'SET nextSendAt = :next' })).rejects.toMatchObject({ code: 'ValidationException' });
    await expect(update({ UpdateExpression: 'SET #x = :next', ExpressionAttributeValues: { ':next': 'n' } })).rejects.toMatchObject({ code: 'ValidationException' });
    await expect(update({ UpdateExpression: 'SET nextSendAt = :next', ConditionExpression: 'status = :a', ExpressionAttributeValues: { ':next': 'n', ':a': 'active' } }))
      .rejects.toMatchObject({ code: 'ValidationException' });
  });

  it('an unused value is refused also when the condition does not hold, and nothing is written', async () => {
    const before = { ...rows.e1 };
    await expect(update({ UpdateExpression: 'SET nextSendAt = :next', ConditionExpression: 'currentStep = :one', ExpressionAttributeValues: { ':next': 'n', ':one': 1, ':spare': 1 } }))
      .rejects.toMatchObject({ code: 'ValidationException' });
    expect(rows.e1).toEqual(before);
  });

  it('OR, parentheses, attribute_not_exists and size read as DynamoDB reads them; a missing attribute compares false', async () => {
    await update({ UpdateExpression: 'SET a = :v', ConditionExpression: '(attribute_not_exists(claimedAt) OR claimedAt <= :t) AND currentStep = :zero', ExpressionAttributeValues: { ':v': 1, ':t': T0, ':zero': 0 } });
    expect(rows.e1.a).toBe(1);
    await expect(update({ UpdateExpression: 'SET a = :v', ConditionExpression: 'claimedAt = :t', ExpressionAttributeValues: { ':v': 2, ':t': T0 } })).rejects.toMatchObject({ code: 'ConditionalCheckFailedException' });
    await expect(update({ UpdateExpression: 'SET a = :v', ConditionExpression: 'size(stepNotes) = :zero', ExpressionAttributeValues: { ':v': 2, ':zero': 0 } })).rejects.toMatchObject({ code: 'ConditionalCheckFailedException' });
    await update({ UpdateExpression: 'SET stepNotes = list_append(if_not_exists(stepNotes, :none), :n)', ExpressionAttributeValues: { ':none': [], ':n': ['x'] } });
    await update({ UpdateExpression: 'SET a = :v', ConditionExpression: 'size(stepNotes) = :one', ExpressionAttributeValues: { ':v': 3, ':one': 1 } });
    expect(rows.e1).toMatchObject({ a: 3, stepNotes: ['x'] });
  });
});
