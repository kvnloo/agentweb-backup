/**
 * ENG-3401 (B1-M): a lead held because whether it replied could not be read, over many passes: the hold on the enrollment, the problem noted on the
 * sequence, the owner email (when, how often, about what), the ops alert, and how a problem ends (design v2.4, PR 2 "Exact behaviour" and tests 1, 3, 11, 15,
 * 19, 22, 23, 25, 26, 32-36, 38, 40, 41).
 *
 * The real worker and the real dripSequenceDb writes run against an in-memory DynamoDB that evaluates the expressions and conditions; only the mailbox read
 * itself (checkNativeMailbox), the due list, the claim and the outside services are stand-ins. The clock is moved between passes.
 */
jest.mock('aws-sdk', () => {
  const { InMemoryDynamo } = jest.requireActual('./helpers/inMemoryDynamo');
  const idx = { 'sequenceId-status-index': { hash: 'sequenceId', range: 'status' } };
  const fake = new InMemoryDynamo({
    'AW-SequenceEnrollments': { hash: 'enrollmentId', indexes: idx }, 'Dev-AW-SequenceEnrollments': { hash: 'enrollmentId', indexes: idx },
    'AW-DripSequences': { hash: 'sequenceId' }, 'Dev-AW-DripSequences': { hash: 'sequenceId' },
  });
  (global as any).__holdsFake = fake;
  const stub = jest.fn(() => ({ getSecretValue: () => ({ promise: async () => ({}) }) }));
  const sdk = { DynamoDB: { DocumentClient: fake.documentClient }, SecretsManager: stub, S3: stub, SES: stub, config: { update: jest.fn() } };
  return { __esModule: true, default: sdk, ...sdk };
});
jest.mock('../services/dripNativeMailCheck', () => ({ ...jest.requireActual('../services/dripNativeMailCheck'), checkNativeMailbox: jest.fn() }));
jest.mock('../services/dripSequenceDb', () => {
  const actual = jest.requireActual('../services/dripSequenceDb');
  return { ...actual, dripSequenceDb: { ...actual.dripSequenceDb, getAllDueEnrollments: jest.fn(), claimEnrollment: jest.fn() } };
});
// The LinkedIn reply read itself is a stand-in (it tells the worker which account it read, as the real one does after a read that succeeds).
jest.mock('../services/dripLinkedInReply', () => ({ ...jest.requireActual('../services/dripLinkedInReply'), findLinkedInReply: jest.fn() }));
// ENG-3401: the account-level outreach pause is off here (it is tested in services/__tests__/outreachPause*.test.ts).
jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null) }));
jest.mock('../services/outreachStop', () => ({ ...jest.requireActual('../services/outreachStop'), isEnrollmentStopped: jest.fn() }));
jest.mock('../services/emailService', () => ({ emailService: { sendEmail: jest.fn() } }));
jest.mock('../utils/agentModeAlerts', () => ({ sendAgentModeOncallAlert: jest.fn() }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountById: jest.fn() }));
jest.mock('../services/resendService', () => ({ resendService: { sendEmail: jest.fn() } }));
jest.mock('../services/linkedInOutreachService', () => ({ linkedInOutreachService: {} }));
jest.mock('../services/db', () => ({
  crmDb: { getLeadById: jest.fn(), findAllLeadsByEmail: jest.fn(), getLeadListOwners: jest.fn(), getLeadListById: jest.fn() },
  userDb: { getUserById: jest.fn() },
}));
jest.mock('../services/emailEventsDb', () => ({ emailEventsDb: { getEventsByEmailDomainAndLeadEmail: jest.fn() } }));
jest.mock('../services/settingsService', () => ({ settingsService: { getSetting: jest.fn(), getSettingConsistent: jest.fn() } }));

import { processDueEnrollments, __resetMailboxHoldTellsForTests } from '../services/dripSequenceWorker';
import { dripSequenceDb } from '../services/dripSequenceDb';
import { checkNativeMailbox, NativeMailCheckDeferredError, type DeferredFailure } from '../services/dripNativeMailCheck';
import { isEnrollmentStopped } from '../services/outreachStop';
import { LinkedInReplyUnreadableError, findLinkedInReply } from '../services/dripLinkedInReply';
import { emailService } from '../services/emailService';
import { sendAgentModeOncallAlert } from '../utils/agentModeAlerts';
import { getAccountById } from '../services/connectedAccountsDb';
import { crmDb, userDb } from '../services/db';
import { emailEventsDb } from '../services/emailEventsDb';
import { settingsService } from '../services/settingsService';

const fake = () => (global as any).__holdsFake;
const dev = process.env.NODE_ENV === 'development' ? 'Dev-' : '';
const ENR = `${dev}AW-SequenceEnrollments`;
const SEQ = `${dev}AW-DripSequences`;
const H = 3600_000;
const DAY = 24 * H;
const T0 = Date.parse('2026-12-20T00:00:00.000Z');
const X = 'a@x.com';
const ACCOUNT_X = { provider: 'gmail' as const, accountId: X, label: 'your connected mailbox' };

const native = checkNativeMailbox as jest.Mock;
const sendEmail = emailService.sendEmail as jest.Mock;
const oncall = sendAgentModeOncallAlert as jest.Mock;
const stopped = isEnrollmentStopped as jest.Mock;
const linkedInRead = findLinkedInReply as jest.Mock;

const rowOf = (id: string) => fake().items(ENR).find((r: any) => r.enrollmentId === id);
const holds = () => fake().items(SEQ).find((r: any) => r.sequenceId === 's1')?.mailboxHolds ?? {};
const at = (ms: number) => jest.setSystemTime(T0 + ms);

/** What each enrollment's mailbox read does on the next pass: a failure, or a clean read (null). */
let outcome: Record<string, DeferredFailure | Error | null> = {};
const deferred = (f: DeferredFailure) => new NativeMailCheckDeferredError('could not read', false, f.cls === 'reply_record_unavailable', f);

