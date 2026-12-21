/**
 * Send window + per-mailbox pacing in the drip worker (Keensight: 103 enrollments overdue since Dec 18 must trickle, not burst, and only in hours).
 *
 * A sequence WITHOUT a window (every older one) is unchanged: sends whenever due, never touches the pacing row. With one: a step due outside the window
 * waits for its next opening (no daily slot, no pacing slot, the hold reason kept); inside, a mailbox sends one email per slot, shared by every sequence
 * that uses it and by every server.
 */

import { processDueEnrollments } from '../services/dripSequenceWorker';
import { SenderDailyLimitExceededError } from '../services/senderUsageTracker';
import { OutreachPausedError } from '../services/outreachPause';
import { setPacingStoreForTests, type PacingStore } from '../services/dripSendPacing';

jest.mock('../services/outreachStop', () => ({ isEnrollmentStopped: async () => false }));
const mockAssertOutreachNotPaused = jest.fn(async (..._a: any[]) => undefined);
jest.mock('../services/outreachPause', () => ({
  ...jest.requireActual('../services/outreachPause'),
  assertOutreachNotPaused: (...a: any[]) => mockAssertOutreachNotPaused(...a),
  outreachPauseRefusal: jest.fn(async () => null),
}));
jest.mock('../services/dripSequenceDb', () => ({
  dripSequenceDb: {
    getAllDueEnrollments: jest.fn(),
    getSequence: jest.fn(),
    exitEnrollment: jest.fn(),
    completeEnrollment: jest.fn(),
    advanceEnrollment: jest.fn(),
    snoozeEnrollment: jest.fn(),
    claimEnrollment: jest.fn(),
    releaseEnrollmentClaim: jest.fn(),
    renewEnrollmentClaim: jest.fn(),
    noteSenderRefusal: jest.fn(),
    claimSenderRefusalEmail: jest.fn(),
    markSenderRefusalsTold: jest.fn(),
    clearSenderRefusal: jest.fn(),
  },
}));
jest.mock('../services/emailService', () => ({ emailService: { sendEmail: jest.fn() } }));
jest.mock('../services/linkedInOutreachService', () => ({
  linkedInOutreachService: { sendMessage: jest.fn(), resolveAccountId: jest.fn(), resolveProviderId: jest.fn(), getMessagesWithContact: jest.fn() },
}));
jest.mock('../services/db', () => ({
  crmDb: { getLeadById: jest.fn(), findAllLeadsByEmail: async () => [] },
  userDb: { getUserById: jest.fn() },
}));
jest.mock('../services/emailEventsDb', () => ({ emailEventsDb: { getEventsByEmailDomainAndLeadEmail: jest.fn() } }));
jest.mock('../services/settingsService', () => ({ settingsService: { getSetting: jest.fn() } }));
jest.mock('../utils/emailVariables', () => ({
  substituteVariables: jest.fn((s: string) => s),
  injectUnsubscribeUrl: jest.fn((s: string) => s),
  rewriteS3ImageUrls: jest.fn((s: string) => s),
  normalizeYoutubeUrls: jest.fn((s: string) => s),
  unsupportedVariablesInStep: jest.requireActual('../utils/emailVariables').unsupportedVariablesInStep,
}));
const mockSendAsSender = jest.fn();
jest.mock('../services/sendAsSender', () => {
  const actual = jest.requireActual('../services/senderUsageTracker');
  return { sendAsSender: (...args: any[]) => mockSendAsSender(...args), SenderDailyLimitExceededError: actual.SenderDailyLimitExceededError };
});

import { dripSequenceDb } from '../services/dripSequenceDb';
import { crmDb, userDb } from '../services/db';
import { settingsService } from '../services/settingsService';
import { emailEventsDb } from '../services/emailEventsDb';

const mockDb = dripSequenceDb as jest.Mocked<typeof dripSequenceDb>;
const MIN = 60e3;
const HOUR = 60 * MIN;

