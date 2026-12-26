/**
 * ENG-3401 — an enrollment held because its sending mailbox cannot be read at all (`heldReason: 'mailbox_unreadable'`), and what `heldAt` means for every
 * hold: the time the CURRENT reason began. Runs the real dripSequenceDb writes against an in-memory table that evaluates the expressions (and their
 * conditions) the way DynamoDB does, and reads the row back, so a sequence of passes is checked by its result, not by the arguments handed over.
 */
jest.mock('aws-sdk', () => {
  const { InMemoryDynamo } = jest.requireActual('./helpers/inMemoryDynamo');
  const fake = new InMemoryDynamo({ 'AW-SequenceEnrollments': { hash: 'enrollmentId' }, 'Dev-AW-SequenceEnrollments': { hash: 'enrollmentId' } });
  (global as any).__mailboxHoldFake = fake;
  const sdk = { DynamoDB: { DocumentClient: fake.documentClient }, config: { update: jest.fn() } };
  return { __esModule: true, default: sdk, ...sdk };
});

import { dripSequenceDb } from '../services/dripSequenceDb';

const fake = () => (global as any).__mailboxHoldFake;
const TABLE = process.env.NODE_ENV === 'development' ? 'Dev-AW-SequenceEnrollments' : 'AW-SequenceEnrollments';
const row = () => fake().items(TABLE).find((r: any) => r.enrollmentId === 'e1');
const at = (iso: string) => jest.setSystemTime(new Date(iso));
const NEXT = '2026-12-20T00:00:00.000Z';

const T0 = '2026-12-18T00:00:00.000Z';
const T1 = '2026-12-18T06:00:00.000Z';
const T2 = '2026-12-18T12:00:00.000Z';
const T3 = '2026-12-18T18:00:00.000Z';
const T4 = '2026-12-19T00:00:00.000Z';

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  fake().tables.get(TABLE).clear();
  // Due and claimed, with a mailbox streak and a profile streak from earlier passes (an unreadable message 2 days ago; a profile not checkable).
  fake().seed(TABLE, {
    enrollmentId: 'e1', status: 'active', currentStep: 1, claimedAt: T0,
    mailDeferredSince: '2026-12-16T00:00:00.000Z', mailDeferredAt: '2026-12-17T23:30:00.000Z',
    profileCheckDeferredSince: '2026-12-16T00:00:00.000Z', profileCheckDeferredAt: '2026-12-17T23:30:00.000Z',
  });
});
afterEach(() => jest.useRealTimers());

const holdMailbox = () => dripSequenceDb.snoozeEnrollment('e1', NEXT, undefined, 'mailbox_unreadable');

