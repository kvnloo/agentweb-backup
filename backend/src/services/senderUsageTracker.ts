/**
 * Per-sender daily send-volume tracker (ENG-265).
 *
 * Distinct from apolloQuota.ts/enrichSoQuota.ts (API-cost caps) — this guards
 * against silently over-sending cold email out of one inbox/domain, a
 * deliverability/reputation risk rather than a cost risk. Same lazy
 * day-rollover, race-safe-increment shape as those trackers, and reuses the
 * existing AW-Configs table rather than provisioning a new one.
 *
 * reserveSend() atomically checks the limit AND consumes one send in a single
 * operation — not a separate check-then-record pair, which would let N
 * concurrent sends all pass the check before any of them records, exceeding
 * the cap by up to N-1 sends. releaseSend() undoes a reservation when the
 * provider call definitively fails afterwards, so quota is still only
 * consumed by a send that actually went out — same end intent as
 * Apollo/enrich.so's "quota only consumed on success," just made atomic
 * instead of split across two round-trips.
 *
 * Kept free of AWS imports so unit tests for the reserve/release logic don't
 * need to mock aws-sdk — the DynamoDB wiring lives in
 * senderUsageTrackerFactory.ts, mirroring how apolloServiceFactory.ts wires
 * apolloQuota.ts.
 */

export interface SenderUsageRow {
  date: string;
  sentCount: number;
}

/**
 * ENG-3401: the message never suggests switching to another sender (a limit is the customer's own pacing decision for that mailbox; a paused
 * mailbox, limit 0, is a stop, and an agent told "try another sender" moved the send to a mailbox nobody chose). `mailbox` names it when known.
 */
export function senderLimitMessage(limit: number, mailbox?: string): string {
  const who = mailbox ? mailbox : 'this sender';
  return limit === 0
    ? `Not sent: sending from ${who} is paused (its daily limit is 0 in the sender settings). Nothing more is sent from it until the limit is raised; do not switch to another sender to get around it.`
    : `Not sent: ${who} has reached its daily sending limit (${limit} a day). It resets at midnight UTC; do not switch to another sender to get around it.`;
}

export class SenderDailyLimitExceededError extends Error {
  constructor(public senderId: string, public limit: number, mailbox?: string) {
    super(senderLimitMessage(limit, mailbox));
    this.name = 'SenderDailyLimitExceededError';
  }
}

/**
 * ENG-3401: the mailbox's daily limit could not be checked (sender settings unreadable or not a whole number, the sender no longer in the
 * settings, the counter failing), so nothing was sent. A SUBCLASS of the limit error on purpose: every caller that already stops on the limit
 * (the drip worker, group sends, Emma's sender tools, the CRM routes) stops on this too, instead of treating it as one failed recipient and
 * moving on to the next. The drip worker tells the two apart to back off briefly instead of until midnight.
 */
export class SenderLimitUnverifiedError extends SenderDailyLimitExceededError {
  constructor(senderId: string, public detail: string) {
    super(senderId, 0);
    this.message = `Not sent: could not check this mailbox's daily sending limit (${detail}), so nothing was sent. Try again shortly; do not switch to another sender to get around it.`;
    this.name = 'SenderLimitUnverifiedError';
  }
}

export interface SenderUsageTracker {
  /**
   * Atomically checks the limit and reserves one send. Returns the UTC date (YYYY-MM-DD) the
   * reservation was recorded against — pass it back into releaseSend so a UTC-midnight rollover
   * between reserve and release can't decrement the new day's count instead of the reserved one.
   * Throws SenderDailyLimitExceededError if already at/over limit.
   */
  reserveSend(userId: string, senderId: string, limit: number): Promise<string>;
  /** Undoes a reservation — call only when the provider call definitively failed after a successful reserveSend. `reservedDate` must be the value reserveSend returned. */
  releaseSend(userId: string, senderId: string, reservedDate: string): Promise<void>;
  getUsage(userId: string, senderId: string): Promise<SenderUsageRow>;
}