/** DynamoDB-like pacing rows; `interleave` runs once between a claim's read and write (another server taking the slot). */
function memoryStore() {
  const rows = new Map<string, number>();
  let interleave: (() => void) | null = null;
  const reads: string[] = [];
  const store: PacingStore = {
    async read(u, k) { reads.push(`${u}|${k}`); return rows.get(`${u}|${k}`) ?? null; },
    async swap(u, k, expected, next) {
      if (interleave) { const f = interleave; interleave = null; f(); }
      if ((rows.get(`${u}|${k}`) ?? null) !== expected) return false;
      rows.set(`${u}|${k}`, next);
      return true;
    },
  };
  return { store, rows, reads, setInterleave: (f: () => void) => { interleave = f; } };
}
let pacing: ReturnType<typeof memoryStore>;
let restoreStore: PacingStore;

const NY_WINDOW = { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 17, timezone: 'America/New_York', timezoneMode: 'recipient' };

const enrollment = (n: number, over: Record<string, any> = {}) => ({
  enrollmentId: `enr-${n}`, sequenceId: 'seq-1', leadId: `lead-${n}`, listId: 'list-1', leadEmail: `p${n}@prospect.io`, userId: 'user-1',
  currentStep: 0, status: 'active', enrolledAt: '2026-01-01T00:00:00Z', nextSendAt: '2026-12-18T15:00:00Z', ...over,
});
const sequence = (over: Record<string, any> = {}) => ({
  sequenceId: 'seq-1', userId: 'user-1', name: 'Keensight', status: 'active', campaignType: 'custom', enrollmentTrigger: { type: 'manual' },
  exitConditions: { onEmailEngagement: ['replied'] }, allowUnvalidated: true,
  steps: [
    { stepId: 's1', stepNumber: 1, name: 'Opener', channel: 'email', delayDays: 0, subject: 'Hi', bodyHtml: '<p>Hi</p>' },
    { stepId: 's2', stepNumber: 2, name: 'Bump', channel: 'email', delayDays: 1, subject: 'Re', bodyHtml: '<p>Bump</p>' },
  ],
  sendWindow: NY_WINDOW, ...over,
});
const senderSetting = (dailyLimit: number | null = 16) => ({
  settingValue: JSON.stringify({
    senders: [{ id: 'g1', email: 'rep@keensight.io', fromName: 'Rep', senderType: 'gmail', connectedAccountId: 'acc-1', ...(dailyLimit === null ? {} : { dailyLimit }) }],
    defaultSenderId: 'g1',
  }),
});

function setNow(iso: string) {
  jest.useFakeTimers({ now: Date.parse(iso), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] });
}
const snoozes = () => mockDb.snoozeEnrollment.mock.calls.map((c) => ({ id: c[0], at: Date.parse(c[1] as string), mode: c[2] }));

