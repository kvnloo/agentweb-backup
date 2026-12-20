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
    const lease = (await dripSequenceDb.claimMailboxHoldEmail('s1'))!;
    await dripSequenceDb.markMailboxHoldsTold('s1', lease, [KEY]);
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
    const lease = (await dripSequenceDb.claimMailboxHoldEmail('s1'))!;
    await dripSequenceDb.markMailboxHoldsTold('s1', lease, [KEY]);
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
    const lease = (await dripSequenceDb.claimMailboxHoldEmail('s1'))!;
    await dripSequenceDb.markMailboxHoldsTold('s1', lease, [KEY, 'busy|gmail|gone']);
    expect(Object.keys(seqItem().mailboxHolds)).toEqual([KEY]);
  });
});

describe('the email lease (its own attribute)', () => {
  it('one claim at a time; after the email, none for 24 hours; a claim that never finished is retried after an hour (test 15, 16)', async () => {
    const lease = await dripSequenceDb.claimMailboxHoldEmail('s1');
    expect(lease).toBeTruthy();
    expect(await dripSequenceDb.claimMailboxHoldEmail('s1')).toBeNull(); // a second instance
    jest.setSystemTime(Date.now() + 61 * 60_000);
    const retry = await dripSequenceDb.claimMailboxHoldEmail('s1'); // the first email failed: retried after the hour
    expect(retry).toBeTruthy();
    await dripSequenceDb.markMailboxHoldsTold('s1', retry!, []);
    jest.setSystemTime(Date.now() + 23 * 3600_000);
    expect(await dripSequenceDb.claimMailboxHoldEmail('s1')).toBeNull();
    jest.setSystemTime(Date.now() + 2 * 3600_000);
    expect(await dripSequenceDb.claimMailboxHoldEmail('s1')).toBeTruthy();
  });

  it('the disconnection lease is its own: taken while the other is, each released by its own email; a plain lease string is the other one', async () => {
    const any = await dripSequenceDb.claimMailboxHoldEmail('s1');
    const disc = await dripSequenceDb.claimMailboxHoldEmail('s1', 'disconnection');
    expect(any).toBeTruthy();
    expect(disc).toBeTruthy();
    expect(await dripSequenceDb.claimMailboxHoldEmail('s1', 'disconnection')).toBeNull();
    await dripSequenceDb.markMailboxHoldsTold('s1', { disconnection: disc! }, []);
    expect(seqItem().mailboxHoldDisconnectEmailAt).toBe(new Date(Date.now() + DAY).toISOString());
    expect(seqItem().mailboxHoldEmailAt).toBe(any); // untouched: still the hour's lease
    await dripSequenceDb.markMailboxHoldsTold('s1', any!, []);
    expect(seqItem().mailboxHoldEmailAt).toBe(new Date(Date.now() + DAY).toISOString());
    // a stale lease (another instance's) never moves either
    jest.setSystemTime(Date.now() + 2 * DAY);
    const fresh = await dripSequenceDb.claimMailboxHoldEmail('s1', 'disconnection');
    await dripSequenceDb.markMailboxHoldsTold('s1', { disconnection: disc!, any: any! }, []);
    expect(seqItem().mailboxHoldDisconnectEmailAt).toBe(fresh);
  });

  it('a sender-refusal email sent today does not stop the mailbox email (test 17)', async () => {
    const sender = await dripSequenceDb.claimSenderRefusalEmail('s1');
    expect(sender).toBeTruthy();
    expect(await dripSequenceDb.claimMailboxHoldEmail('s1')).toBeTruthy();
    expect(seqItem()).toHaveProperty('senderRefusalEmailAt');
    expect(seqItem()).toHaveProperty('mailboxHoldEmailAt');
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

  it('a step that goes out, or an exit, removes every hold field', async () => {
    await hold('mailbox_disconnected', { detail: 'regex', account: A });
    await dripSequenceDb.advanceEnrollment('e1', 2, NEXT, 'email', true);
    for (const f of ['heldReason', 'heldAt', 'heldDetail', 'heldAccount', 'holdStartedAt']) expect(row()).not.toHaveProperty(f);
    await hold('mailbox_busy', { account: A });
    await dripSequenceDb.exitEnrollment('e1', 'manual');
    for (const f of ['heldReason', 'heldAt', 'heldDetail', 'heldAccount', 'holdStartedAt']) expect(row()).not.toHaveProperty(f);
  });

  it('rollback (test 24): the code before B1-M, run on a row B1-M held, starts a new streak and does not exit in that pass', async () => {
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
