/**
 * ENG-3401 (B1-M): the real dripSequenceDb writes for mailbox holds, against an in-memory table that evaluates the expressions and conditions as DynamoDB does:
 * - the problems noted on the sequence (mailboxHolds: episodes, telling, how an episode ended), its own email lease, and the confirm read of active leads;
 * - holdStartedAt on the enrollment (the "a day on hold" clock), heldAt, heldDetail and heldAccount (design v2.4, section 1.2; PR 2 tests 24, 27, 28, 37, 39).
 */
jest.mock('aws-sdk', () => {
  const { InMemoryDynamo } = jest.requireActual('./helpers/inMemoryDynamo');
  const fake = new InMemoryDynamo({
    'AW-SequenceEnrollments': { hash: 'enrollmentId', indexes: { 'sequenceId-status-index': { hash: 'sequenceId' } } },
    'Dev-AW-SequenceEnrollments': { hash: 'enrollmentId', indexes: { 'sequenceId-status-index': { hash: 'sequenceId' } } },
    'AW-DripSequences': { hash: 'sequenceId' },
    'Dev-AW-DripSequences': { hash: 'sequenceId' },
  });
  (global as any).__holdNotesFake = fake;
  const Base = fake.documentClient;
  // A query can be replaced by a test (to page), otherwise the in-memory one answers.
  class Client extends Base {
    query(p: any) { const o = (global as any).__queryOverride; return o ? o(p) : super.query(p); }
  }
  const sdk = { DynamoDB: { DocumentClient: Client }, config: { update: jest.fn() } };
  return { __esModule: true, default: sdk, ...sdk };
});

import { dripSequenceDb, MAILBOX_HOLD_RETELL_MS } from '../services/dripSequenceDb';

const fake = () => (global as any).__holdNotesFake;
const dev = process.env.NODE_ENV === 'development' ? 'Dev-' : '';
const ENR = `${dev}AW-SequenceEnrollments`;
const SEQ = `${dev}AW-DripSequences`;
const seqItem = () => fake().items(SEQ).find((r: any) => r.sequenceId === 's1');
const row = () => fake().items(ENR).find((r: any) => r.enrollmentId === 'e1');
const at = (iso: string) => jest.setSystemTime(new Date(iso));
const NEXT = '2026-12-25T00:00:00.000Z';
const KEY = 'disconnected|gmail|a@x.com';
const DAY = 24 * 3600_000;

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'], now: new Date('2026-12-20T00:00:00.000Z') });
  fake().tables.get(ENR).clear();
  fake().tables.get(SEQ).clear();
  (global as any).__queryOverride = undefined;
  fake().seed(SEQ, { sequenceId: 's1', userId: 'u1', name: 'Q1' });
});
afterEach(() => jest.useRealTimers());