beforeEach(() => {
  jest.clearAllMocks();
  pacing = memoryStore();
  restoreStore = setPacingStoreForTests(pacing.store);
  mockAssertOutreachNotPaused.mockResolvedValue(undefined);
  (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'user-1', email: 'owner@keensight.io' });
  (emailEventsDb.getEventsByEmailDomainAndLeadEmail as jest.Mock).mockResolvedValue([]);
  (settingsService.getSetting as jest.Mock).mockResolvedValue(senderSetting());
  (crmDb.getLeadById as jest.Mock).mockImplementation(async (_l: string, leadId: string) => ({ leadId, email: `${leadId.replace('lead-', 'p')}@prospect.io`, firstName: 'P', contactStatus: 'active' }));
  mockDb.snoozeEnrollment.mockResolvedValue(true as any);
  mockDb.claimEnrollment.mockResolvedValue(true);
  mockDb.renewEnrollmentClaim.mockResolvedValue(true);
  mockDb.advanceEnrollment.mockResolvedValue(true as any);
  mockDb.completeEnrollment.mockResolvedValue(true as any);
  mockDb.releaseEnrollmentClaim.mockResolvedValue(undefined as any);
  mockDb.getSequence.mockResolvedValue(sequence() as any);
  mockSendAsSender.mockImplementation(async () => ({ provider: 'gmail', messageId: `m-${Math.random()}`, threadId: 't' }));
});
afterEach(() => {
  setPacingStoreForTests(restoreStore);
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('a sequence without a send window (every existing sequence)', () => {
  it('sends at 3 am on a Sunday exactly as before, and never reads or writes the pacing row', async () => {
    setNow('2026-12-20T08:00:00Z'); // Sun 03:00 New York
    mockDb.getSequence.mockResolvedValue(sequence({ sendWindow: undefined }) as any);
    mockDb.getAllDueEnrollments.mockResolvedValue([1, 2, 3].map((n) => enrollment(n)) as any);
    const stats = await processDueEnrollments();
    expect(stats.sent).toBe(3);
    expect(mockSendAsSender).toHaveBeenCalledTimes(3);
    expect(pacing.reads).toHaveLength(0);
    expect(pacing.rows.size).toBe(0);
    // The next step is due a plain day later, not moved to a window.
    expect(mockDb.advanceEnrollment.mock.calls[0][2]).toBe('2026-12-21T08:00:00.000Z');
  });
});

describe('outside the window', () => {
  it('waits for the next opening (Monday 9:00 New York, within its first slot): nothing sent, no daily or pacing slot, hold kept', async () => {
    setNow('2026-12-19T15:00:00Z'); // Sat 10:00 New York
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1)] as any);
    const stats = await processDueEnrollments();
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ sent: 0, errors: 0 });
    expect(pacing.rows.size).toBe(0);
    const [s] = snoozes();
    expect(s.mode).toBe('next_only'); // only the next look moves: holds and streaks stay, as the checks that would change them did not run
    expect(s.at).toBeGreaterThanOrEqual(Date.parse('2026-12-21T14:00:00Z'));
    expect(s.at).toBeLessThan(Date.parse('2026-12-21T14:30:00Z')); // 16 a day over 8 hours: the first 30-minute slot
    expect(mockDb.snoozeEnrollment.mock.calls[0][5]).toEqual({ step: 0, claimedAt: expect.any(String) }); // only while this pass holds the row
  });

  it("uses the lead's own zone: 08:00 New York is 13:00 London, so a London lead is emailed and a New York lead waits", async () => {
    setNow('2026-12-21T13:00:00Z');
    (crmDb.getLeadById as jest.Mock).mockImplementation(async (_l: string, leadId: string) => ({ leadId, email: `${leadId.replace('lead-', 'p')}@prospect.io`, contactStatus: 'active', ...(leadId === 'lead-1' ? { timezone: 'Europe/London' } : {}) }));
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1), enrollment(2)] as any);
    await processDueEnrollments();
    expect(mockSendAsSender).toHaveBeenCalledTimes(1);
    expect(mockSendAsSender.mock.calls[0][2].to).toBe('p1@prospect.io');
    expect(snoozes().find((s) => s.id === 'enr-2')!.at).toBeGreaterThanOrEqual(Date.parse('2026-12-21T14:00:00Z'));
  });

  it('an invalid lead zone falls back to the sequence zone', async () => {
    setNow('2026-12-21T13:00:00Z'); // 08:00 New York
    (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: 'p1@prospect.io', contactStatus: 'active', timezone: 'Not/AZone' });
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1)] as any);
    await processDueEnrollments();
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(snoozes()[0].at).toBeGreaterThanOrEqual(Date.parse('2026-12-21T14:00:00Z'));
  });

  it('a stored window that does not validate is not "no window": the default window applies', async () => {
    setNow('2026-12-19T15:00:00Z'); // Saturday
    mockDb.getSequence.mockResolvedValue(sequence({ sendWindow: { days: 'all', startHour: -1 } }) as any);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1)] as any);
    await processDueEnrollments();
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(snoozes()[0].mode).toBe('next_only');
  });

  it('DST spring forward: a Sunday 2:00-6:00 window on 2027-03-14 opens at 3:00 EDT (07:00Z)', async () => {
    setNow('2027-03-14T06:30:00Z'); // 01:30 EST
    jest.spyOn(Math, 'random').mockReturnValue(0);
    mockDb.getSequence.mockResolvedValue(sequence({ sendWindow: { ...NY_WINDOW, days: [0], startHour: 2, endHour: 6 } }) as any);
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1)] as any);
    await processDueEnrollments();
    expect(new Date(snoozes()[0].at).toISOString()).toBe('2027-03-14T07:00:00.000Z');
  });

  it('a held enrollment (mailbox unreadable) keeps its hold when it waits for the window', async () => {
    setNow('2026-12-19T15:00:00Z');
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1, { heldReason: 'mailbox_unreadable', heldAt: '2026-12-18T00:00:00Z' })] as any);
    await processDueEnrollments();
    expect(snoozes()[0].mode).toBe('next_only');
    expect(mockDb.releaseEnrollmentClaim).not.toHaveBeenCalled();
  });
});

