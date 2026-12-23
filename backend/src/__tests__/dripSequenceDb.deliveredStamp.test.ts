/**
 * The `delivered` flag, asserted where it becomes a RECORD.
 *
 * Review 6 caught this: the worker test asserts `delivered === false` reaching a MOCKED
 * advanceEnrollment/completeEnrollment, which proves the argument is passed and nothing
 * about what it does. Deleting the conditional in the UpdateExpression failed zero tests
 * in the whole repo — the fix the commit led with had no coverage at any layer.
 *
 * These tests read the UpdateExpression that DynamoDB would actually receive.
 */
const mockUpdate = jest.fn();
jest.mock('aws-sdk', () => {
  const client = () => ({ update: mockUpdate });
  return {
    __esModule: true,
    default: {
      DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) },
      config: { update: jest.fn() },
    },
    DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) },
    config: { update: jest.fn() },
  };
});

import { dripSequenceDb } from '../services/dripSequenceDb';

const ok = () => ({ promise: () => Promise.resolve({}) });
const lastCall = () => mockUpdate.mock.calls[mockUpdate.mock.calls.length - 1][0];

beforeEach(() => {
  mockUpdate.mockReset();
  mockUpdate.mockImplementation(ok);
});

describe('advanceEnrollment — the sent-timestamp is a record of a real send', () => {
  it('STAMPS the channel timestamp when the step was delivered', async () => {
    await dripSequenceDb.advanceEnrollment('e1', 1, '2026-01-02T00:00:00Z', 'email', true);
    const p = lastCall();
    expect(p.UpdateExpression).toContain('lastEmailSentAt = :sent');
    expect(p.ExpressionAttributeValues[':sent']).toEqual(expect.any(String));
  });

  it('does NOT stamp it when the step was SKIPPED', async () => {
    await dripSequenceDb.advanceEnrollment('e1', 1, '2026-01-02T00:00:00Z', 'email', false);
    const p = lastCall();
    expect(p.UpdateExpression).not.toContain('lastEmailSentAt');
    // DynamoDB rejects an ExpressionAttributeValues entry the expression never uses.
    expect(p.ExpressionAttributeValues).not.toHaveProperty(':sent');
    // and the rest of the update still happens
    expect(p.UpdateExpression).toContain('currentStep = :step');
    expect(p.UpdateExpression).toContain('REMOVE claimedAt');
  });

  it('names the LinkedIn field for a LinkedIn step', async () => {
    await dripSequenceDb.advanceEnrollment('e1', 1, '2026-01-02T00:00:00Z', 'linkedin', true);
    expect(lastCall().UpdateExpression).toContain('lastLinkedInSentAt = :sent');
  });

  it('ENG-3401: appends the sent message ids in the same write, and only for a delivered step', async () => {
    const send = { provider: 'gmail' as const, accountId: 'a', messageId: 'm', threadId: 't', to: 'x@y.com' };
    await dripSequenceDb.advanceEnrollment('e1', 1, '2026-01-02T00:00:00Z', 'email', true, send);
    expect(lastCall().UpdateExpression).toContain('emailSends = list_append(if_not_exists(emailSends, :none), :send)');
    expect(lastCall().ExpressionAttributeValues).toMatchObject({ ':none': [], ':send': [send] });

    await dripSequenceDb.advanceEnrollment('e1', 1, '2026-01-02T00:00:00Z', 'email', false, send);
    expect(lastCall().UpdateExpression).not.toContain('emailSends');
    expect(lastCall().ExpressionAttributeValues).not.toHaveProperty(':send');
  });
});

describe('completeEnrollment — same contract on the terminal write', () => {
  it('STAMPS on a delivered final step', async () => {
    await dripSequenceDb.completeEnrollment('e1', 'completed', 'completed', 'linkedin', true);
    const p = lastCall();
    expect(p.UpdateExpression).toContain('lastLinkedInSentAt = :sent');
    expect(p.ExpressionAttributeValues[':sent']).toEqual(expect.any(String));
  });

  it('does NOT stamp when the final step was skipped', async () => {
    await dripSequenceDb.completeEnrollment('e1', 'completed', 'completed', 'linkedin', false);
    const p = lastCall();
    expect(p.UpdateExpression).not.toContain('SentAt = :sent');
    expect(p.ExpressionAttributeValues).not.toHaveProperty(':sent');
    expect(p.UpdateExpression).toContain('exitReason = :reason');
    expect(p.ExpressionAttributeNames['#s']).toBe('status');
  });
});