describe('the problems noted on the sequence', () => {
  it('the first note makes the map and the entry; the same key again changes nothing', async () => {
    expect(await dripSequenceDb.noteMailboxHold('s1', KEY, { since: '2026-12-19T00:00:00.000Z', label: 'a@x.com' })).toBe('new');
    expect(seqItem().mailboxHolds).toEqual({ [KEY]: { since: '2026-12-19T00:00:00.000Z', label: 'a@x.com', held: true } });
    expect(await dripSequenceDb.noteMailboxHold('s1', 'busy|gmail|b@x.com', { since: '2026-12-19T01:00:00.000Z', label: 'b@x.com' })).toBe('new');
    expect(await dripSequenceDb.noteMailboxHold('s1', KEY, { since: '2026-12-19T05:00:00.000Z', label: 'other' })).toBe('known');
    expect(seqItem().mailboxHolds[KEY]).toEqual({ since: '2026-12-19T00:00:00.000Z', label: 'a@x.com', held: true });
    expect(Object.keys(seqItem().mailboxHolds)).toHaveLength(2);
  });

  it('a sequence that was deleted is never re-created by a note', async () => {
    fake().tables.get(SEQ).clear();
    expect(await dripSequenceDb.noteMailboxHold('s1', KEY, { since: '2026-12-19T00:00:00.000Z', label: 'a@x.com' })).toBe('known');
    expect(fake().items(SEQ)).toEqual([]);
  });

  it('an episode the owner was not told about ends by removing the key; the next note is a new one', async () => {
    await dripSequenceDb.noteMailboxHold('s1', KEY, { since: '2026-12-19T00:00:00.000Z', label: 'a@x.com' });
    await dripSequenceDb.clearMailboxHold('s1', KEY, 'good_read');
    expect(seqItem().mailboxHolds).toEqual({});
    expect(await dripSequenceDb.noteMailboxHold('s1', KEY, { since: '2026-12-20T00:00:00.000Z', label: 'a@x.com' })).toBe('new');
  });

  it('told in the last week: kept, not held, with how it ended and lastToldAt; a new episode resets since and drops toldAt, keeps lastToldAt and endedBy', async () => {
    await dripSequenceDb.noteMailboxHold('s1', KEY, { since: '2026-12-19T00:00:00.000Z', label: 'a@x.com' });
    await dripSequenceDb.markMailboxHoldsTold('s1', [KEY]);
    expect(seqItem().mailboxHolds[KEY]).toMatchObject({ toldAt: '2026-12-20T00:00:00.000Z', lastToldAt: '2026-12-20T00:00:00.000Z', held: true });
    at('2026-12-21T00:00:00.000Z');
    await dripSequenceDb.clearMailboxHold('s1', KEY, 'clean_read');
    expect(seqItem().mailboxHolds[KEY]).toMatchObject({ held: false, endedBy: 'clean_read', lastToldAt: '2026-12-20T00:00:00.000Z' });
    // ending it again (another good read later) does not overwrite how it ended
    await dripSequenceDb.clearMailboxHold('s1', KEY, 'good_read');
    expect(seqItem().mailboxHolds[KEY].endedBy).toBe('clean_read');
    at('2026-12-22T00:00:00.000Z');
    expect(await dripSequenceDb.noteMailboxHold('s1', KEY, { since: '2026-12-22T00:00:00.000Z', label: 'a@x.com' })).toBe('revived');
    expect(seqItem().mailboxHolds[KEY]).toEqual({ since: '2026-12-22T00:00:00.000Z', label: 'a@x.com', held: true, lastToldAt: '2026-12-20T00:00:00.000Z', endedBy: 'clean_read' });
  });

  it('told more than a week ago: an ended episode is removed outright (nothing left to remember)', async () => {
    await dripSequenceDb.noteMailboxHold('s1', KEY, { since: '2026-12-19T00:00:00.000Z', label: 'a@x.com' });
    await dripSequenceDb.markMailboxHoldsTold('s1', [KEY]);
    jest.setSystemTime(Date.now() + MAILBOX_HOLD_RETELL_MS + 1000);
    await dripSequenceDb.clearMailboxHold('s1', KEY, 'good_read');
    expect(seqItem().mailboxHolds).toEqual({});
  });

  it('ending a key that is not there, or on a sequence that is gone, is a no-op', async () => {
    await expect(dripSequenceDb.clearMailboxHold('s1', 'busy|gmail|x', 'good_read')).resolves.toBeUndefined();
    fake().tables.get(SEQ).clear();
    await expect(dripSequenceDb.clearMailboxHold('s1', KEY, 'good_read')).resolves.toBeUndefined();
    expect(fake().items(SEQ)).toEqual([]);
  });

  it('marking told touches only keys still there', async () => {
    await dripSequenceDb.noteMailboxHold('s1', KEY, { since: '2026-12-19T00:00:00.000Z', label: 'a@x.com' });
    await dripSequenceDb.markMailboxHoldsTold('s1', [KEY, 'busy|gmail|gone']);
    expect(Object.keys(seqItem().mailboxHolds)).toEqual([KEY]);
  });
});

