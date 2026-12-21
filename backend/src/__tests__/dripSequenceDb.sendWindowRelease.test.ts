/**
 * Send window removed or changed: the steps that wait only for the old window (or a pacing slot) are made due again, at their own due time, and nothing
 * else is touched (a step waiting for its delay, a later step, a row another server moved). A sequence that never had a window costs nothing.
 */
const mockPut = jest.fn();
const mockUpdate = jest.fn();
const mockGet = jest.fn();
const mockQuery = jest.fn();
jest.mock('aws-sdk', () => {
  const client = () => ({ put: mockPut, update: mockUpdate, get: mockGet, query: mockQuery });
  return { __esModule: true, default: { DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) }, config: { update: jest.fn() } }, DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) }, config: { update: jest.fn() } };
});

import { dripSequenceDb } from '../services/dripSequenceDb';

const ok = (value: unknown = {}) => ({ promise: () => Promise.resolve(value) });
const NOW = Date.parse('2026-12-21T15:00:00Z');
const NY = { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 17, timezone: 'America/New_York', timezoneMode: 'recipient' };
const row = (id: string, over: Record<string, unknown>) => ({ enrollmentId: id, sequenceId: 'seq-1', status: 'active', currentStep: 0, nextSendAt: '2026-12-22T14:05:00.000Z', ...over });
const settle = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  mockPut.mockReset().mockImplementation(() => ok());
  mockUpdate.mockReset().mockImplementation(() => ok({ Attributes: {} }));
  mockQuery.mockReset().mockImplementation(() => ok({ Items: [] }));
  mockGet.mockReset();
});

describe('releaseSendWindowWaits', () => {
  it('a step waiting for the window becomes due now; a next step moved to the opening becomes due at its own time; nothing else is written', async () => {
    mockQuery.mockImplementation(() => ok({ Items: [
      row('waiting', { windowWait: { step: 0, dueAt: '2026-12-18T15:00:00.000Z' } }),
      row('moved', { currentStep: 1, nextSendAt: '2026-12-28T14:00:00.000Z', windowWait: { step: 1, dueAt: '2026-12-26T20:00:00.000Z' } }),
      row('delay', { currentStep: 1, nextSendAt: '2026-12-24T15:00:00.000Z', windowWait: { step: 0, dueAt: '2026-12-18T15:00:00.000Z' } }), // the marker is about step 0: step 1 waits for its delay
      row('plain', {}), // no marker: waits for its delay
      row('due', { nextSendAt: '2026-12-21T14:00:00.000Z', windowWait: { step: 0, dueAt: '2026-12-18T15:00:00.000Z' } }), // due already
      row('claim#x', { windowWait: { step: 0, dueAt: '2026-12-18T15:00:00.000Z' } }),
    ] }));
    expect(await dripSequenceDb.releaseSendWindowWaits('seq-1', NOW)).toBe(2);
    const writes = mockUpdate.mock.calls.map((c) => c[0]);
    expect(writes.map((w) => [w.Key.enrollmentId, w.ExpressionAttributeValues[':at']])).toEqual([
      ['waiting', '2026-12-21T15:00:00.000Z'],
      ['moved', '2026-12-26T20:00:00.000Z'],
    ]);
    for (const w of writes) {
      expect(w.UpdateExpression).toBe('SET nextSendAt = :at REMOVE windowWait');
      // Only while the row is as read: still active, at that step, with that next look (another server may have sent or moved it).
      expect(w.ConditionExpression).toBe('#s = :active AND currentStep = :step AND nextSendAt = :was');
    }
    expect(writes[0].ExpressionAttributeValues).toMatchObject({ ':active': 'active', ':step': 0, ':was': '2026-12-22T14:05:00.000Z' });
    const q = mockQuery.mock.calls[0][0];
    expect(q).toMatchObject({ IndexName: 'sequenceId-status-index', ExpressionAttributeValues: { ':sid': 'seq-1', ':active': 'active' } });
  });

  it('a row another server moved meanwhile is left alone (its condition fails), and the others still go; other errors are thrown', async () => {
    mockQuery.mockImplementation(() => ok({ Items: [row('a', { windowWait: { step: 0, dueAt: '2026-12-18T15:00:00.000Z' } }), row('b', { windowWait: { step: 0, dueAt: '2026-12-18T15:00:00.000Z' } })] }));
    mockUpdate.mockImplementationOnce(() => ({ promise: () => Promise.reject(Object.assign(new Error('x'), { code: 'ConditionalCheckFailedException' })) }));
    expect(await dripSequenceDb.releaseSendWindowWaits('seq-1', NOW)).toBe(1);
    mockUpdate.mockReset().mockImplementation(() => ({ promise: () => Promise.reject(Object.assign(new Error('throttled'), { code: 'ProvisionedThroughputExceededException' })) }));
    await expect(dripSequenceDb.releaseSendWindowWaits('seq-1', NOW)).rejects.toThrow('throttled');
  });

  it('reads every page', async () => {
    mockQuery
      .mockImplementationOnce(() => ok({ Items: [row('a', { windowWait: { step: 0, dueAt: '2026-12-18T15:00:00.000Z' } })], LastEvaluatedKey: { k: 1 } }))
      .mockImplementationOnce(() => ok({ Items: [row('b', { windowWait: { step: 0, dueAt: '2026-12-18T15:00:00.000Z' } })] }));
    expect(await dripSequenceDb.releaseSendWindowWaits('seq-1', NOW)).toBe(2);
    expect(mockQuery.mock.calls[1][0].ExclusiveStartKey).toEqual({ k: 1 });
  });
});