describe('snoozeEnrollment (ENG-3401)', () => {
  it('a profile that cannot be checked keeps a streak of its own; the mailbox was read before it, so its streak ends; the mailbox\'s leaves it alone', async () => {
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-18T10:00:00.000Z', 'continue', undefined, 'profile');
    expect(lastCall().UpdateExpression).toBe('SET nextSendAt = :next, profileCheckDeferredAt = :now, profileCheckDeferredSince = if_not_exists(profileCheckDeferredSince, :now) REMOVE claimedAt, heldReason, heldAt, heldDetail, heldAccount, holdStartedAt, heldSend, busyCount, mailDeferredSince, mailDeferredAt, linkedInDeferredSince, linkedInDeferredAt'); // ENG-3261: the LinkedIn conversation was read before it too B2 (intended): a hold's send and busy count end with it
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-18T10:00:00.000Z', 'restart', undefined, 'profile');
    expect(lastCall().UpdateExpression).toContain('profileCheckDeferredSince = :now');
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-18T10:00:00.000Z', 'continue');
    expect(lastCall().UpdateExpression).not.toContain('profileCheck');
    expect(lastCall().UpdateExpression).toBe('SET nextSendAt = :next, mailDeferredAt = :now, mailDeferredSince = if_not_exists(mailDeferredSince, :now) REMOVE claimedAt, heldReason, heldAt, heldDetail, heldAccount, holdStartedAt, heldSend, busyCount'); // B2 (intended): a hold's send and busy count end with it
    // A step done with ends it.
    await dripSequenceDb.advanceEnrollment('e1', 1, '2026-12-18T10:00:00.000Z', 'linkedin', false);
    expect(lastCall().UpdateExpression).toContain('profileCheckDeferredSince, profileCheckDeferredAt');
    await dripSequenceDb.advanceEnrollment('e1', 1, '2026-12-18T10:00:00.000Z', 'linkedin', true);
    expect(lastCall().UpdateExpression).toContain('profileCheckDeferredSince, profileCheckDeferredAt');
  });

  it('a hold (B1-M) moves the next attempt, ends every streak, writes or removes its detail and account in both branches, and keeps the run of read failures (holdStartedAt) in both', async () => {
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-18T10:00:00.000Z', undefined, 'mailbox_busy');
    expect(lastCall().UpdateExpression).toBe('SET nextSendAt = :next, heldAt = if_not_exists(heldAt, :now), holdStartedAt = if_not_exists(holdStartedAt, :now) REMOVE claimedAt, mailDeferredSince, mailDeferredAt, linkedInDeferredSince, linkedInDeferredAt, profileCheckDeferredSince, profileCheckDeferredAt, heldDetail, heldAccount, heldSend, busyCount'); // B2: a hold that names no send and no busy count removes both
    expect(lastCall().ConditionExpression).toBe('heldReason = :why');
    mockUpdate.mockImplementationOnce(() => ({ promise: () => Promise.reject(Object.assign(new Error('c'), { code: 'ConditionalCheckFailedException' })) }));
    const account = { provider: 'gmail' as const, accountId: 'a@x.com', label: 'a@x.com' };
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-18T10:00:00.000Z', undefined, 'mailbox_disconnected', 'mailbox', undefined, { detail: 'revoked', account, keepProfileStreak: true });
    expect(lastCall().UpdateExpression).toBe('SET nextSendAt = :next, heldReason = :why, heldAt = :now, heldDetail = :detail, heldAccount = :account, holdStartedAt = if_not_exists(holdStartedAt, :now) REMOVE claimedAt, mailDeferredSince, mailDeferredAt, linkedInDeferredSince, linkedInDeferredAt, heldSend, busyCount'); // B2 (intended): a hold's send and busy count end with it
    expect(lastCall().ExpressionAttributeValues).toMatchObject({ ':detail': 'revoked', ':account': account, ':why': 'mailbox_disconnected' });
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-18T10:00:00.000Z');
    expect(lastCall().UpdateExpression).toBe('SET nextSendAt = :next REMOVE claimedAt, mailDeferredSince, mailDeferredAt, linkedInDeferredSince, linkedInDeferredAt, profileCheckDeferredSince, profileCheckDeferredAt, heldReason, heldAt, heldDetail, heldAccount, holdStartedAt, heldSend, busyCount'); // B2 (intended): a hold's send and busy count end with it
  });
});