describe('inside the window: pacing', () => {
  it('Keensight case: 10 enrollments overdue since Dec 18 → ONE email now; the rest wait for later slots, none back to back', async () => {
    setNow('2026-12-21T15:00:00Z'); // Mon 10:00 New York; 16 a day over 8 hours → one every 30 minutes
    mockDb.getAllDueEnrollments.mockResolvedValue(Array.from({ length: 10 }, (_, i) => enrollment(i + 1)) as any);
    const stats = await processDueEnrollments();
    expect(stats.sent).toBe(1);
    expect(mockSendAsSender).toHaveBeenCalledTimes(1);
    const slot = pacing.rows.get('user-1|mailbox:g1')!;
    expect(slot - Date.now()).toBeGreaterThanOrEqual(24 * MIN); // 30 min ± 20%
    expect(slot - Date.now()).toBeLessThanOrEqual(36 * MIN);
    const waits = snoozes();
    expect(waits).toHaveLength(9);
    waits.forEach((w, k) => {
      expect(w.mode).toBe('next_only'); // the cheap look, before any mailbox read
      // The k-th to wait is told the k-th slot after the next free one: each wakes about once, at its turn, not all together every slot.
      expect(w.at).toBeGreaterThanOrEqual(slot + k * 30 * MIN);
      expect(w.at).toBeLessThan(slot + (k + 1) * 30 * MIN);
    });
  });

  it('a large backlog (600 on one 50-a-day mailbox) is spread over its slots: after the first pass each pass handles a few, not the whole backlog', async () => {
    (settingsService.getSetting as jest.Mock).mockResolvedValue(senderSetting(50)); // 8 h / 50 → a slot about every 9.6 minutes
    let now = Date.parse('2026-12-21T14:00:00Z'); // Mon 09:00 New York
    const N = 600;
    const due = new Map(Array.from({ length: N }, (_, i) => [`enr-${i + 1}`, { e: enrollment(i + 1), at: Date.parse('2026-12-18T15:00:00Z') }]));
    mockDb.snoozeEnrollment.mockImplementation(async (id: string, at: string) => { due.get(id)!.at = Date.parse(at); return true as any; });
    mockDb.advanceEnrollment.mockImplementation(async (id: string) => { due.delete(id); return true as any; });
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const handled: number[] = [];
    let sent = 0;
    mockSendAsSender.mockImplementation(async () => { sent++; return { provider: 'gmail', messageId: `m${sent}` }; });
    const firstDay = { handled: 0, sent: 0 };
    for (let day = 0; day < 2; day++) {
      const open = now;
      for (; now < open + 8 * HOUR; now += 5 * MIN) {
        setNow(new Date(now).toISOString());
        const batch = [...due.values()].filter((d) => d.at <= now).map((d) => d.e);
        handled.push(batch.length);
        mockDb.getAllDueEnrollments.mockResolvedValue(batch as any);
        await processDueEnrollments();
      }
      if (day === 0) Object.assign(firstDay, { handled: handled.reduce((a, b) => a + b, 0), sent });
      now = open + 24 * HOUR;
    }
    expect(handled[0]).toBe(N); // the first pass sees them all once (they were all due)
    expect(Math.max(...handled.slice(1))).toBeLessThanOrEqual(6);
    expect(firstDay.sent).toBeGreaterThanOrEqual(45); // the day's limit, near enough
    expect(sent - firstDay.sent).toBeGreaterThanOrEqual(45);
    // Wakes after the first pass: about one per send (plus a few that lost a slot), never the backlog every slot.
    const wakes = handled.slice(1).reduce((a, b) => a + b, 0);
    expect(wakes).toBeLessThanOrEqual(3 * sent);
  }, 60000);

  it('the backlog drains one slot at a time across passes (never more than one send per slot)', async () => {
    let now = Date.parse('2026-12-21T14:00:00Z');
    const due = new Map(Array.from({ length: 6 }, (_, i) => [`enr-${i + 1}`, { e: enrollment(i + 1), at: Date.parse('2026-12-18T15:00:00Z') }]));
    mockDb.snoozeEnrollment.mockImplementation(async (id: string, at: string) => { due.get(id)!.at = Date.parse(at); return true as any; });
    mockDb.advanceEnrollment.mockImplementation(async (id: string) => { due.delete(id); return true as any; });
    const sendTimes: number[] = [];
    mockSendAsSender.mockImplementation(async () => { sendTimes.push(Date.now()); return { provider: 'gmail', messageId: `m${sendTimes.length}` }; });
    for (let pass = 0; pass < 12 * 8 && due.size > 0; pass++, now += 5 * MIN) { // every 5 minutes through the 8-hour window
      setNow(new Date(now).toISOString());
      mockDb.getAllDueEnrollments.mockResolvedValue([...due.values()].filter((d) => d.at <= now).map((d) => d.e) as any);
      await processDueEnrollments();
    }
    expect(sendTimes).toHaveLength(6);
    // 30 minutes ± 20%, less at most one pass that a slot may be measured back to (when it freed between two passes).
    for (let i = 1; i < sendTimes.length; i++) expect(sendTimes[i] - sendTimes[i - 1]).toBeGreaterThanOrEqual(19 * MIN);
    expect(sendTimes.every((t) => t >= Date.parse('2026-12-21T14:00:00Z') && t < Date.parse('2026-12-21T22:00:00Z'))).toBe(true);
  });

  it('two sequences sending from one mailbox share its slots', async () => {
    setNow('2026-12-21T15:00:00Z');
    mockDb.getSequence.mockImplementation(async (id: string) => sequence({ sequenceId: id }) as any);
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1, { sequenceId: 'seq-A' }), enrollment(2, { sequenceId: 'seq-B' })] as any);
    await processDueEnrollments();
    expect(mockSendAsSender).toHaveBeenCalledTimes(1);
  });

  it('another server takes the slot between the cheap look and the send: nothing sent, an ordinary wait (the reply checks ran)', async () => {
    setNow('2026-12-21T15:00:00Z');
    pacing.setInterleave(() => pacing.rows.set('user-1|mailbox:g1', Date.now() + 30 * MIN));
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1)] as any);
    const stats = await processDueEnrollments();
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(mockDb.renewEnrollmentClaim).not.toHaveBeenCalled(); // decided before the claim renewal and the daily-limit reservation
    expect(stats).toMatchObject({ sent: 0, errors: 0 });
    const [s] = snoozes();
    expect(s.mode).toBeUndefined();
    expect(s.at).toBeGreaterThanOrEqual(Date.now() + 30 * MIN);
  });

  it('a hold about the SENDER survives that wait (sendAsSender, after the gate, is what judges it)', async () => {
    setNow('2026-12-21T15:00:00Z');
    pacing.setInterleave(() => pacing.rows.set('user-1|mailbox:g1', Date.now() + 30 * MIN));
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1, { heldReason: 'sender_not_allowed', heldAt: '2026-12-20T00:00:00Z' })] as any);
    await processDueEnrollments();
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(snoozes()[0].mode).toBe('next_only');
  });

  it('daily cap 0: no pacing slot is used, and the send path refuses it as before (until UTC midnight)', async () => {
    setNow('2026-12-21T15:00:00Z');
    (settingsService.getSetting as jest.Mock).mockResolvedValue(senderSetting(0));
    mockSendAsSender.mockRejectedValue(new SenderDailyLimitExceededError('g1', 0));
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1)] as any);
    await processDueEnrollments();
    expect(pacing.rows.size).toBe(0);
    expect(snoozes()[0].at).toBe(Date.parse('2026-12-22T00:00:00Z'));
  });

  it('a mailbox with no daily limit is paced as 50 a day (one about every 9.6 minutes)', async () => {
    setNow('2026-12-21T15:00:00Z');
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    (settingsService.getSetting as jest.Mock).mockResolvedValue(senderSetting(null));
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1), enrollment(2)] as any);
    await processDueEnrollments();
    expect(mockSendAsSender).toHaveBeenCalledTimes(1);
    expect(pacing.rows.get('user-1|mailbox:g1')! - Date.now()).toBe(Math.floor((8 * HOUR) / 50));
  });

  it('the spam-reply veto is still passed to the send', async () => {
    setNow('2026-12-21T15:00:00Z');
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1)] as any);
    await processDueEnrollments();
    expect(typeof mockSendAsSender.mock.calls[0][2].vetoBeforeDispatch).toBe('function');
  });

  it("a next step whose delay lands outside the window is scheduled for the window's next opening", async () => {
    setNow('2026-12-25T21:30:00Z'); // Fri 16:30 New York; +1 day = Saturday → Monday 9:00
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1)] as any);
    await processDueEnrollments();
    expect(mockDb.advanceEnrollment.mock.calls[0][2]).toBe('2026-12-28T14:00:00.000Z');
  });
});