function enroll(id: string, over: Record<string, any> = {}) {
  fake().seed(ENR, {
    enrollmentId: id, sequenceId: 's1', userId: 'u1', listId: 'l1', leadId: `lead-${id}`, leadEmail: `${id}@lead.com`, status: 'active',
    currentStep: 0, enrolledAt: '2026-12-01T00:00:00.000Z', nextSendAt: '2026-12-01T00:00:00.000Z',
    emailSends: [{ provider: 'gmail', accountId: X, messageId: `m-${id}`, threadId: `t-${id}`, to: `${id}@lead.com`, sentAt: '2026-12-02T00:00:00.000Z' }],
    ...over,
  });
}
/** One worker pass over every active enrollment. */
async function pass() { await processDueEnrollments(); }
const ownerEmails = () => sendEmail.mock.calls.map((c) => ({ to: c[0], subject: c[1] as string, text: c[2] as string }));

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], now: T0 });
  jest.clearAllMocks();
  fake().tables.get(ENR).clear();
  fake().tables.get(SEQ).clear();
  fake().seed(SEQ, {
    sequenceId: 's1', userId: 'u1', name: 'Q1', status: 'active',
    exitConditions: { onEmailEngagement: ['replied'], onUnsubscribe: true },
    // The step names a sender that is gone: a lead whose reads succeed is held up there (a plain 30-minute snooze, no hold reason) and stays active, so no
    // send machinery is needed here.
    steps: [{ stepNumber: 1, channel: 'email', subject: 's', bodyHtml: '<p>x</p>', senderId: 'gone' }],
  });
  outcome = {};
  __resetMailboxHoldTellsForTests();
  require('../services/dripNativeMailCheck').__resetNativeMailOutagesForTests?.();
  native.mockImplementation(async (e: any) => { const f = outcome[e.enrollmentId]; if (f) throw f instanceof Error ? f : deferred(f); return null; });
  // Due as in production: active and its next look has come (so a lead held for 6 hours is not looked at, and its sequence not visited, before then).
  (dripSequenceDb.getAllDueEnrollments as jest.Mock).mockImplementation(async () =>
    fake().items(ENR).filter((r: any) => r.status === 'active' && r.nextSendAt <= new Date().toISOString()).map((r: any) => ({ ...r })));
  (dripSequenceDb.claimEnrollment as jest.Mock).mockImplementation(async (id: string, _by: string, _stale?: number, _step?: number, claimAt?: string) => {
    fake().seed(ENR, { ...rowOf(id), claimedAt: claimAt }); return true;
  });
  stopped.mockResolvedValue(false);
  linkedInRead.mockImplementation(async (e: any, _s: any, _u: any, _c: any, _m: any, onRead?: (ids: string[]) => void) => {
    if (e.linkedInAccountId) onRead?.([e.linkedInAccountId]);
    return null;
  });
  sendEmail.mockResolvedValue('sent');
  (getAccountById as jest.Mock).mockImplementation(async (id: string) => (id.includes('@') ? { config: { email: id } } : null));
  (crmDb.getLeadById as jest.Mock).mockImplementation(async (_l: string, leadId: string) => ({ leadId, email: `${leadId.slice(5)}@lead.com` }));
  (crmDb.findAllLeadsByEmail as jest.Mock).mockResolvedValue([]);
  (crmDb.getLeadListOwners as jest.Mock).mockResolvedValue(new Map());
  (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'u1', email: 'owner@acme.com' });
  (emailEventsDb.getEventsByEmailDomainAndLeadEmail as jest.Mock).mockResolvedValue([]);
  (settingsService.getSetting as jest.Mock).mockResolvedValue(null);
  (settingsService.getSettingConsistent as jest.Mock).mockResolvedValue(null);
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
  // B2 (intended change): a busy mailbox backs off 30 min·2^n with a random 0.8-1.2 spread. The spread is held at exactly 1 here, so the passes these tests
  // make every 6 hours still find the lead due once its back-off reaches the 6-hour cap (the timing of the emails is what these tests are about).
  jest.spyOn(Math, 'random').mockReturnValue(0.5);
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

describe('a disconnected mailbox (typed error)', () => {
  it('is held mailbox_disconnected, emailed in the same pass, re-told weekly, still held after 30 days, never exited (test 1)', async () => {
    enroll('e1');
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    await pass();
    expect(rowOf('e1')).toMatchObject({ status: 'active', heldReason: 'mailbox_disconnected', heldDetail: 'revoked', heldAccount: { ...ACCOUNT_X, label: X } });
    expect(Date.parse(rowOf('e1').nextSendAt) - Date.now()).toBe(6 * H);
    expect(ownerEmails()).toEqual([{
      to: 'owner@acme.com',
      subject: `Your sequence "Q1" is waiting: we can't check ${X} for replies`,
      text: expect.stringContaining(`open Settings > Connected accounts and reconnect ${X}.`),
    }]);
    expect(holds()[`disconnected|gmail|${X}`]).toMatchObject({ held: true, label: X, toldAt: expect.any(String), lastToldAt: expect.any(String) });
    for (let d = 1; d <= 30; d++) { at(d * DAY); await pass(); }
    expect(rowOf('e1').status).toBe('active');
    expect(sendEmail).toHaveBeenCalledTimes(5); // days 0, 7, 14, 21, 28
  });
});