describe('the owner claim per problem (a claim# row, not on the sequence)', () => {
  const claimRow = (owner = 'u1', key = KEY) => fake().items(ENR).find((r: any) => r.enrollmentId === `claim#mailbox-hold#${owner}#${key}`);
  const WEEK = MAILBOX_HOLD_RETELL_MS;

  it('one claim at a time (two servers, or two sequences of the owner); one that never finished is retried after an hour (tests 15, 16)', async () => {
    const lease = await dripSequenceDb.claimOwnerMailboxHoldEmail('u1', KEY, WEEK);
    expect(lease).toBe(new Date(Date.now() + 3600_000).toISOString());
    expect(await dripSequenceDb.claimOwnerMailboxHoldEmail('u1', KEY, WEEK)).toBeNull();
    jest.setSystemTime(Date.now() + 59 * 60_000);
    expect(await dripSequenceDb.claimOwnerMailboxHoldEmail('u1', KEY, WEEK)).toBeNull();
    jest.setSystemTime(Date.now() + 2 * 60_000);
    expect(await dripSequenceDb.claimOwnerMailboxHoldEmail('u1', KEY, WEEK)).toBeTruthy(); // the first email failed: retried after the hour
  });

  it('told: not again for a week (or the given window); the lease is given up; only the lease holder marks it', async () => {
    const lease = (await dripSequenceDb.claimOwnerMailboxHoldEmail('u1', KEY, WEEK))!;
    await dripSequenceDb.markOwnerMailboxHoldTold('u1', KEY, 'not-my-lease');
    expect(claimRow()).not.toHaveProperty('toldAt');
    await dripSequenceDb.markOwnerMailboxHoldTold('u1', KEY, lease);
    expect(claimRow()).toEqual({ enrollmentId: `claim#mailbox-hold#u1#${KEY}`, toldAt: new Date(Date.now()).toISOString() });
    jest.setSystemTime(Date.now() + 2 * DAY);
    expect(await dripSequenceDb.claimOwnerMailboxHoldEmail('u1', KEY, WEEK)).toBeNull();
    expect(await dripSequenceDb.claimOwnerMailboxHoldEmail('u1', KEY, DAY)).toBeTruthy(); // a new disconnection after a reconnect: a day
    jest.setSystemTime(Date.now() + WEEK); // that lease is long out, and the last told is over a week old
    expect(await dripSequenceDb.claimOwnerMailboxHoldEmail('u1', KEY, WEEK)).toBeTruthy();
  });

  it('per owner and per problem: another mailbox, another owner, are claimed apart', async () => {
    expect(await dripSequenceDb.claimOwnerMailboxHoldEmail('u1', KEY, WEEK)).toBeTruthy();
    expect(await dripSequenceDb.claimOwnerMailboxHoldEmail('u1', 'disconnected|gmail|b@y.com', WEEK)).toBeTruthy();
    expect(await dripSequenceDb.claimOwnerMailboxHoldEmail('u2', KEY, WEEK)).toBeTruthy();
  });

  it('a claim row is in no index and never read as an enrollment', async () => {
    await dripSequenceDb.claimOwnerMailboxHoldEmail('u1', KEY, WEEK);
    expect(claimRow()).not.toHaveProperty('sequenceId');
    expect(claimRow()).not.toHaveProperty('status');
    expect((await dripSequenceDb.listActiveEnrollmentsForHoldCheck('s1')).items).toEqual([]);
  });

  // Review round 2 (R2-M1): the end of a disconnection episode is written on the owner's claim, so a new disconnection is news after a day on any sequence.
  it('a held disconnection ended by a clean read or a reconnect, with the owner given: endedAt on the owner\'s claim', async () => {
    for (const endedBy of ['clean_read', 'reconnect'] as const) {
      fake().tables.get(ENR).clear();
      await dripSequenceDb.noteMailboxHold('s1', KEY, { since: '2026-12-19T00:00:00.000Z', label: 'a@x.com' });
      await dripSequenceDb.clearMailboxHold('s1', KEY, endedBy, 'u1');
      expect(claimRow()).toEqual({ enrollmentId: `claim#mailbox-hold#u1#${KEY}`, endedAt: new Date(Date.now()).toISOString() });
    }
  });

  it.each([
    ['a good read (a passing 401 reads fine again: not proof of an end)', KEY, 'good_read', 'u1', true],
    ['a busy problem (only a disconnection is news again)', 'busy|gmail|a@x.com', 'clean_read', 'u1', true],
    ['no owner given', KEY, 'clean_read', undefined, true],
    ['an episode already over (no new end)', KEY, 'clean_read', 'u1', false],
  ] as const)('no endedAt for %s', async (_what, key, endedBy, owner, held) => {
    await dripSequenceDb.noteMailboxHold('s1', key, { since: '2026-12-19T00:00:00.000Z', label: 'a@x.com' });
    await dripSequenceDb.markMailboxHoldsTold('s1', [key]);
    if (!held) await dripSequenceDb.clearMailboxHold('s1', key, 'good_read');
    jest.setSystemTime(Date.now() + DAY);
    await dripSequenceDb.clearMailboxHold('s1', key, endedBy, owner);
    expect(claimRow('u1', key)).toBeUndefined();
  });

  it('a claim told before the end is free again a day after the email (whatever window is asked); one told after the end waits its window', async () => {
    const lease = (await dripSequenceDb.claimOwnerMailboxHoldEmail('u1', KEY, WEEK))!;
    await dripSequenceDb.markOwnerMailboxHoldTold('u1', KEY, lease); // told at T0
    jest.setSystemTime(Date.now() + 3600_000);
    await dripSequenceDb.noteMailboxHold('s1', KEY, { since: '2026-12-19T00:00:00.000Z', label: 'a@x.com' });
    await dripSequenceDb.clearMailboxHold('s1', KEY, 'clean_read', 'u1'); // ended at T0 + 1 h
    jest.setSystemTime(Date.now() + 22 * 3600_000); // T0 + 23 h
    expect(await dripSequenceDb.claimOwnerMailboxHoldEmail('u1', KEY, WEEK)).toBeNull();
    jest.setSystemTime(Date.now() + 3600_000); // T0 + 24 h
    const again = (await dripSequenceDb.claimOwnerMailboxHoldEmail('u1', KEY, WEEK))!;
    expect(again).toBeTruthy();
    await dripSequenceDb.markOwnerMailboxHoldTold('u1', KEY, again); // told again: now told after the end
    jest.setSystemTime(Date.now() + 2 * DAY);
    expect(await dripSequenceDb.claimOwnerMailboxHoldEmail('u1', KEY, WEEK)).toBeNull();
    expect(claimRow()).toMatchObject({ endedAt: expect.any(String), toldAt: expect.any(String) });
  });

  it('hostile key text stays inside the claim row\'s id (no other owner\'s row is touched)', async () => {
    const odd = 'disconnected|gmail|a#u2#x';
    await dripSequenceDb.noteMailboxHold('s1', odd, { since: '2026-12-19T00:00:00.000Z', label: 'x' });
    await dripSequenceDb.clearMailboxHold('s1', odd, 'clean_read', 'u1');
    expect(fake().items(ENR).map((r: any) => r.enrollmentId)).toEqual([`claim#mailbox-hold#u1#${odd}`]);
  });

  it('a sender-refusal email sent today does not stop the mailbox email (test 17)', async () => {
    expect(await dripSequenceDb.claimSenderRefusalEmail('s1')).toBeTruthy();
    expect(await dripSequenceDb.claimOwnerMailboxHoldEmail('u1', KEY, WEEK)).toBeTruthy();
  });
});