describe('what comes before the window', () => {
  it('an email step that will be passed over (the lead has no usable address) does not wait for the window', async () => {
    setNow('2026-12-19T15:00:00Z'); // Sat 10:00 New York: outside
    (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: '', firstName: 'P', contactStatus: 'active' });
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1, { leadEmail: '' })] as any);
    await processDueEnrollments();
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(snoozes().filter((x) => x.mode === 'next_only')).toHaveLength(0); // no window wait: handled now, as before
    expect(pacing.reads).toHaveLength(0);
  });

  it('a paused or draft sequence is skipped as before: no window look, no wait written', async () => {
    setNow('2026-12-19T15:00:00Z');
    for (const status of ['paused', 'draft']) {
      mockDb.getSequence.mockResolvedValue(sequence({ status }) as any);
      mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1)] as any);
      await processDueEnrollments();
    }
    expect(mockDb.snoozeEnrollment).not.toHaveBeenCalled();
    expect(crmDb.getLeadById).not.toHaveBeenCalled();
    expect(mockSendAsSender).not.toHaveBeenCalled();
  });

  it('the account-wide outreach pause wins over the window (its own wait, no window look)', async () => {
    setNow('2026-12-19T15:00:00Z');
    mockAssertOutreachNotPaused.mockRejectedValue(new OutreachPausedError('sequence'));
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1)] as any);
    await processDueEnrollments();
    expect(crmDb.getLeadById).not.toHaveBeenCalled();
    const [s] = snoozes();
    expect(s.mode).toBe('keep_hold'); // the pause's own wait, unchanged
    expect(s.at - Date.now()).toBeGreaterThanOrEqual(30 * MIN); // the pause's half-hour look, not Monday's window
    expect(s.at - Date.now()).toBeLessThan(36 * MIN);
  });

  it('a window covering every hour of every day never makes a step wait, but still paces', async () => {
    setNow('2026-12-20T08:00:00Z'); // Sunday 03:00 New York
    mockDb.getSequence.mockResolvedValue(sequence({ sendWindow: { ...NY_WINDOW, days: [0, 1, 2, 3, 4, 5, 6], startHour: 0, endHour: 24 } }) as any);
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1), enrollment(2)] as any);
    await processDueEnrollments();
    expect(mockSendAsSender).toHaveBeenCalledTimes(1);
    expect(pacing.rows.get('user-1|mailbox:g1')! - Date.now()).toBeGreaterThanOrEqual(0.8 * (24 * HOUR) / 16);
  });
});
