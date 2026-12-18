/**
 * ENG-3261: a worker pass that outlived its 10-minute claim must not write over an enrollment another server moved on (found on the test server: pass B's
 * "contact or sequence changed" wait pulled the follow-up email of a request pass A had just sent from a day later to five minutes later, and left B's
 * step-0 wait reason on a row at step 1). The table here is in memory and keeps DynamoDB's promises for the expressions these writes use: a write with a
 * condition that does not hold changes nothing and fails with ConditionalCheckFailedException.
 */
const mockUpdate = jest.fn();
jest.mock('aws-sdk', () => {
  const client = () => ({ update: mockUpdate });
  return {
    __esModule: true,
    default: { DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) }, config: { update: jest.fn() } },
    DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) },
    config: { update: jest.fn() },
  };
});

import { dripSequenceDb } from '../services/dripSequenceDb';

let rows: Record<string, any>;

const attr = (token: string, names: Record<string, string> = {}): string => (token.startsWith('#') ? names[token] : token);
const value = (token: string, values: Record<string, any>): any => {
  if (!(token in values)) throw new Error(`fake table: no value for ${token}`);
  return values[token];
};

/** `a = :v AND #b = :w`: the only condition form the guarded writes use. Anything else fails loudly, so a test never passes on a condition it ignored. */
function holds(row: any, condition: string, names: Record<string, string>, values: Record<string, any>): boolean {
  return condition.split(' AND ').every((term) => {
    const m = term.trim().match(/^(#?\w+) = (:\w+)$/);
    if (!m) throw new Error(`fake table: unsupported condition term "${term}"`);
    return row?.[attr(m[1], names)] === value(m[2], values);
  });
}

/** `SET a = :v, b = if_not_exists(b, :w) REMOVE c, d`. */
function apply(row: any, expression: string, names: Record<string, string>, values: Record<string, any>): void {
  const [, set = '', remove = ''] = expression.match(/^(?:SET (.*?))?(?: ?REMOVE (.*))?$/) ?? [];
  for (const part of set ? set.split(/, (?![^(]*\))/) : []) {
    const m = part.trim().match(/^(#?\w+) = (?:(:\w+)|if_not_exists\((#?\w+), (:\w+)\))$/);
    if (!m) throw new Error(`fake table: unsupported SET "${part}"`);
    const key = attr(m[1], names);
    row[key] = m[2] ? value(m[2], values) : (row[key] ?? value(m[4], values));
  }
  for (const key of remove ? remove.split(',').map((k) => attr(k.trim(), names)) : []) delete row[key];
}

beforeEach(() => {
  rows = {};
  mockUpdate.mockReset();
  mockUpdate.mockImplementation((p: any) => ({
    promise: async () => {
      const row = rows[p.Key.enrollmentId];
      if (p.ConditionExpression && !holds(row, p.ConditionExpression, p.ExpressionAttributeNames, p.ExpressionAttributeValues)) {
        throw Object.assign(new Error('The conditional request failed'), { code: 'ConditionalCheckFailedException' });
      }
      apply(row, p.UpdateExpression, p.ExpressionAttributeNames, p.ExpressionAttributeValues ?? {});
      return {};
    },
  }));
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
    await dripSequenceDb.completeEnrollment('e1', 'completed_no_sends', 'completed', 'linkedin', false, { step: 0 });
    expect(rows.e1).toEqual(before);
    row({ currentStep: 0 });
    await dripSequenceDb.completeEnrollment('e1', 'completed', 'completed', 'linkedin', true, { step: 0 });
    expect(rows.e1.status).toBe('completed');
  });
});

describe('claimEnrollment keeps the time it is given as the claim', () => {
  it('writes the caller\'s time as claimedAt and judges "due" on it', async () => {
    row({ nextSendAt: T0 });
    mockUpdate.mockImplementation(() => ({ promise: async () => ({}) }));
    expect(await dripSequenceDb.claimEnrollment('e1', 'server-B', undefined, 0, T0)).toBe(true);
    expect(mockUpdate.mock.calls[0][0].ExpressionAttributeValues).toMatchObject({ ':now': T0, ':instanceId': 'server-B', ':atStep': 0 });
  });
});