describe('a step held because the sending mailbox cannot be read at all', () => {
  it('the first pass records the reason and since when, and ends both unreadable streaks (the 72 hours never count this wait)', async () => {
    at(T1);
    await holdMailbox();
    expect(row()).toEqual({ enrollmentId: 'e1', status: 'active', currentStep: 1, nextSendAt: NEXT, heldReason: 'mailbox_unreadable', heldAt: T1, holdStartedAt: T1 });
  });

  it('later passes with the mailbox still unreadable keep the time the hold began', async () => {
    at(T1);
    await holdMailbox();
    at(T2);
    await holdMailbox();
    at(T3);
    await holdMailbox();
    expect(row()).toMatchObject({ heldReason: 'mailbox_unreadable', heldAt: T1 });
  });

  it('a hold for the sender before it does not lend its time: the mailbox hold starts when the mailbox was found unreadable', async () => {
    at(T0);
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, undefined, 'sender_not_allowed');
    expect(row()).toMatchObject({ heldReason: 'sender_not_allowed', heldAt: T0 });
    at(T1);
    await holdMailbox();
    expect(row()).toMatchObject({ heldReason: 'mailbox_unreadable', heldAt: T1 });
  });

  it('and the other way round: a sender hold after a mailbox hold starts at its own time; the same sender reason again keeps it', async () => {
    at(T0);
    await holdMailbox();
    at(T1);
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, undefined, 'sender_check_unavailable');
    expect(row()).toMatchObject({ heldReason: 'sender_check_unavailable', heldAt: T1 });
    at(T2);
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, undefined, 'sender_check_unavailable');
    expect(row()).toMatchObject({ heldReason: 'sender_check_unavailable', heldAt: T1 });
    at(T3);
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, undefined, 'sender_not_allowed');
    expect(row()).toMatchObject({ heldReason: 'sender_not_allowed', heldAt: T3 });
  });

  describe('the mailbox can be read again', () => {
    beforeEach(async () => { at(T1); await holdMailbox(); at(T2); });

    it('the step goes out: the hold is gone', async () => {
      await dripSequenceDb.advanceEnrollment('e1', 2, NEXT, 'email', true);
      expect(row()).not.toHaveProperty('heldReason');
      expect(row()).not.toHaveProperty('heldAt');
    });

    it('the last step goes out, or the enrollment ends: the hold is gone', async () => {
      await dripSequenceDb.completeEnrollment('e1', 'completed', 'completed', 'email', true);
      expect(row()).toMatchObject({ status: 'completed' });
      expect(row()).not.toHaveProperty('heldReason');
      expect(row()).not.toHaveProperty('heldAt');
    });

    it('a wait for another reason (a daily limit, a LinkedIn gate) or an error after the read: the hold is gone', async () => {
      await dripSequenceDb.snoozeEnrollment('e1', NEXT);
      expect(row()).not.toHaveProperty('heldReason');
      at(T1);
      await holdMailbox();
      await dripSequenceDb.releaseEnrollmentClaim('e1');
      expect(row()).not.toHaveProperty('heldReason');
      expect(row()).not.toHaveProperty('heldAt');
    });

    it('our record of replies cannot be read after the mailbox was (B1-M, replaces the deleted \'keep\'): held for that from now; the mailbox streak ends, the profile streak is kept', async () => {
      await dripSequenceDb.snoozeEnrollment('e1', NEXT, 'restart', undefined, 'profile'); // a profile streak begun at T2 (the mailbox was read)
      at(T3);
      await dripSequenceDb.snoozeEnrollment('e1', NEXT, undefined, 'reply_record_unavailable', 'mailbox', undefined, { keepProfileStreak: true });
      expect(row()).toMatchObject({ heldReason: 'reply_record_unavailable', heldAt: T3, profileCheckDeferredSince: T2, profileCheckDeferredAt: T2 });
      expect(row()).not.toHaveProperty('mailDeferredSince');
      expect(row()).not.toHaveProperty('claimedAt');
      at(T4);
      await dripSequenceDb.snoozeEnrollment('e1', '2026-12-21T00:00:00.000Z', undefined, 'reply_record_unavailable', 'mailbox', undefined, { keepProfileStreak: true });
      expect(row()).toMatchObject({ heldReason: 'reply_record_unavailable', heldAt: T3, nextSendAt: '2026-12-21T00:00:00.000Z', profileCheckDeferredSince: T2 });
    });

    it('a message that cannot be read afterwards starts a streak of its own, from now: the outage before is not counted', async () => {
      await dripSequenceDb.snoozeEnrollment('e1', NEXT, 'restart');
      expect(row()).toMatchObject({ mailDeferredSince: T2, mailDeferredAt: T2 });
      expect(row()).not.toHaveProperty('heldReason');
      // even a 'continue' (the worker sends 'restart' here: the hold left no last unreadable check) could not pick up the streak from before the outage
      at(T3);
      await holdMailbox();
      at(T4);
      await dripSequenceDb.snoozeEnrollment('e1', NEXT, 'continue');
      expect(row()).toMatchObject({ mailDeferredSince: T4, mailDeferredAt: T4 });
    });
  });
});

describe('the hold for the account-level outreach pause (ENG-3401, keep_hold)', () => {
  it('keeps a hold reason shown before the pause (and when it began), and the LinkedIn wait, while ending the claim and the unreadable streaks', async () => {
    at(T1);
    await holdMailbox();
    fake().items(TABLE).find((r: any) => r.enrollmentId === 'e1').linkedInWaitSince = T0;
    at(T2);
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, 'keep_hold', undefined, 'mailbox');
    // B1-M: a hold for a failed read also carries holdStartedAt (the owner email's "a day on hold" clock); the pause ends none of it.
    expect(row()).toEqual({ enrollmentId: 'e1', status: 'active', currentStep: 1, nextSendAt: NEXT, heldReason: 'mailbox_unreadable', heldAt: T1, holdStartedAt: T1, linkedInWaitSince: T0 });
  });

  it('keeps the detail, the account and the hold clock of a hold for a failed read (B1-M), so the pause never erases which mailbox was named', async () => {
    at(T1);
    const account = { provider: 'gmail' as const, accountId: 'a@x.com', label: 'a@x.com' };
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, undefined, 'mailbox_disconnected', 'mailbox', undefined, { detail: 'revoked', account });
    expect(row()).toMatchObject({ heldReason: 'mailbox_disconnected', heldAt: T1, holdStartedAt: T1, heldDetail: 'revoked', heldAccount: account });
    at(T2);
    await dripSequenceDb.snoozeEnrollment('e1', '2026-12-21T00:00:00.000Z', 'keep_hold', undefined, 'mailbox');
    expect(row()).toMatchObject({ heldReason: 'mailbox_disconnected', heldAt: T1, holdStartedAt: T1, heldDetail: 'revoked', heldAccount: account, nextSendAt: '2026-12-21T00:00:00.000Z' });
    expect(row()).not.toHaveProperty('claimedAt');
    expect(row()).not.toHaveProperty('mailDeferredSince');
  });

  it('with no earlier reason it adds none', async () => {
    at(T1);
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, 'keep_hold', undefined, 'mailbox');
    expect(row()).toEqual({ enrollmentId: 'e1', status: 'active', currentStep: 1, nextSendAt: NEXT });
  });

  it('writes nothing when the pass no longer holds the enrollment (its guard)', async () => {
    at(T1);
    await dripSequenceDb.snoozeEnrollment('e1', NEXT, 'keep_hold', undefined, 'mailbox', { step: 1, claimedAt: T3 });
    expect(row()).toMatchObject({ claimedAt: T0 });
    expect(row().nextSendAt).toBeUndefined();
  });
});
