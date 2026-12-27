/**
 * ENG-3401 (B2, design v2.4 PR 3): wake on reconnect (wakeHeldFor), with the real dripSequenceDb writes against an in-memory table.
 * Edge cases: 13 (no holds: no enrollment query), 14 (the same address reconnected by another user: only that user's rows), 15 (a new account id: not woken
 * by key), 16 (the instance dies half way: the rest wait for the 6 h retry), reconnect while held (woken, the episode ended as `reconnect` with the owner's
 * claim row stamped, so B1-M's 1-day re-tell works across sequences).
 */
jest.mock('aws-sdk', () => {
  const { InMemoryDynamo } = jest.requireActual('./helpers/inMemoryDynamo');
  const idx = { 'sequenceId-status-index': { hash: 'sequenceId' }, 'userId-nextSendAt-index': { hash: 'userId', range: 'nextSendAt' } };
  const fake = new InMemoryDynamo({
    'AW-SequenceEnrollments': { hash: 'enrollmentId', indexes: idx },
    'Dev-AW-SequenceEnrollments': { hash: 'enrollmentId', indexes: idx },
    'AW-DripSequences': { hash: 'sequenceId', indexes: { 'userId-createdAt-index': { hash: 'userId' } } },
    'Dev-AW-DripSequences': { hash: 'sequenceId', indexes: { 'userId-createdAt-index': { hash: 'userId' } } },
  });
  (global as any).__wakeFake = fake;
  const Base = fake.documentClient;
  class Client extends Base {
    query(p: any) { (global as any).__queries?.push(p); return super.query(p); }
    update(p: any) { const o = (global as any).__updateOverride; return o ? o(p, () => super.update(p)) : super.update(p); }
  }
  const sdk = { DynamoDB: { DocumentClient: Client }, config: { update: jest.fn() } };
  return { __esModule: true, default: sdk, ...sdk };
});

import { wakeHeldFor, wakeHeldForDetached } from '../services/mailboxReconnectWake';

const fake = () => (global as any).__wakeFake;
const dev = process.env.NODE_ENV === 'development' ? 'Dev-' : '';
const ENR = `${dev}AW-SequenceEnrollments`;
const SEQ = `${dev}AW-DripSequences`;
const T0 = '2026-12-20T00:00:00.000Z';
const LATER = '2026-12-20T06:00:00.000Z';
const A = 'a@x.com';
const KEY = `disconnected|gmail|${A}`;
const row = (id: string) => fake().items(ENR).find((r: any) => r.enrollmentId === id);
const seq = (id: string) => fake().items(SEQ).find((r: any) => r.sequenceId === id);
const enrollmentQueries = () => ((global as any).__queries as any[]).filter((q) => q.TableName === ENR);