describe('exitEnrollment — an exit sends nothing', () => {
  it.each([
    ['unsubscribed', 'unsubscribed'],
    ['converted', 'exited'],
    ['engagement', 'exited'],
    ['bounced', 'bounced'],
  ])('%s never records a send', async (reason, expectedStatus) => {
    await dripSequenceDb.exitEnrollment('e1', reason as any);
    const p = lastCall();
    // This is the highest-volume caller. It defaulted to delivered=true, so every
    // unsubscribe stamped lastEmailSentAt for a message that never existed.
    expect(p.UpdateExpression).not.toContain('SentAt = :sent');
    expect(p.ExpressionAttributeValues).not.toHaveProperty(':sent');
    expect(p.ExpressionAttributeValues[':status']).toBe(expectedStatus);
    expect(p.UpdateExpression).not.toContain('exitNote'); // an exit without a note writes exactly what it did before
    expect(p.ExpressionAttributeValues).not.toHaveProperty(':note');
  });

  it('ENG-3401: an exit with a note for the customer stores it as exitNote, and still records no send', async () => {
    await dripSequenceDb.exitEnrollment('e1', 'reply_check_unavailable', 'Stopped without sending: ...');
    const p = lastCall();
    expect(p.UpdateExpression).toBe('SET #s = :status, exitReason = :reason, completedAt = :ts, exitNote = :note REMOVE claimedAt, heldReason, heldAt, heldDetail, heldAccount, holdStartedAt, heldSend, busyCount, linkedInWaitReason, exitCause'); // B2 (intended): a hold's send and busy count end with it, an exit with no cause removes any earlier one
    expect(p.ExpressionAttributeValues).toMatchObject({ ':status': 'exited', ':reason': 'reply_check_unavailable', ':note': 'Stopped without sending: ...' });
    expect(p.ExpressionAttributeValues).not.toHaveProperty(':sent');
  });
});

describe('ENG-3401 B1-S test 5: an exit and its cause are one conditional write', () => {
  const cause = { cause: 'reply_check_unavailable' as const, at: '2026-12-21T00:00:00.000Z' };
  it('one UpdateItem carries the exit, the cause and the pass guard\'s condition', async () => {
    expect(await dripSequenceDb.exitEnrollment('e1', 'reply_check_unavailable', 'note', { step: 2, claimedAt: 'c1' }, cause)).toBe(true);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    const p = lastCall();
    expect(p.UpdateExpression).toContain('exitReason = :reason');
    expect(p.UpdateExpression).toContain('exitCause = :cause');
    expect(p.UpdateExpression).not.toMatch(/REMOVE .*exitCause/);
    expect(p.ExpressionAttributeValues[':cause']).toEqual(cause);
    expect(p.ConditionExpression).toEqual(expect.any(String));
  });
  it('guard refused: neither the exit nor the cause is written (false, no second write)', async () => {
    mockUpdate.mockImplementation(() => ({ promise: () => Promise.reject(Object.assign(new Error('refused'), { code: 'ConditionalCheckFailedException' })) }));
    expect(await dripSequenceDb.exitEnrollment('e1', 'replied', undefined, { step: 2, claimedAt: 'c1' }, { cause: 'reply_rule', at: cause.at, stopKind: 'replied' })).toBe(false);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });
});
