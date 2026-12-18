/**
 * ENG-3261: a guarded enrollment write sends the pass guard and the write's own condition ANDed, each in parentheses whenever both are there. DynamoDB reads
 * AND, OR and NOT in any case and binds AND tighter: an `or` (any case) left bare in the write's own condition would make the guard one side of it, and a
 * pass that no longer holds the row could write. Run on the in-memory table (helpers/fakeEnrollmentTable), which reads the expressions as DynamoDB does.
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

import { dripSequenceDb, guardedConditionExpression } from '../services/dripSequenceDb';
import { FakeEnrollmentTable } from './helpers/fakeEnrollmentTable';

const GUARD = '#gPassStatus = :gPassActive AND currentStep = :gPassStep AND claimedAt = :gPassClaim';
const guardValues = { ':gPassActive': 'active', ':gPassStep': 0, ':gPassClaim': 'T0' };
let table: FakeEnrollmentTable;

beforeEach(() => {
  table = new FakeEnrollmentTable();
  mockUpdate.mockReset();
  mockGet.mockReset();
  mockUpdate.mockImplementation((p: any) => table.update(p));
  mockGet.mockImplementation((p: any) => table.get(p));
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

/** A write under the pass guard (claim T0) with a condition of its own, as guardedUpdate sends it. */
const guardedWrite = (extra: string, values: Record<string, unknown>) => table.update({
  Key: { enrollmentId: 'e1' },
  UpdateExpression: 'SET nextSendAt = :next',
  ConditionExpression: guardedConditionExpression(GUARD, extra),
  ExpressionAttributeNames: { '#gPassStatus': 'status' },
  ExpressionAttributeValues: { ':next': 'LATER', ...guardValues, ...values },
}).promise();

describe('the guard and the write\'s own condition, each in parentheses', () => {
  // Another server took the stale claim (T1): this pass (T0) must write nothing, whatever the write's own condition says.
  const takenOver = () => { table.rows.e1 = { enrollmentId: 'e1', status: 'active', currentStep: 0, claimedAt: 'T1', heldReason: 'b', nextSendAt: 'NOW' }; };

  it.each([
    ['a lowercase or', 'heldReason = :a or heldReason = :b'],
    ['an uppercase OR', 'heldReason = :a OR heldReason = :b'],
    ['a mixed-case Or', 'heldReason = :a Or heldReason = :b'],
  ])('%s in the write\'s own condition cannot escape the guard: refused, nothing written', async (_label, extra) => {
    takenOver();
    await expect(guardedWrite(extra, { ':a': 'a', ':b': 'b' })).rejects.toMatchObject({ code: 'ConditionalCheckFailedException' });
    expect(table.rows.e1.nextSendAt).toBe('NOW');
  });

  it('a not in the write\'s own condition binds inside its parentheses only', async () => {
    takenOver();
    await expect(guardedWrite('not heldReason = :a or heldReason = :b', { ':a': 'a', ':b': 'b' })).rejects.toMatchObject({ code: 'ConditionalCheckFailedException' });
    expect(table.rows.e1.nextSendAt).toBe('NOW');
  });

  it('the pass still holds the row and its condition holds: written (the parentheses are read, not refused)', async () => {
    table.rows.e1 = { enrollmentId: 'e1', status: 'active', currentStep: 0, claimedAt: 'T0', heldReason: 'b', nextSendAt: 'NOW' };
    await guardedWrite('heldReason = :a or heldReason = :b', { ':a': 'a', ':b': 'b' });
    expect(table.rows.e1.nextSendAt).toBe('LATER');
  });

  it('the pass holds the row and its own condition does not hold: refused', async () => {
    table.rows.e1 = { enrollmentId: 'e1', status: 'active', currentStep: 0, claimedAt: 'T0', heldReason: 'c', nextSendAt: 'NOW' };
    await expect(guardedWrite('heldReason = :a or heldReason = :b', { ':a': 'a', ':b': 'b' })).rejects.toMatchObject({ code: 'ConditionalCheckFailedException' });
    expect(table.rows.e1.nextSendAt).toBe('NOW');
  });

  it('both, always in parentheses, whatever they hold', () => {
    expect(guardedConditionExpression(GUARD, 'heldReason = :why')).toBe(`(${GUARD}) AND (heldReason = :why)`);
    expect(guardedConditionExpression(GUARD, 'a = :a or b = :b')).toBe(`(${GUARD}) AND (a = :a or b = :b)`);
  });

  it('one alone is the whole condition, sent as it is; none is no condition', () => {
    expect(guardedConditionExpression(GUARD, undefined)).toBe(GUARD);
    expect(guardedConditionExpression('', 'currentStep = :gSentStep')).toBe('currentStep = :gSentStep');
    expect(guardedConditionExpression('', undefined)).toBe('');
  });
});

describe('a real guarded write with a condition of its own (a hold for the same reason)', () => {
  const NEXT = '2026-12-20T10:50:00.000Z';
  it('sends the guard and the reason each in parentheses, and is written while the pass holds the row', async () => {
    table.rows.e1 = { enrollmentId: 'e1', status: 'active', currentStep: 0, claimedAt: 'T0', heldReason: 'mailbox_unreadable', heldAt: 'OLD', nextSendAt: 'NOW' };
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, undefined, 'mailbox_unreadable', 'mailbox', { step: 0, claimedAt: 'T0' });
    expect(mockUpdate.mock.calls[0][0].ConditionExpression).toBe(`(${GUARD}) AND (heldReason = :why)`);
    expect(table.rows.e1).toMatchObject({ nextSendAt: NEXT, heldReason: 'mailbox_unreadable', heldAt: 'OLD' });
  });

  it('is refused, and nothing else is written, once another server holds the claim', async () => {
    table.rows.e1 = { enrollmentId: 'e1', status: 'active', currentStep: 0, claimedAt: 'T1', heldReason: 'mailbox_unreadable', heldAt: 'OLD', nextSendAt: 'NOW' };
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, undefined, 'mailbox_unreadable', 'mailbox', { step: 0, claimedAt: 'T0' });
    expect(table.rows.e1).toMatchObject({ nextSendAt: 'NOW', claimedAt: 'T1', heldAt: 'OLD' });
    expect(table.updates).toHaveLength(1);
  });
});
