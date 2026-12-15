import { createDynamoTimeoutResumeStore, InMemoryTimeoutResumeStore } from '../timeoutResumeGuard';
import type { TimeoutResumeIntent } from '../timeoutResume';

const initial = (overrides: Partial<TimeoutResumeIntent> = {}): TimeoutResumeIntent => ({
  chainId: 'first', round: 1, status: 'active', phase: 'running',
  rootAt: 1, startedAt: 1, updatedAt: 2, v: 0, owner: 'worker', fence: 1, ...overrides,
});

it.each(['active', 'stopped'] as const)('q4516 records first-turn settlement while %s, retaining active recovery phase', async status => {
  const store = new InMemoryTimeoutResumeStore({ s: initial({ status }) });
  expect(await store.settleRound1('s', 'first')).toBe(true);
  expect(store.peek('s')).toMatchObject({ round1Finished: true, status, updatedAt: 2, owner: 'worker', fence: 1 });
  expect(store.peek('s')!.phase).toBe(status === 'active' ? 'running' : undefined);
});

it.each([{ chainId: 'replacement' }, { round: 2 }])('q4516 late settlement cannot touch a different chain or round: %j', async overrides => {
  const intent = initial(overrides);
  const store = new InMemoryTimeoutResumeStore({ s: intent });
  expect(await store.settleRound1('s', 'first')).toBe(false);
  expect(store.peek('s')).toEqual({ writes: {}, ...intent });
});

it('q4516 settlement requires neither a phase nor an unchanged owner/fence', async () => {
  const store = new InMemoryTimeoutResumeStore({ s: initial({ phase: undefined, owner: 'replacement-owner', fence: 2 }) });
  expect(await store.settleRound1('s', 'first')).toBe(true);
  expect(store.peek('s')).toMatchObject({ round1Finished: true, owner: 'replacement-owner', fence: 2 });
});

it.each([false, true])('q4516 Dynamo persists the marker with only chain/round conditions; condition lost=%s', async lost => {
  const updates: Record<string, unknown>[] = [];
  const store = createDynamoTimeoutResumeStore({
    tableName: 'sessions', get: async () => ({}),
    update: async params => {
      updates.push(params);
      // Active-chain cleanup is expected to miss its stopped-only condition.
      if (lost || updates.length > 1) throw Object.assign(new Error('conditional'), { code: 'ConditionalCheckFailedException' });
    },
  });
  expect(await store.settleRound1('s', 'first')).toBe(!lost);
  expect(updates[0]).toEqual({
    TableName: 'sessions', Key: { sessionId: 's' },
    UpdateExpression: 'SET #tr.#finished = :true',
    ConditionExpression: '#tr.#c = :c AND #tr.#r = :one',
    ExpressionAttributeNames: { '#tr': 'timeoutResume', '#c': 'chainId', '#r': 'round', '#finished': 'round1Finished' },
    ExpressionAttributeValues: { ':c': 'first', ':one': 1, ':true': true },
  });
  expect(updates).toHaveLength(lost ? 1 : 2);
  if (!lost) expect(updates[1]).toMatchObject({
    UpdateExpression: 'REMOVE #tr.#ph',
    ConditionExpression: '#tr.#c = :c AND #tr.#r = :one AND #tr.#ph = :running AND #tr.#st = :stopped',
  });
});