describe('updateSequence lets the waits go when the window is removed or changed, and only then', () => {
  const stored = (sendWindow?: unknown) => mockGet.mockImplementation(() => ok({ Item: { sequenceId: 'seq-1', userId: 'u1', name: 'S', status: 'active', exitConditions: { onUnsubscribe: true }, steps: [], updatedAt: 't', ...(sendWindow ? { sendWindow } : {}) } }));

  it.each([
    ['removed (switched off)', NY, null, true],
    ['changed', NY, { ...NY, startHour: 8 }, true],
    ['saved unchanged', NY, { ...NY }, false],
    ['saved unchanged, its stored keys in another order', NY, { timezoneMode: 'recipient', timezone: 'America/New_York', endHour: 17, startHour: 9, days: [1, 2, 3, 4, 5] }, false],
    ['not in the save (a rename)', NY, undefined, false],
    ['added to a sequence that had none (nothing can be waiting for it)', undefined, NY, false],
    ['a sequence without a window, saved without one', undefined, null, false],
  ])('%s', async (_label, before, after, releases) => {
    stored(before);
    await dripSequenceDb.updateSequence('seq-1', 'u1', { name: 'S2', ...(after !== undefined ? { sendWindow: after as any } : {}) });
    await settle();
    expect(mockQuery).toHaveBeenCalledTimes(releases ? 1 : 0);
  });

  it('a failure to let them go does not fail the save (logged)', async () => {
    stored(NY);
    mockQuery.mockImplementation(() => ({ promise: () => Promise.reject(new Error('boom')) }));
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(dripSequenceDb.updateSequence('seq-1', 'u1', { sendWindow: null })).resolves.toBeDefined();
    await settle();
    expect(err.mock.calls.some((c) => String(c[0]).includes('could not be let go'))).toBe(true);
    err.mockRestore();
  });
});

describe('what a wait for the window records', () => {
  const wait = { step: 1, dueAt: '2026-12-18T15:00:00.000Z' };
  it('the window wait (next_only) and the ordinary snooze write it with the wait; without it their writes are exactly as before', async () => {
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-22T14:00:00.000Z', 'next_only', undefined, 'mailbox', undefined, {}, wait);
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-22T14:00:00.000Z', undefined, undefined, 'mailbox', undefined, {}, wait);
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-22T14:00:00.000Z', 'next_only');
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-22T14:00:00.000Z');
    const [a, b, c, d] = mockUpdate.mock.calls.map((x) => x[0]);
    expect(a.UpdateExpression).toBe('SET nextSendAt = :next, windowWait = :ww REMOVE claimedAt');
    expect(a.ExpressionAttributeValues[':ww']).toEqual(wait);
    expect(b.UpdateExpression).toMatch(/^SET nextSendAt = :next, windowWait = :ww REMOVE claimedAt, mailDeferredSince/);
    expect(b.ExpressionAttributeValues[':ww']).toEqual(wait);
    expect(c.UpdateExpression).toBe('SET nextSendAt = :next REMOVE claimedAt');
    expect(d.UpdateExpression).toMatch(/^SET nextSendAt = :next REMOVE claimedAt, mailDeferredSince/);
    for (const x of [c, d]) expect(x.ExpressionAttributeValues).not.toHaveProperty(':ww');
  });

  it('the move to a next step written with its window wait; without one, as before', async () => {
    await dripSequenceDb.advanceEnrollment('e1', 1, '2026-12-28T14:00:00.000Z', 'email', true, undefined, undefined, wait);
    await dripSequenceDb.advanceEnrollment('e1', 1, '2026-12-28T14:00:00.000Z', 'email', true);
    const [a, b] = mockUpdate.mock.calls.map((x) => x[0]);
    expect(a.UpdateExpression).toMatch(/^SET currentStep = :step, nextSendAt = :next, windowWait = :ww, lastEmailSentAt = :sent REMOVE/);
    expect(a.ExpressionAttributeValues[':ww']).toEqual(wait);
    expect(b.UpdateExpression).toMatch(/^SET currentStep = :step, nextSendAt = :next, lastEmailSentAt = :sent REMOVE/);
    expect(b.ExpressionAttributeValues).not.toHaveProperty(':ww');
  });
});
