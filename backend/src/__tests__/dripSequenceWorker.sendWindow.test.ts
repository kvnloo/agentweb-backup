/**
 * Send window + per-mailbox pacing in the drip worker (Keensight: 103 enrollments overdue since Dec 18 must trickle, not burst, and only in hours).
 *
 * A sequence WITHOUT a window (every older one) is unchanged: sends whenever due, never touches the pacing row. With one: a step due outside the window
 * waits for its next opening (no daily slot, no pacing slot, the hold reason kept); inside, a mailbox sends one email per slot, shared by every sequence
 * that uses it and by every server.
 */

import { processDueEnrollments, resetSendQueueForTests } from '../services/dripSequenceWorker';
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
  resetSendQueueForTests();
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
      // The k-th to wait is told the k-th position after the next free slot (positions 90% of the 30-minute gap apart): each wakes about once, at its
      // turn, not all together every slot.
      expect(w.at).toBe(slot + k * 27 * MIN);
    });
  });

  it('a backlog read over two passes is not queued twice into the same slots: the second pass goes on after the first one\'s positions', async () => {
    setNow('2026-12-21T15:00:00Z');
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1), enrollment(2), enrollment(3)] as any);
    await processDueEnrollments();
    const slot = pacing.rows.get('user-1|mailbox:g1')!;
    expect(snoozes().map((w) => w.at)).toEqual([slot, slot + 27 * MIN]);
    mockDb.snoozeEnrollment.mockClear();
    setNow('2026-12-21T15:05:00Z');
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(4), enrollment(5), enrollment(6)] as any);
    await processDueEnrollments();
    expect(mockSendAsSender).toHaveBeenCalledTimes(1);
    expect(snoozes().map((w) => w.at)).toEqual([slot + 54 * MIN, slot + 81 * MIN, slot + 108 * MIN]);
  });

  it("what does not fit in today's slots waits for the next opening (and is queued again then), never for a slot days away", async () => {
    setNow('2026-12-21T21:00:00Z'); // Mon 16:00 New York: an hour left, a slot every 30 minutes
    mockDb.getAllDueEnrollments.mockResolvedValue(Array.from({ length: 8 }, (_, i) => enrollment(i + 1)) as any);
    await processDueEnrollments();
    expect(mockSendAsSender).toHaveBeenCalledTimes(1);
    const close = Date.parse('2026-12-21T22:00:00Z');
    const opens = Date.parse('2026-12-22T14:00:00Z'); // Tue 9:00 New York
    const waits = snoozes().map((w) => w.at);
    expect(waits).toHaveLength(7);
    const today = waits.filter((at) => at < close);
    expect(today.length).toBeGreaterThanOrEqual(1);
    expect(today.length).toBeLessThanOrEqual(2);
    for (const at of waits.filter((a) => a >= close)) {
      expect(at).toBeGreaterThanOrEqual(opens);
      expect(at).toBeLessThan(opens + 2 * HOUR); // spread over the opening's first quarter (8-hour window)
    }
  });

  it('a lead in another zone queued first does not push the in-window leads to tomorrow (Tokyo first, then 7 New York)', async () => {
    setNow('2026-12-21T15:00:00Z'); // Mon 10:00 New York = Tue 00:00 Tokyo... outside Tokyo's 9-17
    (crmDb.getLeadById as jest.Mock).mockImplementation(async (_l: string, leadId: string) => ({
      leadId, email: `${leadId.replace('lead-', 'p')}@prospect.io`, firstName: 'P', contactStatus: 'active', ...(leadId === 'lead-100' ? { timezone: 'Asia/Tokyo' } : {}),
    }));
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(100), ...Array.from({ length: 7 }, (_, i) => enrollment(i + 1))] as any);
    await processDueEnrollments();
    expect(mockSendAsSender).toHaveBeenCalledTimes(1);
    const waits = snoozes();
    expect(waits.find((w) => w.id === 'enr-100')!.at).toBe(Date.parse('2026-12-22T00:00:00Z')); // Tue 9:00 Tokyo, its own window day's first position
    const ny = waits.filter((w) => w.id !== 'enr-100').map((w) => w.at);
    expect(ny).toHaveLength(6);
    for (const at of ny) expect(at).toBeLessThan(Date.parse('2026-12-21T22:00:00Z')); // all today, before 17:00 New York
  });

  it('two sequences with different windows on one mailbox (18-21 and 9-17): the evening one queued first does not push the day one to tomorrow', async () => {
    setNow('2026-12-21T15:00:00Z'); // Mon 10:00 New York
    const day = { ...NY_WINDOW, timezoneMode: 'sequence' };
    mockDb.getSequence.mockImplementation(async (id: string) => sequence({ sequenceId: id, sendWindow: id === 'seq-B' ? { ...day, startHour: 18, endHour: 21 } : day }) as any);
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(100, { sequenceId: 'seq-B' }), ...Array.from({ length: 6 }, (_, i) => enrollment(i + 1, { sequenceId: 'seq-A' }))] as any);
    await processDueEnrollments();
    expect(mockSendAsSender).toHaveBeenCalledTimes(1);
    const waits = snoozes();
    expect(waits.find((w) => w.id === 'enr-100')!.at).toBe(Date.parse('2026-12-21T23:00:00Z')); // 18:00 New York today, its window's first position
    const a = waits.filter((w) => w.id !== 'enr-100').map((w) => w.at);
    expect(a).toHaveLength(5);
    for (const at of a) expect(at).toBeLessThan(Date.parse('2026-12-21T22:00:00Z'));
  });

  it('at its turn but the slot before ran long: it waits once for the exact moment the slot frees; missing again, it goes to the back of the queue', async () => {
    setNow('2026-12-21T15:00:00Z');
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(1), enrollment(2), enrollment(3)] as any);
    await processDueEnrollments();
    const slot = pacing.rows.get('user-1|mailbox:g1')!; // enr-2 waits for it, enr-3 for the position after
    mockDb.snoozeEnrollment.mockClear();
    setNow(new Date(slot).toISOString());
    pacing.rows.set('user-1|mailbox:g1', slot + 4 * MIN);
    mockDb.getAllDueEnrollments.mockResolvedValue([enrollment(2)] as any);
    await processDueEnrollments();
    expect(snoozes()).toEqual([{ id: 'enr-2', at: slot + 4 * MIN, mode: 'next_only' }]);
    mockDb.snoozeEnrollment.mockClear();
    setNow(new Date(slot + 4 * MIN).toISOString());
    pacing.rows.set('user-1|mailbox:g1', slot + 8 * MIN);
    await processDueEnrollments();
    expect(snoozes()).toEqual([{ id: 'enr-2', at: slot + 54 * MIN, mode: 'next_only' }]); // after enr-3's position
    expect(mockSendAsSender).toHaveBeenCalledTimes(1);
  });

  const average = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  /**
   * Passes every 5 minutes, day and night, over `days` days from Mon 2026-12-21 09:00 New York, with `n` enrollments all overdue. Returns what each
   * pass handled, the sends per day, and the worst number of times one enrollment was handled in one pass and in one day.
   */
  async function simulate(n: number, days: number, settingFor: (now: number) => unknown = () => senderSetting(50), zoneOf: (leadNumber: number) => string = () => 'all') {
    let x = n + days; // seeded, so the run is the same every time
    jest.spyOn(Math, 'random').mockImplementation(() => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32));
    const start = Date.parse('2026-12-21T14:00:00Z');
    const due = new Map(Array.from({ length: n }, (_, i) => [`enr-${i + 1}`, { e: enrollment(i + 1), at: Date.parse('2026-12-18T15:00:00Z') }]));
    let passSnoozes = new Map<string, number>();
    let dayHandled = new Map<string, number>();
    let worstInPass = 0;
    let worstInDay = 0;
    mockDb.snoozeEnrollment.mockImplementation(async (id: string, at: string) => {
      const c = (passSnoozes.get(id) ?? 0) + 1;
      passSnoozes.set(id, c);
      worstInPass = Math.max(worstInPass, c);
      expect(Date.parse(at)).toBeGreaterThan(Date.now()); // never told to wake in the past: no busy loop
      due.get(id)!.at = Date.parse(at);
      return true as any;
    });
    mockDb.advanceEnrollment.mockImplementation(async (id: string) => { due.delete(id); return true as any; });
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const sentPerDay = Array.from({ length: days }, () => 0);
    const sentByZone: Record<string, number[]> = {};
    const handled: number[] = [];
    let day = 0;
    mockSendAsSender.mockImplementation(async (_u: string, _s: unknown, msg: { to?: string }) => {
      sentPerDay[day]++;
      const zone = zoneOf(Number(/^p(\d+)@/.exec(String(msg?.to ?? ''))?.[1]));
      (sentByZone[zone] ??= Array.from({ length: days }, () => 0))[day]++;
      return { provider: 'gmail', messageId: `m${Math.random()}` };
    });
    for (let now = start; now < start + days * 24 * HOUR; now += 5 * MIN) {
      const d = Math.floor((now - start) / (24 * HOUR));
      if (d !== day) { day = d; dayHandled = new Map(); }
      setNow(new Date(now).toISOString());
      (settingsService.getSetting as jest.Mock).mockResolvedValue(settingFor(now));
      const batch = [...due.values()].filter((x) => x.at <= now).map((x) => x.e);
      handled.push(batch.length);
      for (const e of batch) {
        const c = (dayHandled.get(e.enrollmentId) ?? 0) + 1;
        dayHandled.set(e.enrollmentId, c);
        worstInDay = Math.max(worstInDay, c);
      }
      passSnoozes = new Map();
      mockDb.getAllDueEnrollments.mockResolvedValue(batch as any);
      await processDueEnrollments();
    }
    return { handled, sentPerDay, sentByZone, worstInPass, worstInDay };
  }

  it("a large backlog (600 on one 50-a-day mailbox) is spread over its slots: the day's limit is sent each day, and no enrollment wakes over and over", async () => {
    const r = await simulate(600, 5);
    expect(r.handled[0]).toBe(600); // the first pass sees them all once (they were all due)
    expect(average(r.sentPerDay)).toBeGreaterThanOrEqual(0.97 * 50);
    for (const sent of r.sentPerDay) {
      expect(sent).toBeGreaterThanOrEqual(0.9 * 50); // a day's slots move by a random 80-120% of the gap each, so one day may fit one or two fewer
      expect(sent).toBeLessThanOrEqual(51);
    }
    expect(r.worstInPass).toBe(1);
    expect(r.worstInDay).toBeLessThanOrEqual(3); // its turn today (or the next opening), plus at most a lost slot or two
    // Between the daily re-queues, a pass handles about the enrollments whose turn it is, not the backlog.
    const day1 = r.handled.slice(1, 96); // Mon 09:05 to 16:55 New York
    expect(Math.max(...day1)).toBeLessThanOrEqual(6);
  }, 120000);

  it('10,000 waiting on one mailbox: no pass handles an enrollment twice, each wakes at most a few times a day, and at least 97% of the limit is sent', async () => {
    const r = await simulate(10000, 3);
    expect(r.worstInPass).toBe(1);
    expect(r.worstInDay).toBeLessThanOrEqual(3);
    expect(average(r.sentPerDay)).toBeGreaterThanOrEqual(0.97 * 50);
    for (const sent of r.sentPerDay) expect(sent).toBeGreaterThanOrEqual(0.9 * 50);
    // About once a day each (the re-queue at the opening), never the whole backlog every pass.
    const total = r.handled.reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(3 * 10000 + 3 * 3 * 50);
  }, 300000);

  it('3,000 waiting on one mailbox: what does not fit re-queues over the opening\'s first quarter, so no later pass handles more than a small share', async () => {
    const r = await simulate(3000, 2);
    expect(r.handled[0]).toBe(3000);
    expect(Math.max(...r.handled.slice(1))).toBeLessThanOrEqual(300); // about 3000 / 24 passes in 2 hours; was ~1,500 with a 10-minute spread
    expect(r.worstInPass).toBe(1);
    expect(r.worstInDay).toBeLessThanOrEqual(3);
    expect(average(r.sentPerDay)).toBeGreaterThanOrEqual(0.97 * 50);
  }, 300000);

  it("mixed zones on one mailbox (half Tokyo, half New York, 300 over 4 days): each zone's window-day queue fills its own window, neither pushes the other's leads to tomorrow", async () => {
    // The mailbox's daily cap is shared by both zones; it is enforced in sendAsSender, which is mocked out here, so this measures the queues only.
    const tokyo = (n: number) => n % 2 === 0;
    (crmDb.getLeadById as jest.Mock).mockImplementation(async (_l: string, leadId: string) => {
      const n = Number(leadId.replace('lead-', ''));
      return { leadId, email: `p${n}@prospect.io`, firstName: 'P', contactStatus: 'active', ...(tokyo(n) ? { timezone: 'Asia/Tokyo' } : {}) };
    });
    const r = await simulate(300, 4, () => senderSetting(16), (n) => (tokyo(n) ? 'tokyo' : 'ny'));
    for (const zone of ['tokyo', 'ny']) for (const sent of r.sentByZone[zone]) expect(sent).toBeGreaterThanOrEqual(14); // each window's 16 slots a day
    expect(r.worstInPass).toBe(1);
  }, 300000);

  it("warmup: the queue follows the ramp (day 2 sends about 10, day 5 about 20), it does not keep day 2's pace", async () => {
    const ramp = { ...JSON.parse(senderSetting(null).settingValue) };
    ramp.senders[0].warmupStartedAt = '2026-12-20T14:00:00Z'; // Mon 2026-12-21 is ramp day 2 (10 a day); Thu 2026-12-24 is day 5 (20 a day)
    const r = await simulate(300, 4, () => ({ settingValue: JSON.stringify(ramp) }));
    expect(r.sentPerDay[0]).toBeGreaterThanOrEqual(9);
    expect(r.sentPerDay[0]).toBeLessThanOrEqual(11);
    expect(r.sentPerDay[3]).toBeGreaterThanOrEqual(0.97 * 20);
    expect(r.sentPerDay[3]).toBeLessThanOrEqual(21);
  }, 120000);

  it('a raised limit reaches the waiting backlog by the next day (queued at 16 a day, sent at 50 a day)', async () => {
    const raisedAt = Date.parse('2026-12-21T23:00:00Z'); // after Monday's window
    const r = await simulate(300, 2, (now) => senderSetting(now < raisedAt ? 16 : 50));
    expect(r.sentPerDay[0]).toBeLessThanOrEqual(17);
    expect(r.sentPerDay[1]).toBeGreaterThanOrEqual(0.97 * 50);
  }, 120000);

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