function held(id: string, over: Record<string, any> = {}) {
  fake().seed(ENR, {
    enrollmentId: id, sequenceId: 's1', userId: 'u1', status: 'active', currentStep: 1, nextSendAt: LATER,
    heldReason: 'mailbox_disconnected', heldDetail: 'revoked', heldAccount: { provider: 'gmail', accountId: A, label: A }, ...over,
  });
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'], now: new Date(T0) });
  fake().tables.get(ENR).clear();
  fake().tables.get(SEQ).clear();
  (global as any).__queries = [];
  (global as any).__updateOverride = undefined;
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

it('no sequence of the user notes this disconnection: no enrollment is read, nothing written (test 13)', async () => {
  fake().seed(SEQ, { sequenceId: 's1', userId: 'u1', createdAt: '1', mailboxHolds: { [`busy|gmail|${A}`]: { held: true } } });
  fake().seed(SEQ, { sequenceId: 's2', userId: 'u1', createdAt: '2' });
  held('e1'); // even a row that is held (its note was never written) is left for the 6-hour retry
  expect(await wakeHeldFor('u1', 'gmail', A)).toEqual({ sequences: 0, woken: 0 });
  expect(enrollmentQueries()).toEqual([]);
  expect(row('e1').nextSendAt).toBe(LATER);
});

it('reconnect while held: every lead of the user held for that mailbox is due now; the episode ends as a reconnect, on the claim row too', async () => {
  fake().seed(SEQ, { sequenceId: 's1', userId: 'u1', createdAt: '1', mailboxHolds: { [KEY]: { since: T0, label: A, held: true, toldAt: T0, lastToldAt: T0 } } });
  fake().seed(SEQ, { sequenceId: 's2', userId: 'u1', createdAt: '2', mailboxHolds: { [KEY]: { since: T0, label: A, held: true } } });
  held('e1'); held('e2', { sequenceId: 's2' });
  held('busy', { heldReason: 'mailbox_busy' }); held('other-box', { heldAccount: { provider: 'gmail', accountId: 'b@x.com', label: 'b@x.com' } });
  held('ended', { status: 'exited', exitReason: 'manual' });
  expect(await wakeHeldFor('u1', 'gmail', A)).toEqual({ sequences: 2, woken: 2 });
  expect([row('e1').nextSendAt, row('e2').nextSendAt]).toEqual([T0, T0]);
  expect([row('busy').nextSendAt, row('other-box').nextSendAt, row('ended').nextSendAt]).toEqual([LATER, LATER, LATER]);
  expect(row('e1')).toMatchObject({ heldReason: 'mailbox_disconnected' }); // the hold ends on the lead's own next look, when the read works
  expect(seq('s1').mailboxHolds[KEY]).toMatchObject({ held: false, endedBy: 'reconnect' }); // told this week: kept, not held
  expect(seq('s2').mailboxHolds[KEY]).toBeUndefined(); // never told: removed
  expect(row(`claim#mailbox-hold#u1#${KEY}`)).toMatchObject({ endedAt: T0 });
});

it('the same address connected by another AgentWeb user: only that user’s rows are woken (test 14)', async () => {
  fake().seed(SEQ, { sequenceId: 's1', userId: 'u1', createdAt: '1', mailboxHolds: { [KEY]: { since: T0, label: A, held: true } } });
  fake().seed(SEQ, { sequenceId: 's9', userId: 'u2', createdAt: '1', mailboxHolds: { [KEY]: { since: T0, label: A, held: true } } });
  held('mine'); held('theirs', { userId: 'u2', sequenceId: 's9' });
  expect(await wakeHeldFor('u2', 'gmail', A)).toEqual({ sequences: 1, woken: 1 });
  expect(row('theirs').nextSendAt).toBe(T0);
  expect(row('mine').nextSendAt).toBe(LATER);
  expect(seq('s1').mailboxHolds[KEY]).toMatchObject({ held: true });
});

it('the mailbox came back under a new account id: nothing is woken by key; its leads wait for the 6-hour retry (test 15)', async () => {
  fake().seed(SEQ, { sequenceId: 's1', userId: 'u1', createdAt: '1', mailboxHolds: { [KEY]: { since: T0, label: A, held: true } } });
  held('e1');
  expect(await wakeHeldFor('u1', 'gmail', 'renamed@x.com')).toEqual({ sequences: 0, woken: 0 });
  expect(row('e1').nextSendAt).toBe(LATER);
  expect(await wakeHeldFor('u1', 'outlook', A)).toEqual({ sequences: 0, woken: 0 }); // the same address on the other provider is another account
});

it('a lead whose hold changed in between is not pulled forward', async () => {
  fake().seed(SEQ, { sequenceId: 's1', userId: 'u1', createdAt: '1', mailboxHolds: { [KEY]: { since: T0, label: A, held: true } } });
  held('e1');
  (global as any).__updateOverride = (p: any, real: () => any) => {
    if (p.Key?.enrollmentId === 'e1') fake().seed(ENR, { ...row('e1'), heldReason: 'mailbox_busy' }); // the worker held it busy a moment ago
    return real();
  };
  expect(await wakeHeldFor('u1', 'gmail', A)).toEqual({ sequences: 1, woken: 0 });
  expect(row('e1').nextSendAt).toBe(LATER);
});

it('the instance dies (or the store fails) half way: the detached call never throws, logs, and the rest keep their 6-hour retry (test 16)', async () => {
  fake().seed(SEQ, { sequenceId: 's1', userId: 'u1', createdAt: '1', mailboxHolds: { [KEY]: { since: T0, label: A, held: true } } });
  held('e1'); held('e2');
  let wakes = 0;
  (global as any).__updateOverride = (p: any, real: () => any) => {
    if (p.Key?.enrollmentId?.startsWith('e') && ++wakes === 2) return { promise: () => Promise.reject(Object.assign(new Error('down'), { name: 'ServiceUnavailable' })) };
    return real();
  };
  await expect(wakeHeldFor('u1', 'gmail', A)).rejects.toThrow('down');
  expect([row('e1').nextSendAt, row('e2').nextSendAt].sort()).toEqual([T0, LATER]);
  fake().seed(SEQ, { sequenceId: 's1', userId: 'u1', createdAt: '1', mailboxHolds: { [KEY]: { since: T0, label: A, held: true } } }); // (the first run ended the note)
  (global as any).__updateOverride = () => ({ promise: () => Promise.reject(Object.assign(new Error('down'), { name: 'ServiceUnavailable' })) });
  expect(() => wakeHeldForDetached('u1', 'gmail', A)).not.toThrow();
  for (let i = 0; i < 50 && !(console.error as jest.Mock).mock.calls.length; i++) await new Promise((r) => setImmediate(r));
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('the 6-hour retry covers it'), expect.anything());
});

it('hostile input: an empty user or account id does nothing; an account id with separators matches only its own key', async () => {
  expect(await wakeHeldFor('', 'gmail', A)).toEqual({ sequences: 0, woken: 0 });
  expect(await wakeHeldFor('u1', 'gmail', '')).toEqual({ sequences: 0, woken: 0 });
  expect((global as any).__queries).toEqual([]);
  fake().seed(SEQ, { sequenceId: 's1', userId: 'u1', createdAt: '1', mailboxHolds: { [KEY]: { since: T0, label: A, held: true } } });
  held('e1');
  expect(await wakeHeldFor('u1', 'gmail', `${A}|x`)).toEqual({ sequences: 0, woken: 0 });
  expect(await wakeHeldFor('u1', 'gmail', '__proto__')).toEqual({ sequences: 0, woken: 0 });
  expect(row('e1').nextSendAt).toBe(LATER);
});
