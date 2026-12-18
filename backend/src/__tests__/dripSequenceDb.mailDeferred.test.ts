/** ENG-3401 — what is written when the sending mailbox could not be read, and when that record is cleared. Reads the UpdateExpression DynamoDB would receive. */
const mockUpdate = jest.fn();
jest.mock('aws-sdk', () => {
  const client = () => ({ update: mockUpdate });
  return { __esModule: true, default: { DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) }, config: { update: jest.fn() } }, DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) }, config: { update: jest.fn() } };
});

import { dripSequenceDb } from '../services/dripSequenceDb';

const ok = () => ({ promise: () => Promise.resolve({}) });
const last = () => mockUpdate.mock.calls[mockUpdate.mock.calls.length - 1][0];
beforeEach(() => { mockUpdate.mockReset(); mockUpdate.mockImplementation(ok); });

describe('snoozeEnrollment and the unreadable-mailbox streak', () => {
  it("'continue' keeps the start of the streak and stamps the last unreadable check", async () => {
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-17T00:00:00Z', 'continue');
    const p = last();
    expect(p.UpdateExpression).toContain('mailDeferredSince = if_not_exists(mailDeferredSince, :now)');
    expect(p.UpdateExpression).toContain('mailDeferredAt = :now');
    expect(p.UpdateExpression).not.toMatch(/REMOVE[^,]*mailDeferred/);
  });

  it("'restart' begins a new streak now", async () => {
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-17T00:00:00Z', 'restart');
    expect(last().UpdateExpression).toContain('mailDeferredSince = :now');
    expect(last().UpdateExpression).toContain('mailDeferredAt = :now');
  });

  it('true is the same as continue (older callers)', async () => {
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-17T00:00:00Z', true);
    expect(last().UpdateExpression).toContain('if_not_exists(mailDeferredSince');
  });

  it('any other snooze ends the streak: it comes after a mailbox check that completed', async () => {
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-17T00:00:00Z');
    expect(last().UpdateExpression).toMatch(/REMOVE claimedAt, mailDeferredSince, mailDeferredAt/);
    expect(last().ExpressionAttributeValues).not.toHaveProperty(':now');
  });

  it('advancing a step ends it too, whether or not an email send is recorded', async () => {
    await dripSequenceDb.advanceEnrollment('e1', 1, '2026-12-17T00:00:00Z', 'email', true);
    expect(last().UpdateExpression).toMatch(/REMOVE claimedAt, mailDeferredSince, mailDeferredAt/);
    await dripSequenceDb.advanceEnrollment('e1', 1, '2026-12-17T00:00:00Z', 'email', true, { provider: 'gmail', accountId: 'a@b.com', messageId: 'm', to: 'x@y.com' } as any);
    expect(last().UpdateExpression).toMatch(/REMOVE claimedAt, mailDeferredSince, mailDeferredAt/);
  });
});

describe('ENG-3401: why a step is held', () => {
  it('a hold for a sender reason records it and since when, keeping the first time', async () => {
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-17T00:00:00Z', undefined, 'sender_not_allowed');
    expect(last().UpdateExpression).toBe('SET nextSendAt = :next, heldReason = :why, heldAt = if_not_exists(heldAt, :now) REMOVE claimedAt, mailDeferredSince, mailDeferredAt');
    expect(last().ExpressionAttributeValues).toMatchObject({ ':why': 'sender_not_allowed', ':next': '2026-12-17T00:00:00Z' });
  });

  it('any other snooze, a step advanced or an enrollment completed clears it', async () => {
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-17T00:00:00Z');
    expect(last().UpdateExpression).toMatch(/REMOVE .*heldReason, heldAt/);
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-17T00:00:00Z', 'continue');
    expect(last().UpdateExpression).toMatch(/REMOVE .*heldReason, heldAt/);
    await dripSequenceDb.advanceEnrollment('e1', 1, '2026-12-17T00:00:00Z', 'email', false);
    expect(last().UpdateExpression).toMatch(/REMOVE .*heldReason, heldAt/);
    await dripSequenceDb.completeEnrollment('e1', 'completed', 'completed', 'email', true);
    expect(last().UpdateExpression).toMatch(/REMOVE .*heldReason, heldAt/);
  });

  it('the owner alert mark is set only once until cleared', async () => {
    mockUpdate.mockImplementationOnce(ok).mockImplementationOnce(() => ({ promise: () => Promise.reject(Object.assign(new Error('c'), { code: 'ConditionalCheckFailedException' })) }));
    expect(await dripSequenceDb.markSenderRefusalAlerted('s1')).toBe(true);
    expect(last().ConditionExpression).toBe('attribute_exists(sequenceId) AND attribute_not_exists(senderRefusalAlertedAt)');
    expect(await dripSequenceDb.markSenderRefusalAlerted('s1')).toBe(false);
    await dripSequenceDb.clearSenderRefusalAlert('s1');
    expect(last().UpdateExpression).toBe('REMOVE senderRefusalAlertedAt');
  });
});