describe('the confirm read of active leads', () => {
  it('pages to the end and skips claim records; more than 10 pages is a truncated read (test 35)', async () => {
    const pages = (n: number) => {
      let i = 0;
      (global as any).__queryOverride = (p: any) => ({
        promise: async () => {
          expect(p).toMatchObject({ IndexName: 'sequenceId-status-index', ExpressionAttributeValues: { ':sid': 's1', ':active': 'active' } });
          i++;
          return { Items: [{ enrollmentId: `e${i}` }, { enrollmentId: `claim#x${i}` }], ...(i < n ? { LastEvaluatedKey: { enrollmentId: `e${i}` } } : {}) };
        },
      });
    };
    pages(3);
    let out = await dripSequenceDb.listActiveEnrollmentsForHoldCheck('s1');
    expect(out.complete).toBe(true);
    expect(out.items.map((r) => r.enrollmentId)).toEqual(['e1', 'e2', 'e3']);
    pages(11);
    out = await dripSequenceDb.listActiveEnrollmentsForHoldCheck('s1');
    expect(out.complete).toBe(false);
    expect(out.items).toHaveLength(10);
  });

  it('no page is read after the deadline: a read cut short is incomplete (review round 2, R2-4)', async () => {
    let i = 0;
    (global as any).__queryOverride = () => ({
      promise: async () => { i++; jest.setSystemTime(Date.now() + 1000); return { Items: [{ enrollmentId: `e${i}` }], LastEvaluatedKey: { enrollmentId: `e${i}` } }; },
    });
    const out = await dripSequenceDb.listActiveEnrollmentsForHoldCheck('s1', 10, Date.now() + 2500);
    expect(i).toBe(3);
    expect(out).toEqual({ items: [{ enrollmentId: 'e1' }, { enrollmentId: 'e2' }, { enrollmentId: 'e3' }], complete: false });
    i = 0;
    const late = await dripSequenceDb.listActiveEnrollmentsForHoldCheck('s1', 10, Date.now() - 1);
    expect(i).toBe(1); // the first page is always read
    expect(late.complete).toBe(false);
  });
});

