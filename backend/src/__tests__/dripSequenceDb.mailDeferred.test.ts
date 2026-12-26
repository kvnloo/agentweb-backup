/** ENG-3401 — what is written when the sending mailbox could not be read, and when that record is cleared. Reads the UpdateExpression DynamoDB would receive. */
const mockUpdate = jest.fn();
jest.mock('aws-sdk', () => {
  const client = () => ({ update: mockUpdate });
  return { __esModule: true, default: { DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) }, config: { update: jest.fn() } }, DynamoDB: { DocumentClient: jest.fn().mockImplementation(client) }, config: { update: jest.fn() } };
});

import { dripSequenceDb } from '../services/dripSequenceDb';

const ok = () => ({ promise: () => Promise.resolve({}) });
const last = () => mockUpdate.mock.calls[mockUpdate.mock.calls.length - 1][0];
const conditional = () => ({ promise: () => Promise.reject(Object.assign(new Error('c'), { code: 'ConditionalCheckFailedException' })) });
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
  it('a hold for a sender reason records it and since when: the same reason keeps its time, another reason starts it again', async () => {
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-17T00:00:00Z', undefined, 'sender_not_allowed');
    // ENG-3261: the LinkedIn streak is over too
    expect(last().UpdateExpression).toBe('SET nextSendAt = :next, heldAt = if_not_exists(heldAt, :now) REMOVE claimedAt, mailDeferredSince, mailDeferredAt, linkedInDeferredSince, linkedInDeferredAt, profileCheckDeferredSince, profileCheckDeferredAt, heldDetail, heldAccount, holdStartedAt, heldSend, busyCount'); // B1-M: a sender hold carries no detail, account or run of read failures B2 (intended): a hold's send and busy count end with it
    expect(last().ConditionExpression).toBe('heldReason = :why');
    expect(last().ExpressionAttributeValues).toMatchObject({ ':why': 'sender_not_allowed', ':next': '2026-12-17T00:00:00Z' });
    mockUpdate.mockImplementationOnce(conditional);
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-17T00:00:00Z', undefined, 'sender_not_allowed');
    expect(last().UpdateExpression).toBe('SET nextSendAt = :next, heldReason = :why, heldAt = :now REMOVE claimedAt, mailDeferredSince, mailDeferredAt, linkedInDeferredSince, linkedInDeferredAt, profileCheckDeferredSince, profileCheckDeferredAt, heldDetail, heldAccount, holdStartedAt, heldSend, busyCount'); // B1-M: a sender hold carries no detail, account or run of read failures B2 (intended): a hold's send and busy count end with it
    expect(last().ConditionExpression).toBeUndefined();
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

  it('a held step is noted only when it has no note (the map is made first when the sequence has none); an existing note only gets its reason brought up to date', async () => {
    const note = { senderId: 'snd', wording: 'w', configured: '', stepNumber: 2, problem: 'Not sent: x' };
    mockUpdate
      .mockImplementationOnce(() => ({ promise: () => Promise.reject(Object.assign(new Error('The document path provided in the update expression is invalid for update'), { code: 'ValidationException' })) }))
      .mockImplementationOnce(ok)
      .mockImplementationOnce(ok)
      .mockImplementationOnce(conditional)
      .mockImplementationOnce(ok)
      .mockImplementationOnce(ok);
    expect(await dripSequenceDb.noteSenderRefusal('s1', 'k1', note)).toBe(true);
    const calls = mockUpdate.mock.calls.map((c: any[]) => c[0]);
    expect(calls[0].UpdateExpression).toBe('SET senderRefusals.#k = :entry');
    expect(calls[0].ConditionExpression).toBe('attribute_exists(sequenceId) AND attribute_not_exists(senderRefusals.#k)');
    expect(calls[0].ExpressionAttributeNames).toEqual({ '#k': 'k1' });
    expect(calls[0].ExpressionAttributeValues[':entry']).toMatchObject({ ...note, configuredAll: ['sender:'] });
    expect(calls[1].UpdateExpression).toBe('SET senderRefusals = :empty');
    expect(calls[1].ConditionExpression).toBe('attribute_exists(sequenceId) AND attribute_not_exists(senderRefusals)');
    expect(calls[2].UpdateExpression).toBe('SET senderRefusals.#k = :entry');
    expect(await dripSequenceDb.noteSenderRefusal('s1', 'k1', { ...note, configured: 's-9', problem: 'Not sent: y' })).toBe(false);
    const added = mockUpdate.mock.calls[mockUpdate.mock.calls.length - 2][0];
    expect(added.UpdateExpression).toBe('SET senderRefusals.#k.configuredAll = list_append(if_not_exists(senderRefusals.#k.configuredAll, :none), :tag)');
    expect(added.ConditionExpression).toBe('attribute_exists(sequenceId) AND attribute_exists(senderRefusals.#k) AND NOT contains(senderRefusals.#k.configuredAll, :setting)');
    expect(added.ExpressionAttributeValues).toEqual({ ':none': [], ':tag': ['sender:s-9'], ':setting': 'sender:s-9' });
    expect(last().UpdateExpression).toBe('SET senderRefusals.#k.problem = :problem');
    expect(last().ConditionExpression).toBe('attribute_exists(sequenceId) AND attribute_exists(senderRefusals.#k) AND senderRefusals.#k.problem <> :problem');
    expect(last().ExpressionAttributeValues).toEqual({ ':problem': 'Not sent: y' });
  });

  it('the owner email lease: taken only when no email is due later, and runs out after an hour', async () => {
    mockUpdate.mockImplementationOnce(ok).mockImplementationOnce(conditional);
    const lease = await dripSequenceDb.claimSenderRefusalEmail('s1');
    const p = last();
    expect(p.UpdateExpression).toBe('SET senderRefusalEmailAt = :lease');
    expect(p.ConditionExpression).toBe('attribute_exists(sequenceId) AND (attribute_not_exists(senderRefusalEmailAt) OR senderRefusalEmailAt <= :now)');
    expect(Date.parse(lease!) - Date.parse(p.ExpressionAttributeValues[':now'])).toBe(3600 * 1000);
    expect(await dripSequenceDb.claimSenderRefusalEmail('s1')).toBeNull();
  });

  it('an email that went out pushes the next one 24 hours on and marks each step told only if it still names that sender', async () => {
    mockUpdate.mockImplementationOnce(conditional).mockImplementationOnce(ok).mockImplementationOnce(conditional);
    await expect(dripSequenceDb.markSenderRefusalsTold('s1', 'L', [{ key: 'k1', senderId: 'a' }, { key: 'k2', senderId: 'b' }])).resolves.toBeUndefined();
    const calls = mockUpdate.mock.calls.map((c: any[]) => c[0]);
    expect(calls[0].ConditionExpression).toBe('attribute_exists(sequenceId) AND senderRefusalEmailAt = :lease');
    expect(Date.parse(calls[0].ExpressionAttributeValues[':next']) - Date.now()).toBeGreaterThan(24 * 3600 * 1000 - 5000);
    expect(calls[1].UpdateExpression).toBe('SET senderRefusals.#k.toldAt = :at');
    expect(calls[1].ConditionExpression).toBe('attribute_exists(sequenceId) AND senderRefusals.#k.senderId = :sender');
    expect(calls[2].ExpressionAttributeNames).toEqual({ '#k': 'k2' });
  });

  it('clearing a step\'s note needs the sequence and the note; a failed condition changes nothing and does not throw', async () => {
    mockUpdate.mockImplementation(conditional);
    await expect(dripSequenceDb.clearSenderRefusal('gone', 'k1')).resolves.toBeUndefined();
    expect(last().UpdateExpression).toBe('REMOVE senderRefusals.#k');
    expect(last().ConditionExpression).toBe('attribute_exists(sequenceId) AND attribute_exists(senderRefusals.#k)');
  });
});
