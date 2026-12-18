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

  it('the owner alert mark names the step and sender, and is refused for the same ones or within 24 hours of the last email', async () => {
    mockUpdate.mockImplementationOnce(ok).mockImplementationOnce(() => ({ promise: () => Promise.reject(Object.assign(new Error('c'), { code: 'ConditionalCheckFailedException' })) }));
    const mark = await dripSequenceDb.markSenderRefusalAlerted('s1', 2, 'snd');
    expect(typeof mark).toBe('string');
    const p = last();
    expect(p.UpdateExpression).toBe('SET senderRefusalAlertedAt = :mark, senderRefusalLastAlertAt = :mark, senderRefusalStep = :step, senderRefusalSenderId = :sender');
    expect(p.ConditionExpression).toBe('attribute_exists(sequenceId) AND (attribute_not_exists(senderRefusalLastAlertAt) OR senderRefusalLastAlertAt < :dayAgo) AND (attribute_not_exists(senderRefusalAlertedAt) OR senderRefusalStep <> :step OR senderRefusalSenderId <> :sender)');
    expect(Date.parse(mark!) - Date.parse(p.ExpressionAttributeValues[':dayAgo'])).toBe(24 * 3600 * 1000);
    expect(p.ExpressionAttributeValues).toMatchObject({ ':step': 2, ':sender': 'snd' });
    expect(await dripSequenceDb.markSenderRefusalAlerted('s1', 2, 'snd')).toBeNull();
  });

  it('clearing needs the sequence and the same step; a failed condition changes nothing and does not throw', async () => {
    mockUpdate.mockImplementation(() => ({ promise: () => Promise.reject(Object.assign(new Error('c'), { code: 'ConditionalCheckFailedException' })) }));
    await expect(dripSequenceDb.clearSenderRefusalAlert('gone', 2)).resolves.toBeUndefined();
    expect(last().ConditionExpression).toBe('attribute_exists(sequenceId) AND senderRefusalStep = :step');
    expect(last().UpdateExpression).toBe('REMOVE senderRefusalAlertedAt, senderRefusalStep, senderRefusalSenderId');
    await expect(dripSequenceDb.undoSenderRefusalAlert('gone', 'm')).resolves.toBeUndefined();
    expect(last().ConditionExpression).toBe('attribute_exists(sequenceId) AND senderRefusalAlertedAt = :mark');
  });
});