describe('the enrollment: heldAt, holdStartedAt, heldDetail, heldAccount', () => {
  const A = { provider: 'gmail' as const, accountId: 'a@x.com', label: 'a@x.com' };
  const B = { provider: 'gmail' as const, accountId: 'b@x.com', label: 'b@x.com' };
  const hold = (reason: any, extra: any = {}) => dripSequenceDb.snoozeEnrollment('e1', NEXT, undefined, reason, 'mailbox', undefined, extra);
  beforeEach(() => fake().seed(ENR, { enrollmentId: 'e1', sequenceId: 's1', status: 'active', currentStep: 1 }));

  it('reason A then B resets heldAt; the same reason keeps it; holdStartedAt goes on across both (tests 27, 32)', async () => {
    at('2026-12-20T00:00:00.000Z');
    await hold('mailbox_busy', { account: A });
    at('2026-12-20T06:00:00.000Z');
    await hold('mailbox_unknown_error', { account: A });
    expect(row()).toMatchObject({ heldReason: 'mailbox_unknown_error', heldAt: '2026-12-20T06:00:00.000Z', holdStartedAt: '2026-12-20T00:00:00.000Z' });
    at('2026-12-20T12:00:00.000Z');
    await hold('mailbox_unknown_error', { account: A });
    expect(row()).toMatchObject({ heldAt: '2026-12-20T06:00:00.000Z', holdStartedAt: '2026-12-20T00:00:00.000Z' });
    at('2026-12-21T00:00:00.000Z');
    await hold('reply_record_unavailable', { keepProfileStreak: true });
    expect(row()).toMatchObject({ heldReason: 'reply_record_unavailable', heldAt: '2026-12-21T00:00:00.000Z', holdStartedAt: '2026-12-20T00:00:00.000Z' });
  });

  it('mailbox A fixed and B fails within one hold: the account is B; a sender hold after it carries no detail or account (test 28)', async () => {
    await hold('mailbox_disconnected', { detail: 'revoked', account: A });
    await hold('mailbox_disconnected', { detail: 'scope', account: B });
    expect(row()).toMatchObject({ heldDetail: 'scope', heldAccount: B });
    await hold('mailbox_busy', { account: B });
    expect(row()).not.toHaveProperty('heldDetail');
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, undefined, 'sender_not_allowed', 'mailbox');
    expect(row()).toMatchObject({ heldReason: 'sender_not_allowed' });
    expect(row()).not.toHaveProperty('heldAccount');
    expect(row()).not.toHaveProperty('heldDetail');
  });

  it('a lead held for its sender for 3 days, then one busy read: holdStartedAt starts now (test 37)', async () => {
    at('2026-12-17T00:00:00.000Z');
    await hold('mailbox_busy', { account: A });
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, undefined, 'sender_not_allowed', 'mailbox'); // the mailbox was read: the run of read failures is over
    expect(row()).not.toHaveProperty('holdStartedAt');
    at('2026-12-20T00:00:00.000Z');
    await hold('mailbox_busy', { account: A });
    expect(row()).toMatchObject({ heldAt: '2026-12-20T00:00:00.000Z', holdStartedAt: '2026-12-20T00:00:00.000Z' });
  });

  it('a generic error releases the claim and ends the run: a later hold starts a fresh clock (test 39)', async () => {
    at('2026-12-17T00:00:00.000Z');
    await hold('mailbox_busy', { account: A });
    await dripSequenceDb.releaseEnrollmentClaim('e1');
    expect(row()).not.toHaveProperty('holdStartedAt');
    expect(row()).not.toHaveProperty('heldReason');
    at('2026-12-20T00:00:00.000Z');
    await hold('message_unreadable', { detail: 'thread_missing', account: A });
    expect(row()).toMatchObject({ holdStartedAt: '2026-12-20T00:00:00.000Z' });
  });

  it('an error before the reply checks releases the claim alone: the hold and its clock stay (review minor)', async () => {
    at('2026-12-17T00:00:00.000Z');
    await hold('mailbox_busy', { account: A });
    fake().seed(ENR, { ...row(), claimedAt: '2026-12-17T01:00:00.000Z' });
    await dripSequenceDb.releaseEnrollmentClaim('e1', undefined, false);
    expect(row()).toMatchObject({ heldReason: 'mailbox_busy', heldAt: '2026-12-17T00:00:00.000Z', holdStartedAt: '2026-12-17T00:00:00.000Z', heldAccount: A });
    expect(row()).not.toHaveProperty('claimedAt');
  });

  it('a step that goes out, or an exit, removes every hold field', async () => {
    await hold('mailbox_disconnected', { detail: 'regex', account: A });
    await dripSequenceDb.advanceEnrollment('e1', 2, NEXT, 'email', true);
    for (const f of ['heldReason', 'heldAt', 'heldDetail', 'heldAccount', 'holdStartedAt']) expect(row()).not.toHaveProperty(f);
    await hold('mailbox_busy', { account: A });
    await dripSequenceDb.exitEnrollment('e1', 'manual');
    for (const f of ['heldReason', 'heldAt', 'heldDetail', 'heldAccount', 'holdStartedAt']) expect(row()).not.toHaveProperty(f);
  });

  it('rollback (test 24), the data property: a row B1-M held carries no streak fields, so the decision of the code before B1-M (re-stated from c45df8f45) and its streak write start a new 72-hour streak, with no exit in that pass', async () => {
    at('2026-12-20T00:00:00.000Z');
    await hold('message_unreadable', { detail: 'thread_missing', account: A });
    jest.setSystemTime(Date.now() + 5 * DAY); // held for days: B1-M never ends it
    const before = { ...row() };
    expect(before).not.toHaveProperty('mailDeferredSince'); // a hold leaves no streak fields
    // The deferred branch of c45df8f45 (dripSequenceWorker.ts:312-340), message-level path, verbatim in its decisions:
    const NATIVE_MAIL_CHECK_STREAK_GAP_MS = 6 * 60 * 60 * 1000;
    const NATIVE_MAIL_CHECK_GIVE_UP_MS = 72 * 60 * 60 * 1000;
    const last = Date.parse(before.mailDeferredAt ?? '');
    const continuous = Number.isFinite(last) && Date.now() - last < NATIVE_MAIL_CHECK_STREAK_GAP_MS;
    const since = continuous ? Date.parse(before.mailDeferredSince ?? '') : NaN;
    const exits = Number.isFinite(since) && Date.now() - since > NATIVE_MAIL_CHECK_GIVE_UP_MS;
    expect(exits).toBe(false);
    const streak = continuous ? 'continue' : 'restart';
    expect(streak).toBe('restart');
    // ...and the old snoozeEnrollment's streak write (c45df8f45 dripSequenceDb.ts:1069-1077), verbatim:
    const { DynamoDB } = jest.requireMock('aws-sdk');
    const client = new DynamoDB.DocumentClient();
    const now = new Date().toISOString();
    await client.update({
      TableName: ENR, Key: { enrollmentId: 'e1' },
      UpdateExpression: 'SET nextSendAt = :next, mailDeferredAt = :now, mailDeferredSince = :now REMOVE claimedAt, heldReason, heldAt',
      ExpressionAttributeValues: { ':next': NEXT, ':now': now },
    }).promise();
    expect(row()).toMatchObject({ status: 'active', mailDeferredSince: now, mailDeferredAt: now });
    expect(row()).not.toHaveProperty('heldReason');
    // Its 72 hours start now: "After a revert there are 72 h before old-style silent exits resume."
  });
});