describe('the provider keeps failing (busy / unknown)', () => {
  it('busy: held mailbox_busy, looked at every 6 h, no email in the first day, one at 24 h (test 3)', async () => {
    enroll('e1');
    outcome.e1 = { cls: 'busy', account: ACCOUNT_X };
    for (const h of [0, 6, 12, 18]) { at(h * H); await pass(); }
    expect(rowOf('e1')).toMatchObject({ heldReason: 'mailbox_busy', holdStartedAt: new Date(T0).toISOString() });
    expect(sendEmail).not.toHaveBeenCalled();
    at(24 * H); await pass();
    expect(ownerEmails()).toHaveLength(1);
    expect(ownerEmails()[0].text).toContain(`have been on hold for over a day; the latest problem is that ${X}'s provider keeps failing`);
  });

  // B2 (design v2.4 PR 3): the busy back-off. Math.random is 0.5 here (spread 1.0) unless a test says otherwise.
  it.each(['busy', 'unknown'] as const)('%s looks in a row wait 30 min, 1 h, 2 h, 4 h, then 6 h; busyCount stops at 4; a good read removes it (tests 17, 18)', async (cls) => {
    enroll('e1');
    outcome.e1 = { cls, account: ACCOUNT_X };
    let now = 0;
    const waits: number[] = []; const counts: number[] = [];
    for (let i = 0; i < 7; i++) {
      at(now); await pass();
      const next = Date.parse(rowOf('e1').nextSendAt) - T0;
      waits.push((next - now) / 60_000); counts.push(rowOf('e1').busyCount);
      now = next;
    }
    expect(waits).toEqual([30, 60, 120, 240, 360, 360, 360]);
    expect(counts).toEqual([1, 2, 3, 4, 4, 4, 4]);
    expect(rowOf('e1').heldReason).toBe(cls === 'busy' ? 'mailbox_busy' : 'mailbox_unknown_error');
    outcome.e1 = null; // read fine: the step goes, and the count goes with the hold
    at(now); await pass();
    expect(rowOf('e1').heldReason).toBeUndefined();
    expect(rowOf('e1').busyCount).toBeUndefined();
  });

  it('a busy look after another kind of hold starts the back-off again (any other outcome removes the count, test 18)', async () => {
    enroll('e1');
    outcome.e1 = { cls: 'busy', account: ACCOUNT_X };
    at(0); await pass();
    at(30 * 60_000); await pass();
    expect(rowOf('e1').busyCount).toBe(2);
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    at(90 * 60_000); await pass();
    expect(rowOf('e1')).toMatchObject({ heldReason: 'mailbox_disconnected' });
    expect(rowOf('e1').busyCount).toBeUndefined();
    expect(Date.parse(rowOf('e1').nextSendAt) - T0).toBe(90 * 60_000 + 6 * H); // disconnected keeps its flat 6 h
    outcome.e1 = { cls: 'busy', account: ACCOUNT_X };
    at(90 * 60_000 + 6 * H); await pass();
    expect(rowOf('e1').busyCount).toBe(1);
    expect(Date.parse(rowOf('e1').nextSendAt) - T0).toBe(90 * 60_000 + 6 * H + 30 * 60_000);
  });

  it('500 leads on one busy mailbox come back spread over 24-36 min, not all at once (test 17)', async () => {
    for (let i = 0; i < 500; i++) { enroll(`e${i}`); outcome[`e${i}`] = { cls: 'busy', account: ACCOUNT_X }; }
    let k = 0;
    (Math.random as jest.Mock).mockImplementation(() => (k++ % 500) / 499);
    await pass();
    const waits = fake().items(ENR).filter((r: any) => r.heldReason === 'mailbox_busy').map((r: any) => (Date.parse(r.nextSendAt) - T0) / 60_000);
    expect(waits).toHaveLength(500);
    expect(Math.min(...waits)).toBeGreaterThanOrEqual(24);
    expect(Math.max(...waits)).toBeLessThanOrEqual(36);
    expect(Math.max(...waits) - Math.min(...waits)).toBeGreaterThan(10);
    expect(new Set(waits.map((w: number) => Math.floor(w))).size).toBeGreaterThanOrEqual(12); // spread across the window, minute by minute
  }, 60_000);

  it('a lead alternating busy and unknown every 6 h for 30 h is emailed once, at 24 h; the paragraph once (test 32)', async () => {
    enroll('e1');
    for (let h = 0; h <= 30; h += 6) {
      outcome.e1 = { cls: h % 12 === 0 ? 'busy' : 'unknown', account: ACCOUNT_X };
      at(h * H); await pass();
      expect(sendEmail).toHaveBeenCalledTimes(h >= 24 ? 1 : 0);
    }
    expect(rowOf('e1').holdStartedAt).toBe(new Date(T0).toISOString());
    expect(ownerEmails()[0].text.match(/keeps failing/g)).toHaveLength(1);
  });

  it('busy, recovered, fails again 10 days later for a few minutes: no email (test 25)', async () => {
    enroll('e1');
    outcome.e1 = { cls: 'busy', account: ACCOUNT_X };
    at(0); await pass();
    at(6 * H); await pass();
    expect(holds()[`busy|gmail|${X}`]).toMatchObject({ held: true });
    outcome.e1 = null; // read fine: the problem is over (never told: removed)
    at(12 * H); await pass();
    expect(holds()[`busy|gmail|${X}`]).toBeUndefined();
    enroll('e2');
    outcome.e2 = { cls: 'busy', account: ACCOUNT_X };
    at(10 * DAY); await pass();
    at(10 * DAY + 5 * 60_000); outcome.e2 = null; await pass();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it.each(['busy', 'unknown'] as const)('%s flap (held, recovered, held again within 7 days): told once; again only once lastToldAt is over 7 days old (test 23)', async (cls) => {
    const key = `busy|gmail|${X}`; // busy and unknown share the key
    enroll('e1'); enroll('e2'); // e2 reads the account fine whenever e1 recovers
    outcome.e1 = { cls, account: ACCOUNT_X };
    for (let h = 0; h <= 24; h += 6) { at(h * H); await pass(); }
    expect(sendEmail).toHaveBeenCalledTimes(1);
    outcome.e1 = null;
    at(30 * H); await pass(); // recovered: kept as not held, with lastToldAt
    expect(holds()[key]).toMatchObject({ held: false, endedBy: 'good_read' });
    // fails again from day 2 to day 8, every 6 h
    outcome.e1 = { cls, account: ACCOUNT_X };
    for (let h = 2 * 24; h <= 8 * 24; h += 6) {
      at(h * H); await pass();
      // told at 24 h: not again while that is under 7 days old (the new episode is due from 72 h); at exactly 7 days (h = 192) it is told
      expect(sendEmail).toHaveBeenCalledTimes(h * H - 24 * H < 7 * DAY ? 1 : 2);
    }
    expect(holds()[key]).toMatchObject({ held: true, since: new Date(T0 + 48 * H).toISOString() });
  });

  it('busy and unknown are one problem (one key per mailbox): told about busy, a later unknown episode within the week is not told again; after the week it is', async () => {
    enroll('e1'); enroll('e2');
    outcome.e1 = { cls: 'busy', account: ACCOUNT_X };
    for (let h = 0; h <= 24; h += 6) { at(h * H); await pass(); }
    expect(sendEmail).toHaveBeenCalledTimes(1);
    outcome.e1 = null;
    at(30 * H); await pass();
    outcome.e1 = { cls: 'unknown', account: ACCOUNT_X };
    for (let h = 48; h <= 186; h += 6) { at(h * H); await pass(); }
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(Object.keys(holds())).toEqual([`busy|gmail|${X}`]);
    expect(rowOf('e1').heldReason).toBe('mailbox_unknown_error'); // the lead still shows its own reason
    at(192 * H); await pass();
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(ownerEmails()[1].text).toContain(`the latest problem is that ${X}'s provider keeps failing`);
  });
});

describe('disconnection episodes', () => {
  const key = `disconnected|gmail|${X}`;

  it('a transient 401 on one lead while another reads the account fine, repeated daily: at most one email a week (test 40)', async () => {
    enroll('e1'); enroll('e2');
    for (let d = 0; d < 7; d++) {
      outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X }; // Outlook raises its typed revoked error on any 401
      at(d * DAY); await pass();
      outcome.e1 = null;
      at(d * DAY + 6 * H); await pass(); // read fine again: ended by a good read, not a reconnect
    }
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(holds()[key]).toMatchObject({ endedBy: 'good_read' });
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    at(7 * DAY + H); await pass();
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it('disconnected, reconnected through the hook, disconnected again 2 days later: emailed at once (test 41)', async () => {
    enroll('e1');
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    await pass();
    expect(sendEmail).toHaveBeenCalledTimes(1);
    await dripSequenceDb.clearMailboxHold('s1', key, 'reconnect', 'u1'); // B2 (intended): exactly what wakeHeldFor calls after the token is saved (with the owner, so the claim row is stamped; the hook itself: mailboxReconnectWake.test.ts)
    outcome.e1 = null;
    at(H); await pass();
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    at(2 * DAY); await pass();
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  // Test 26 in B1-M alone (coordinator, 2026-12-20): a new disconnection is told at once only when the last episode ended by a clean confirm read. A
  // reconnect without B2 ends the episode by a good read, which is not enough (test 40: Outlook raises its typed revoked error on passing 401s too); the
  // reconnect case lands with B2's wake-on-reconnect hook, which ends the episode as 'reconnect' (test 41 below simulates it).
  it('an episode that ended by a clean confirm read (no lead held for it) is told at once when it comes back after a day (test 26, without the B2 hook)', async () => {
    enroll('e1'); enroll('e2', { emailSends: [] });
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    await pass();
    expect(sendEmail).toHaveBeenCalledTimes(1);
    fake().seed(ENR, { ...rowOf('e1'), status: 'exited' }); // the owner ended the held lead
    outcome.e2 = { cls: 'reply_record_unavailable' }; // another hold on the sequence: the confirm read runs
    at(H); await pass();
    expect(holds()[key]).toMatchObject({ held: false, endedBy: 'clean_read' });
    enroll('e3');
    outcome.e3 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    at(2 * DAY); await pass();
    expect(ownerEmails().filter((m) => m.subject.includes(X))).toHaveLength(2);
  });

  it('a disconnection found by words alone: once, then a good read, no email; held disconnected and failing again, emailed (test 34)', async () => {
    enroll('e1');
    outcome.e1 = { cls: 'disconnected', detail: 'regex', account: ACCOUNT_X };
    await pass();
    expect(rowOf('e1')).toMatchObject({ heldReason: 'mailbox_disconnected', heldDetail: 'regex' });
    outcome.e1 = null;
    at(6 * H); await pass();
    expect(sendEmail).not.toHaveBeenCalled();
    enroll('e1');
    outcome.e1 = { cls: 'disconnected', detail: 'regex', account: ACCOUNT_X };
    at(12 * H); await pass();
    expect(sendEmail).not.toHaveBeenCalled();
    at(18 * H); await pass(); // the second failure in a row
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });
});

describe('problems of one message, or with no mailbox', () => {
  it('200 healthy leads on the account do not end one lead\'s thread_missing problem: told once at a day, then weekly (test 33)', async () => {
    for (let i = 0; i < 200; i++) enroll(`ok${i}`);
    enroll('e1');
    outcome.e1 = { cls: 'message', detail: 'thread_missing', account: ACCOUNT_X };
    for (let h = 0; h <= 24; h += 6) { at(h * H); await pass(); }
    expect(holds()[`message|gmail|${X}`]).toMatchObject({ held: true });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(ownerEmails()[0].text).toContain('an email we sent them can\'t be checked for a reply');
    for (let d = 2; d <= 7; d++) { at(d * DAY); await pass(); }
    expect(sendEmail).toHaveBeenCalledTimes(1);
    at(8 * DAY + H); await pass();
    expect(sendEmail).toHaveBeenCalledTimes(2);
  }, 60_000);

  it('our reply record and a send with no mailbox account: keys with "-", matched by reason and detail, ended when nobody is held for them (test 36)', async () => {
    enroll('e1');
    enroll('e2', { emailSends: [{ provider: 'gmail', messageId: 'm', threadId: 't', to: 'e2@lead.com' }] });
    enroll('e3', { emailSends: [] });
    outcome.e1 = { cls: 'reply_record_unavailable' };
    outcome.e2 = { cls: 'message', detail: 'send_record_incomplete', provider: 'gmail' };
    at(0); await pass();
    expect(Object.keys(holds()).sort()).toEqual(['message|gmail|-', 'reply_record_unavailable|-|-']);
    outcome.e1 = null; outcome.e2 = null;
    fake().seed(ENR, { ...rowOf('e1'), status: 'exited' });
    fake().seed(ENR, { ...rowOf('e2'), status: 'exited' });
    outcome.e3 = { cls: 'busy', account: ACCOUNT_X }; // keeps the sequence in the pass: its confirm read runs
    at(H); await pass();
    expect(Object.keys(holds())).toEqual([`busy|gmail|${X}`]);
  });

  it('500 leads held on one mailbox: one sequence-item write per problem per pass (test 22)', async () => {
    for (let i = 0; i < 500; i++) enroll(`e${i}`);
    for (let i = 0; i < 500; i++) outcome[`e${i}`] = { cls: 'busy', account: ACCOUNT_X };
    const note = jest.spyOn(dripSequenceDb, 'noteMailboxHold');
    await pass();
    expect(note).toHaveBeenCalledTimes(1);
    expect(fake().items(ENR).filter((r: any) => r.heldReason === 'mailbox_busy')).toHaveLength(500);
  }, 60_000);

  it('a truncated confirm read never ends a problem (test 35)', async () => {
    enroll('e1'); enroll('e2', { emailSends: [] });
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    await pass();
    fake().seed(ENR, { ...rowOf('e1'), status: 'exited' });
    outcome.e2 = { cls: 'reply_record_unavailable' };
    jest.spyOn(dripSequenceDb, 'listActiveEnrollmentsForHoldCheck').mockResolvedValue({ items: [], complete: false });
    at(H); await pass();
    expect(holds()[`disconnected|gmail|${X}`]).toMatchObject({ held: true });
  });
});

describe('a good read ends the account\'s problems (test 19)', () => {
  it('the lead read fine: its hold ends (it goes on to its step) and the account-level problem is not held', async () => {
    enroll('e1'); enroll('e2');
    outcome.e1 = { cls: 'busy', account: ACCOUNT_X };
    outcome.e2 = { cls: 'busy', account: ACCOUNT_X };
    await pass();
    outcome.e1 = null; outcome.e2 = null;
    at(6 * H); await pass();
    expect(rowOf('e1')).toMatchObject({ status: 'active' });
    for (const f of ['heldReason', 'heldAt', 'heldDetail', 'heldAccount', 'holdStartedAt']) expect(rowOf('e1')).not.toHaveProperty(f);
    expect(holds()[`busy|gmail|${X}`]).toBeUndefined();
  });
});

describe('the owner email', () => {
  it('a send that fails leaves the problem untold; retried after the hour\'s lease (test 15)', async () => {
    enroll('e1');
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    sendEmail.mockResolvedValueOnce('failed');
    await pass();
    expect(holds()[`disconnected|gmail|${X}`]).not.toHaveProperty('toldAt');
    at(30 * 60_000); await pass();
    expect(sendEmail).toHaveBeenCalledTimes(1); // the lease is still on
    // The lead is not due again before 6 hours: the retry comes from the failed email itself, not from the lead's next look (the pass only visits due leads).
    at(61 * 60_000);
    expect(Date.parse(rowOf('e1').nextSendAt)).toBeGreaterThan(Date.now());
    await pass();
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(holds()[`disconnected|gmail|${X}`]).toHaveProperty('toldAt');
    at(3 * H); await pass();
    expect(sendEmail).toHaveBeenCalledTimes(2); // told: the retry is over
  });

  it('an email that keeps failing is retried hourly for a few hours, then left to the leads\' own next look', async () => {
    enroll('e1');
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    sendEmail.mockResolvedValue('failed');
    for (let m = 0; m <= 300; m += 61) { at(m * 60_000); await pass(); }
    expect(sendEmail.mock.calls.length).toBeGreaterThanOrEqual(4);
    sendEmail.mockResolvedValue('sent');
    at(6 * H + 60_000); await pass(); // the lead's own look
    expect(holds()[`disconnected|gmail|${X}`]).toHaveProperty('toldAt');
  });

  it('only the sequence\'s owner is emailed, with the name escaped in the HTML', async () => {
    fake().seed(SEQ, { ...fake().items(SEQ)[0], name: '<b>Q1</b>' });
    enroll('e1');
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    await pass();
    expect(sendEmail.mock.calls[0][3]).toContain('&lt;b&gt;Q1&lt;/b&gt;');
    expect(sendEmail.mock.calls[0][3]).not.toContain('<b>Q1</b>');
  });
});

describe('the ops alert about our reply record', () => {
  it('a lead held busy for 2 days, then one stop-store blip: no alert; still failing 30 minutes later: one alert, naming no address (test 38)', async () => {
    enroll('e1');
    outcome.e1 = { cls: 'busy', account: ACCOUNT_X };
    await pass();
    outcome.e1 = null;
    stopped.mockRejectedValue(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
    at(2 * DAY); await pass();
    expect(rowOf('e1')).toMatchObject({ heldReason: 'reply_record_unavailable', heldAt: new Date(T0 + 2 * DAY).toISOString() });
    expect(oncall).not.toHaveBeenCalled();
    at(2 * DAY + 30 * 60_000); await pass();
    expect(oncall).toHaveBeenCalledTimes(1);
    const alert = oncall.mock.calls[0][0];
    expect(alert).toMatchObject({ subject: 'Reply records unavailable', dedupeKey: 'reply-record-unavailable', dedupeWindowMs: 3600000, context: { errorName: 'TimeoutError' } });
    expect(JSON.stringify(alert)).not.toMatch(/@/);
  });

  it('one blip that fails every lead of a pass together pages nobody (test 11)', async () => {
    for (let i = 0; i < 20; i++) enroll(`e${i}`);
    stopped.mockRejectedValue(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
    await pass();
    expect(fake().items(ENR).filter((r: any) => r.heldReason === 'reply_record_unavailable')).toHaveLength(20);
    expect(oncall).not.toHaveBeenCalled(); // (the profile streak kept on such a hold: dripSequenceDb.mailboxHold.test.ts)
  });
});

describe('LinkedIn (tests 12, 13)', () => {
  const LI = 'li-acc-1';
  const liAccount = { provider: 'linkedin', accountId: LI, label: 'your LinkedIn Outreach account' };

  it('an account-level error is a visible hold: linkedin_account_unreadable with its class and account; the owner is told after a day, never at once (test 12)', async () => {
    enroll('e1');
    outcome.e1 = new LinkedInReplyUnreadableError('Your LinkedIn account is not connected', true, undefined, { accountId: LI });
    for (const h of [0, 6, 12, 18]) { at(h * H); await pass(); }
    expect(rowOf('e1')).toMatchObject({ status: 'active', heldReason: 'linkedin_account_unreadable', heldDetail: 'missing', heldAccount: liAccount });
    expect(Date.parse(rowOf('e1').nextSendAt) - Date.now()).toBe(6 * H);
    expect(holds()[`disconnected|linkedin|${LI}`]).toMatchObject({ held: true, label: 'your LinkedIn Outreach account' });
    expect(sendEmail).not.toHaveBeenCalled();
    at(24 * H); await pass();
    expect(ownerEmails()).toHaveLength(1);
    expect(ownerEmails()[0].text).toContain('LinkedIn Outreach');
    expect(ownerEmails()[0].text).not.toContain(LI);
  });

  it('"not accepting requests for now" is busy, looked at when its back-off ends', async () => {
    enroll('e1');
    outcome.e1 = new LinkedInReplyUnreadableError('LinkedIn is not accepting requests from this account for now', true, 2 * H, { accountId: LI });
    await pass();
    expect(rowOf('e1')).toMatchObject({ heldReason: 'linkedin_account_unreadable', heldDetail: 'rate_limited' });
    expect(Date.parse(rowOf('e1').nextSendAt) - Date.now()).toBe(2 * H);
    expect(holds()[`busy|linkedin|${LI}`]).toBeTruthy();
  });

  it('a conversation that cannot be read for over 72 hours stays held, never exited (test 13)', async () => {
    enroll('e1');
    outcome.e1 = new LinkedInReplyUnreadableError('could not read the conversation', false, undefined, { accountId: LI });
    for (let h = 0; h <= 96; h += 6) { at(h * H); await pass(); }
    expect(rowOf('e1')).toMatchObject({ status: 'active', heldReason: 'message_unreadable', heldDetail: 'linkedin_conversation', holdStartedAt: new Date(T0).toISOString() });
    expect(holds()[`message|linkedin|${LI}`]).toMatchObject({ held: true });
    expect(sendEmail).toHaveBeenCalledTimes(1); // told once, at a day
  });
});

describe('two instances (test 16)', () => {
  it('two passes at once on the same held mailbox send one email', async () => {
    enroll('e1');
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    await Promise.all([pass(), pass()]);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });
});

describe('emails are claimed per owner and problem, not per sequence (coordinator, 2026-12-20)', () => {
  const Y = 'b@y.com';
  const ACCOUNT_Y = { provider: 'gmail' as const, accountId: Y, label: 'your connected mailbox' };

  it('busy told this morning; a sure disconnection later that day is emailed at once, once per episode', async () => {
    enroll('e1'); enroll('e2', { emailSends: [{ provider: 'gmail', accountId: Y, messageId: 'm', threadId: 't', to: 'e2@lead.com' }] });
    outcome.e1 = { cls: 'busy', account: ACCOUNT_X };
    for (let h = 0; h <= 24; h += 6) { at(h * H); await pass(); }
    expect(sendEmail).toHaveBeenCalledTimes(1);
    outcome.e2 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_Y };
    at(26 * H); await pass();
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(ownerEmails()[1].subject).toContain(Y);
    expect(ownerEmails()[1].text).not.toContain('keeps failing'); // the busy problem was told this morning: not again
    for (let h = 27; h <= 50; h += 1) { at(h * H); await pass(); }
    expect(ownerEmails().filter((m) => m.text.includes(`reconnect ${Y}`))).toHaveLength(1);
  });

  it('a disconnection told this morning, another mailbox disconnected that afternoon: the second is told at once, alone (the claim is per mailbox)', async () => {
    enroll('e1'); enroll('e2', { emailSends: [{ provider: 'gmail', accountId: Y, messageId: 'm', threadId: 't', to: 'e2@lead.com' }] });
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    await pass();
    expect(sendEmail).toHaveBeenCalledTimes(1);
    outcome.e2 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_Y };
    at(2 * H); await pass();
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(ownerEmails()[1].text).toContain(`reconnect ${Y}`);
    expect(ownerEmails()[1].text).not.toContain(`reconnect ${X}`); // X was told this episode
  });

  it('three sequences of one owner on one disconnected mailbox, due in one pass: ONE email naming the three, nothing more after', async () => {
    for (const id of ['s2', 's3']) fake().seed(SEQ, { ...fake().items(SEQ).find((r: any) => r.sequenceId === 's1'), sequenceId: id, name: id.replace('s', 'Q') });
    enroll('e1'); enroll('e2', { sequenceId: 's2', nextSendAt: new Date(T0 + 30 * 60_000).toISOString() }); enroll('e3', { sequenceId: 's3', nextSendAt: new Date(T0 + 90 * 60_000).toISOString() });
    for (const id of ['e1', 'e2', 'e3']) outcome[id] = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    // all three are due together on a fresh start: one email naming all three
    at(2 * H); await pass();
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(ownerEmails()[0].subject).toBe(`3 of your sequences are waiting: we can't check ${X} for replies`);
    expect(ownerEmails()[0].text).toContain('Leads in "Q1", "Q2" and "Q3" that were emailed from a@x.com are on hold');
    for (let m = 3; m <= 12; m++) { at(m * H); await pass(); }
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('three sequences on one disconnected mailbox held in different passes (P3): one email in all, not one per sequence', async () => {
    for (const id of ['s2', 's3']) fake().seed(SEQ, { ...fake().items(SEQ).find((r: any) => r.sequenceId === 's1'), sequenceId: id, name: id.replace('s', 'Q') });
    enroll('e1'); enroll('e2', { sequenceId: 's2', nextSendAt: new Date(T0 + 60 * 60_000).toISOString() }); enroll('e3', { sequenceId: 's3', nextSendAt: new Date(T0 + 120 * 60_000).toISOString() });
    for (const id of ['e1', 'e2', 'e3']) outcome[id] = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    for (let m = 0; m <= 180; m += 30) { at(m * 60_000); await pass(); }
    expect(fake().items(ENR).filter((r: any) => r.heldReason === 'mailbox_disconnected')).toHaveLength(3);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('a sequence that joins a problem already told this week is not emailed about it again', async () => {
    fake().seed(SEQ, { ...fake().items(SEQ).find((r: any) => r.sequenceId === 's1'), sequenceId: 's2', name: 'Q2' });
    enroll('e1');
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    await pass();
    expect(sendEmail).toHaveBeenCalledTimes(1);
    enroll('e2', { sequenceId: 's2' });
    outcome.e2 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    for (let h = 1; h <= 48; h += 1) { at(h * H); await pass(); }
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('a disconnection told this morning does not hold up a busy problem due that day (another problem, another claim)', async () => {
    enroll('e1'); enroll('e2', { emailSends: [{ provider: 'gmail', accountId: Y, messageId: 'm', threadId: 't', to: 'e2@lead.com' }] });
    outcome.e2 = { cls: 'busy', account: ACCOUNT_Y };
    at(0); await pass();
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    at(20 * H); await pass();
    expect(sendEmail).toHaveBeenCalledTimes(1);
    at(26 * H); await pass(); // e2's next look after the day
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(ownerEmails()[1].text).toContain('keeps failing');
  });

  it('both due on a fresh sequence: one email with both', async () => {
    enroll('e1'); enroll('e2', { emailSends: [{ provider: 'gmail', accountId: Y, messageId: 'm', threadId: 't', to: 'e2@lead.com' }] });
    outcome.e2 = { cls: 'busy', account: ACCOUNT_Y };
    at(0); await pass();
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    at(24 * H); await pass();
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(ownerEmails()[0].text).toContain(`reconnect ${X}`);
    expect(ownerEmails()[0].text).toContain('keeps failing');
  });

  it('two instances at once on a new disconnection after a busy email that day: one disconnection email', async () => {
    enroll('e1');
    outcome.e1 = { cls: 'busy', account: ACCOUNT_X };
    for (let h = 0; h <= 24; h += 6) { at(h * H); await pass(); }
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    at(30 * H); // e1's next look
    await Promise.all([pass(), pass()]);
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(ownerEmails()[1].text).toContain(`reconnect ${X}`);
  });
});

describe('the test-only threshold (DRIP_MAILBOX_HOLD_ALERT_AFTER_MS)', () => {
  const saved = { env: process.env.NODE_ENV, after: process.env.DRIP_MAILBOX_HOLD_ALERT_AFTER_MS };
  afterEach(() => {
    process.env.NODE_ENV = saved.env;
    if (saved.after === undefined) delete process.env.DRIP_MAILBOX_HOLD_ALERT_AFTER_MS; else process.env.DRIP_MAILBOX_HOLD_ALERT_AFTER_MS = saved.after;
  });
  const busyFor = async (hours: number) => {
    enroll('e1');
    outcome.e1 = { cls: 'busy', account: ACCOUNT_X };
    for (let h = 0; h <= hours; h += 6) { at(h * H); await pass(); }
  };

  it('outside production it lowers the wait (positive control)', async () => {
    process.env.DRIP_MAILBOX_HOLD_ALERT_AFTER_MS = '0';
    await busyFor(0);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it.each(['production', 'Production', ' production '])('is ignored when NODE_ENV is %j: no email before the day', async (env) => {
    process.env.NODE_ENV = env;
    process.env.DRIP_MAILBOX_HOLD_ALERT_AFTER_MS = '0';
    await busyFor(18);
    expect(sendEmail).not.toHaveBeenCalled();
    at(24 * H); await pass();
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it.each(['', ' ', '-5', '1e3', 'abc', '0x10'])('a value that is not a plain number of milliseconds (%j) is ignored', async (value) => {
    process.env.DRIP_MAILBOX_HOLD_ALERT_AFTER_MS = value;
    await busyFor(18);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

describe('LinkedIn holds with no account id (review M1)', () => {
  it('an account-level LinkedIn hold is keyed disconnected|linkedin|-: told after a day, with the LinkedIn wording, never as a mailbox', async () => {
    enroll('e1');
    outcome.e1 = new LinkedInReplyUnreadableError('the LinkedIn account that wrote to this lead is not connected', true);
    for (const h of [0, 6, 12, 18]) { at(h * H); await pass(); }
    expect(rowOf('e1')).toMatchObject({ heldReason: 'linkedin_account_unreadable', heldDetail: 'missing' });
    expect(Object.keys(holds())).toEqual(['disconnected|linkedin|-']);
    expect(sendEmail).not.toHaveBeenCalled();
    at(24 * H); await pass();
    expect(ownerEmails()).toHaveLength(1);
    const { subject, text } = ownerEmails()[0];
    expect(subject).toBe('Your sequence "Q1" is waiting: we can\'t check your LinkedIn Outreach account for replies');
    expect(text).toContain('Reconnect LinkedIn Outreach in Settings > Connected accounts.');
    expect(text).not.toMatch(/emailed from|connected mailbox|mailbox/);
  });

  it('a LinkedIn conversation with no account id is keyed message|linkedin|- and told with the LinkedIn conversation wording', async () => {
    enroll('e1');
    outcome.e1 = new LinkedInReplyUnreadableError('could not read the conversation', false);
    for (let h = 0; h <= 24; h += 6) { at(h * H); await pass(); }
    expect(Object.keys(holds())).toEqual(['message|linkedin|-']);
    expect(ownerEmails()).toHaveLength(1);
    expect(ownerEmails()[0].text).toContain("we can't read your LinkedIn conversation with them");
    expect(ownerEmails()[0].text).not.toContain('an email we sent them');
  });
});

describe('a disconnection is over only when nothing on that account is held for a whole-account reason (review M2)', () => {
  // Review round 2 (coordinator, 2026-12-20): a busy problem is held back only while a lead is actually held disconnected on that account, not merely because
  // the owner was told about the disconnection this week. On day 1 the only lead is held busy and its hold is a day old, so the owner hears that the
  // provider keeps failing (a second email, which the round-2 reviewer counted as right); after that, each problem was told this week: nothing more.
  it('one lead flipping daily between a passing 401 and a 5xx for 7 days: one email per problem (reconnect on day 0, provider failing on day 1)', async () => {
    enroll('e1');
    for (let d = 0; d < 7; d++) {
      outcome.e1 = d % 2 === 0 ? { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X } : { cls: 'busy', account: ACCOUNT_X };
      for (let h = 0; h < 24; h += 6) { at(d * DAY + h * H); await pass(); }
    }
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(ownerEmails()[0].text).toContain(`reconnect ${X}`);
    expect(ownerEmails()[1].text).toContain(`${X}'s provider keeps failing`);
    // nothing else held on the account and every lead read: then it is over (a clean read)
    fake().seed(ENR, { ...rowOf('e1'), status: 'exited' });
    enroll('e9', { emailSends: [] });
    outcome.e9 = { cls: 'reply_record_unavailable' };
    at(7 * DAY + H); await pass();
    expect(holds()[`disconnected|gmail|${X}`]).toBeUndefined(); // over, and told over a week ago: nothing left to remember
  });
});

describe('an error before the reply checks keeps the hold and its clock (review minor)', () => {
  it('the lead record cannot be read on the next look: the hold, its reason and holdStartedAt stay; the claim is let go', async () => {
    enroll('e1');
    outcome.e1 = { cls: 'busy', account: ACCOUNT_X };
    await pass();
    expect(rowOf('e1')).toMatchObject({ heldReason: 'mailbox_busy', holdStartedAt: new Date(T0).toISOString() });
    (crmDb.getLeadById as jest.Mock).mockRejectedValue(new Error('dynamo down'));
    at(6 * H); await pass();
    expect(native).toHaveBeenCalledTimes(1); // the mailbox was not read in this pass
    expect(rowOf('e1')).toMatchObject({ heldReason: 'mailbox_busy', heldAt: new Date(T0).toISOString(), holdStartedAt: new Date(T0).toISOString(), heldAccount: expect.anything() });
    expect(rowOf('e1')).not.toHaveProperty('claimedAt');
    (crmDb.getLeadById as jest.Mock).mockImplementation(async (_l: string, leadId: string) => ({ leadId, email: `${leadId.slice(5)}@lead.com` }));
    for (const h of [12, 18, 24]) { at(h * H); await pass(); }
    expect(sendEmail).toHaveBeenCalledTimes(1); // the day counts from T0, not from the error
  });
});

describe('a hold that was not written notes nothing (review minor)', () => {
  it('the guard refused the hold (another server moved the row on): no note on the sequence, no email', async () => {
    enroll('e1');
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    const snooze = jest.spyOn(dripSequenceDb, 'snoozeEnrollment').mockResolvedValueOnce(false);
    await pass();
    expect(snooze).toHaveBeenCalledTimes(1);
    expect(holds()).toEqual({});
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('the hold write failed: no note, no email', async () => {
    enroll('e1');
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    jest.spyOn(dripSequenceDb, 'snoozeEnrollment').mockRejectedValueOnce(new Error('throttled'));
    await pass();
    expect(holds()).toEqual({});
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

describe('review round 2', () => {
  const key = `disconnected|gmail|${X}`;
  const Y = 'b@y.com';
  const ACCOUNT_Y = { provider: 'gmail' as const, accountId: Y, label: 'your connected mailbox' };
  const claimRow = (k: string) => fake().items(ENR).find((r: any) => r.enrollmentId === `claim#mailbox-hold#u1#${k}`);
  const addSequence = (id: string, over: Record<string, any> = {}) =>
    fake().seed(SEQ, { ...fake().items(SEQ).find((r: any) => r.sequenceId === 's1'), sequenceId: id, name: id.replace('s', 'Q'), ...over });
  const aboutX = () => ownerEmails().filter((m) => m.subject.includes(X));

  it('R2-M1: a disconnection ended by a clean read on one sequence comes back on another sequence only: told after a day, not on day 7 (P7)', async () => {
    addSequence('s2');
    enroll('e1'); enroll('e2', { emailSends: [] });
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    await pass();
    expect(aboutX()).toHaveLength(1);
    fake().seed(ENR, { ...rowOf('e1'), status: 'exited' }); // the owner ended the held lead
    outcome.e2 = { cls: 'reply_record_unavailable' }; // another hold on s1: its confirm read runs and finds nobody held for the disconnection
    at(H); await pass();
    expect(holds()[key]).toMatchObject({ held: false, endedBy: 'clean_read' });
    expect(claimRow(key)).toMatchObject({ toldAt: new Date(T0).toISOString(), endedAt: new Date(T0 + H).toISOString() });
    enroll('e3', { sequenceId: 's2', nextSendAt: new Date(T0 + 12 * H).toISOString() });
    outcome.e3 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    for (const h of [12, 18]) { at(h * H); await pass(); }
    expect(aboutX()).toHaveLength(1); // within a day of the last email about it: not yet
    at(24 * H); await pass();
    expect(aboutX()).toHaveLength(2);
    expect(aboutX()[1].subject).toBe(`Your sequence "Q2" is waiting: we can't check ${X} for replies`);
    for (let h = 30; h <= 6 * 24; h += 6) { at(h * H); await pass(); }
    expect(aboutX()).toHaveLength(2); // then weekly, as any problem
  });

  it('R2-M1 control: the episode did not end (the first lead is still held); a second sequence on the mailbox is not told again that week', async () => {
    addSequence('s2');
    enroll('e1');
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    await pass();
    enroll('e3', { sequenceId: 's2', nextSendAt: new Date(T0 + 12 * H).toISOString() });
    outcome.e3 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    for (let h = 12; h <= 6 * 24; h += 6) { at(h * H); await pass(); }
    expect(aboutX()).toHaveLength(1);
    expect(claimRow(key)).not.toHaveProperty('endedAt');
  });

  it('R2-M2: a disconnection told on day 0, then the account only fails busy: the busy email comes at a day of the hold, not on day 7 (P5)', async () => {
    enroll('e1');
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    await pass();
    expect(sendEmail).toHaveBeenCalledTimes(1);
    outcome.e1 = { cls: 'busy', account: ACCOUNT_X };
    for (const h of [6, 12, 18]) { at(h * H); await pass(); }
    expect(sendEmail).toHaveBeenCalledTimes(1); // the hold is not a day old yet
    at(24 * H); await pass();
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(ownerEmails()[1].text).toContain(`${X}'s provider keeps failing`);
    for (let h = 30; h <= 6 * 24; h += 6) { at(h * H); await pass(); }
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it('R2-M2 control: while another lead is still held disconnected on that account, its provider failing too is no news (one email)', async () => {
    enroll('e1'); enroll('e2');
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    outcome.e2 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    await pass();
    outcome.e1 = { cls: 'busy', account: ACCOUNT_X };
    for (let h = 6; h <= 6 * 24; h += 6) { at(h * H); await pass(); }
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(rowOf('e2').heldReason).toBe('mailbox_disconnected');
  });

  it('R2-4: a sequence on the retry list whose problems have all ended (and were told this week) is not read again', async () => {
    enroll('e1'); enroll('e2', { emailSends: [{ provider: 'gmail', accountId: Y, messageId: 'm', threadId: 't', to: 'e2@lead.com' }] });
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    outcome.e2 = { cls: 'busy', account: ACCOUNT_Y };
    await pass(); // the disconnection is told at once
    for (const h of [6, 12, 18]) { at(h * H); await pass(); }
    sendEmail.mockRejectedValueOnce(new Error('smtp down'));
    at(24 * H); await pass(); // the busy email fails: s1 goes on the retry list
    expect(sendEmail).toHaveBeenCalledTimes(2);
    // both problems end elsewhere before the retry (as B2's reconnect hook ends them)
    await dripSequenceDb.clearMailboxHold('s1', key, 'reconnect', 'u1');
    await dripSequenceDb.clearMailboxHold('s1', `busy|gmail|${Y}`, 'reconnect', 'u1');
    expect(holds()).toEqual({ [key]: expect.objectContaining({ held: false, endedBy: 'reconnect' }) });
    const read = jest.spyOn(dripSequenceDb, 'listActiveEnrollmentsForHoldCheck');
    at(25 * H); await pass();
    expect(read).not.toHaveBeenCalled();
    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it('R2-4: the confirm reads stop at the pass\'s minute; the sequences left are read and told in the next pass', async () => {
    addSequence('s2');
    enroll('e1'); enroll('e2', { sequenceId: 's2', emailSends: [{ provider: 'gmail', accountId: Y, messageId: 'm', threadId: 't', to: 'e2@lead.com' }] });
    outcome.e1 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_X };
    outcome.e2 = { cls: 'disconnected', detail: 'revoked', account: ACCOUNT_Y };
    const real = dripSequenceDb.listActiveEnrollmentsForHoldCheck;
    const read = jest.spyOn(dripSequenceDb, 'listActiveEnrollmentsForHoldCheck').mockImplementationOnce(async (...args) => {
      jest.setSystemTime(Date.now() + 61_000); // the first read takes the whole minute
      return real(...args);
    });
    await pass();
    expect(read).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const first = ownerEmails()[0].subject;
    expect(first).toMatch(/^Your sequence "Q[12]" is waiting/);
    at(2 * 60_000); await pass(); // no lead is due: the sequence left over is looked at from the retry list
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(ownerEmails()[1].subject).toMatch(/^Your sequence "Q[12]" is waiting/);
    expect(ownerEmails()[1].subject).not.toBe(first);
  });

  describe('R2-5: a good LinkedIn read ends that account\'s problems', () => {
    const LI = 'li-acc-1';
    const liKey = `busy|linkedin|${LI}`;
    const heldBusyThenTold = async () => {
      enroll('e1', { linkedInAccountId: LI, emailSends: [] });
      outcome.e1 = new LinkedInReplyUnreadableError('LinkedIn is not accepting requests from this account for now', true, 6 * H, { accountId: LI });
      for (let h = 0; h <= 24; h += 6) { at(h * H); await pass(); }
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(holds()[liKey]).toMatchObject({ held: true });
      outcome.e1 = null;
    };

    it('the next LinkedIn read of a lead on that account succeeds: the problem is over (good_read), not left held for the week', async () => {
      addSequence('s1', { exitConditions: { onEmailEngagement: ['replied'], onUnsubscribe: true, onLinkedInReply: true } });
      await heldBusyThenTold();
      at(30 * H); await pass();
      expect(linkedInRead).toHaveBeenCalled();
      expect(holds()[liKey]).toMatchObject({ held: false, endedBy: 'good_read' });
      expect(rowOf('e1')).not.toHaveProperty('heldReason');
    });

    it('control: a sequence that does not read LinkedIn replies proves nothing about the account; the problem stays', async () => {
      await heldBusyThenTold();
      at(30 * H); await pass();
      expect(linkedInRead).not.toHaveBeenCalled();
      expect(holds()[liKey]).toMatchObject({ held: true });
    });

    it('a read that fails proves nothing either (the stand-in reports no read)', async () => {
      addSequence('s1', { exitConditions: { onEmailEngagement: ['replied'], onUnsubscribe: true, onLinkedInReply: true } });
      await heldBusyThenTold();
      linkedInRead.mockResolvedValue(null); // read nothing, told of no account
      at(30 * H); await pass();
      expect(holds()[liKey]).toMatchObject({ held: true });
    });
  });
});
