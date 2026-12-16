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