export function todayUtc(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function senderUsageConfigId(senderId: string): string {
  return `senderUsage:${senderId}`;
}

// ─── Warmup ramp (ENG-265) ────────────────────────────────────────────────────
//
// Conservative default schedule for a sender that opted into warmup: day 1-3
// caps at 10/day, day 4-7 at 20, day 8-14 at 35, day 15+ uses the sender's own
// dailyLimit (or 50 if unset). Matches the volume Baldwin — the customer who
// requested this feature — described as their own target cadence.
const WARMUP_RAMP: Array<{ throughDay: number; limit: number }> = [
  { throughDay: 3, limit: 10 },
  { throughDay: 7, limit: 20 },
  { throughDay: 14, limit: 35 },
];
export const DEFAULT_POST_WARMUP_DAILY_LIMIT = 50;

/**
 * Today's effective send cap for a sender, or null if the sender has no cap
 * configured at all (legacy behavior — unlimited, unchanged for senders that
 * never opted into dailyLimit/warmupStartedAt).
 */
export function effectiveDailyLimit(
  sender: { dailyLimit?: number; warmupStartedAt?: string },
  now: Date = new Date(),
): number | null {
  if (!sender.warmupStartedAt) {
    return sender.dailyLimit ?? null;
  }
  const start = new Date(sender.warmupStartedAt);
  const dayNumber = Math.max(1, Math.floor((now.getTime() - start.getTime()) / (24 * 60 * 60 * 1000)) + 1);
  const step = WARMUP_RAMP.find((s) => dayNumber <= s.throughDay);
  if (step) {
    // A configured dailyLimit is a hard cap, not just a post-warmup default — the ramp
    // must never exceed it (e.g. dailyLimit: 5 should stay 5/day even on ramp day 1-3,
    // where the step would otherwise offer 10/day).
    return sender.dailyLimit != null ? Math.min(step.limit, sender.dailyLimit) : step.limit;
  }
  return sender.dailyLimit ?? DEFAULT_POST_WARMUP_DAILY_LIMIT;
}

// ─── In-memory implementation (tests / small deployments) ───────────────────

export class InMemorySenderUsageTracker implements SenderUsageTracker {
  _now: () => Date;
  private store = new Map<string, SenderUsageRow>();

  constructor(opts: { now?: () => Date } = {}) {
    this._now = opts.now ?? (() => new Date());
  }

  private getOrInit(userId: string, senderId: string): SenderUsageRow {
    const today = todayUtc(this._now());
    const key = `${userId}:${senderId}`;
    const existing = this.store.get(key);
    if (existing && existing.date === today) return existing;
    const fresh: SenderUsageRow = { date: today, sentCount: 0 };
    this.store.set(key, fresh);
    return fresh;
  }

  async reserveSend(userId: string, senderId: string, limit: number): Promise<string> {
    const row = this.getOrInit(userId, senderId);
    if (row.sentCount >= limit) {
      throw new SenderDailyLimitExceededError(senderId, limit);
    }
    row.sentCount += 1;
    return row.date;
  }

  async releaseSend(userId: string, senderId: string, reservedDate: string): Promise<void> {
    const row = this.store.get(`${userId}:${senderId}`);
    if (row && row.date === reservedDate && row.sentCount > 0) {
      row.sentCount -= 1;
    }
  }

  async getUsage(userId: string, senderId: string): Promise<SenderUsageRow> {
    return { ...this.getOrInit(userId, senderId) };
  }
}

// ─── DynamoDB implementation (AW-Configs, deps injected) ────────────────────

export class DynamoSenderUsageTracker implements SenderUsageTracker {
  constructor(
    private deps: {
      readUsage(userId: string, senderId: string): Promise<SenderUsageRow | null>;
      /** Atomic: increments sentCount only if today's row is under limit (or creates it at 1). Throws SenderDailyLimitExceededError otherwise. */
      reserveUsage(userId: string, senderId: string, today: string, limit: number): Promise<void>;
      releaseUsage(userId: string, senderId: string, today: string): Promise<void>;
    },
    private now: () => Date = () => new Date(),
  ) {}

  private async getOrZero(userId: string, senderId: string): Promise<SenderUsageRow> {
    const today = todayUtc(this.now());
    const row = await this.deps.readUsage(userId, senderId);
    if (!row || row.date !== today) {
      return { date: today, sentCount: 0 };
    }
    return row;
  }

  async reserveSend(userId: string, senderId: string, limit: number): Promise<string> {
    const today = todayUtc(this.now());
    await this.deps.reserveUsage(userId, senderId, today, limit);
    return today;
  }

  async releaseSend(userId: string, senderId: string, reservedDate: string): Promise<void> {
    await this.deps.releaseUsage(userId, senderId, reservedDate);
  }

  async getUsage(userId: string, senderId: string): Promise<SenderUsageRow> {
    return this.getOrZero(userId, senderId);
  }
}
