/**
 * Per-mailbox pacing for drip sequences that have a send window (see dripSendWindowSetting.ts).
 *
 * Without it, a sequence switched on sends every due step in the next 5-minute worker pass, back to back, up to the mailbox's daily limit. With it,
 * one mailbox sends at most one sequence email per `gap`, where gap = the window's length / the mailbox's daily limit (with a little jitter), so a
 * day's allowance is spread over the window. A backlog (enrollments overdue for days) trickles out one slot at a time.
 *
 * The slot is shared by every sequence that sends from the mailbox and by every backend instance: it lives in one AW-Configs row per mailbox
 * (`senderPacing:<key>`, owned by the sequence owner, like the daily counter `senderUsage:<id>`), taken with a compare-and-swap. No in-memory state.
 *
 * Pacing only ever delays a send. It never consumes the daily limit (that is reserved in sendAsSender, after the slot), never bypasses the outreach
 * pause, a hold, or the limit itself, and a mailbox whose limit is 0 is not paced at all (sendAsSender refuses it, as before).
 */

import AWS from 'aws-sdk';
import { isMailboxSender, type CrmSender } from './crmSenderTypes';
import { effectiveDailyLimit, DEFAULT_POST_WARMUP_DAILY_LIMIT } from './senderUsageTracker';
import { windowLengthMs, type SequenceSendWindow } from './dripSendWindowSetting';

/** The drip worker's interval: a gap shorter than this may send more than once per pass (see claimSendSlot). */
export const WORKER_TICK_MS = 5 * 60 * 1000;
export const MIN_GAP_MS = 60 * 1000;
/** Each slot is gap × U(1 − JITTER, 1 + JITTER), so sends do not land on a fixed beat. */
export const GAP_JITTER = 0.2;
const CAS_ATTEMPTS = 4;

const same = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' && typeof b === 'string' && a.trim() !== '' && a.trim().toLowerCase() === b.trim().toLowerCase();

export interface PacingTarget {
  /** The pacing row's key: every sender entry of one mailbox shares it. */
  key: string;
  /** The mailbox's daily limit for pacing (strictest entry, warmup included), or null when none is configured. */
  dailyLimit: number | null;
  mailbox: boolean;
}

/**
 * Which mailbox a send goes out through, for pacing, and its daily limit. A Gmail/Outlook sender is the mailbox: every configured entry with the same
 * address or connected account counts (as directSendCap does for the daily counter), keyed by the smallest entry id so the key does not move when a
 * limit is edited. A Resend sender is paced per sender entry.
 */
export function pacingTarget(sender: CrmSender, senders: CrmSender[], now: Date = new Date()): PacingTarget {
  if (!isMailboxSender(sender)) {
    return { key: `sender:${sender.id}`, dailyLimit: effectiveDailyLimit(sender, now), mailbox: false };
  }
  const keys = (s: CrmSender): unknown[] => [s.email, s.connectedAccountId];
  const mailboxes = senders.filter((s) => isMailboxSender(s));
  let entries = mailboxes.filter((s) => s.id === sender.id || keys(s).some((k) => keys(sender).some((m) => same(k, m))));
  for (;;) { // entries that share an address or an account with one already found are the same mailbox
    const next = mailboxes.filter((s) => entries.includes(s) || entries.some((f) => keys(f).some((a) => keys(s).some((b) => same(a, b)))));
    if (next.length === entries.length) break;
    entries = next;
  }
  if (!entries.includes(sender)) entries = [...entries, sender];
  const ids = entries.map((s) => String(s.id ?? '')).filter(Boolean);
  const key = `mailbox:${ids.length ? ids.reduce((a, b) => (b < a ? b : a)) : String(sender.connectedAccountId ?? sender.email ?? '')}`;
  let dailyLimit: number | null = null;
  for (const s of entries) {
    const l = effectiveDailyLimit(s, now);
    if (l !== null && Number.isFinite(l) && (dailyLimit === null || l < dailyLimit)) dailyLimit = l;
  }
  return { key, dailyLimit, mailbox: true };
}

/**
 * The time between two sequence sends of one mailbox, or null when the mailbox is not paced: a limit of 0 (sendAsSender refuses the send), or a Resend
 * sender with no limit (no mailbox reputation to protect; Resend queues its own sends). A Gmail/Outlook mailbox with no limit is paced as 50 a day,
 * the default the warmup ramp ends at.
 */
export function pacingGapMs(window: Pick<SequenceSendWindow, 'startHour' | 'endHour'>, target: Pick<PacingTarget, 'dailyLimit' | 'mailbox'>): number | null {
  if (target.dailyLimit === 0) return null;
  const cap = target.dailyLimit ?? (target.mailbox ? DEFAULT_POST_WARMUP_DAILY_LIMIT : null);
  if (cap === null || !(cap > 0)) return null;
  const length = windowLengthMs(window);
  return Math.min(Math.max(Math.floor(length / cap), MIN_GAP_MS), length);
}

/** The pacing row: read consistently, and written only if it still holds what was read. */
export interface PacingStore {
  read(ownerUserId: string, key: string): Promise<number | null>;
  /** Sets nextSlotAt to `next` only if it is still `expected` (null: the row or its value does not exist). False when it changed meanwhile. */
  swap(ownerUserId: string, key: string, expected: number | null, next: number): Promise<boolean>;
}

export type SlotClaim = { ok: true; nextSlotAt: number } | { ok: false; retryAt: number };

/**
 * Takes the mailbox's next send slot, or says when it frees. Free when nextSlotAt <= now; taking it moves nextSlotAt to base + gap (jittered), where
 * base = max(nextSlotAt, now − TICK). Slots are only taken on worker passes, so a slot that freed between two passes is measured from when it freed
 * (at most one pass back), not from the pass that found it: a mailbox sends its full daily limit over the window instead of losing up to a pass per slot.
 * After idle time that credit is one pass at most, so nothing is saved up into a burst; a gap shorter than a pass takes about TICK / gap slots a pass.
 *
 * A slot further ahead than one (jittered) gap of the CURRENT limit (the limit was raised, or the window lengthened, since it was set) is brought
 * forward to now + gap, so the new pace applies from the next slot rather than after the old, longer gap.
 */
export async function claimSendSlot(
  store: PacingStore, ownerUserId: string, key: string, gapMs: number,
  now: number = Date.now(), random: () => number = Math.random,
): Promise<SlotClaim> {
  for (let i = 0; i < CAS_ATTEMPTS; i++) {
    const current = await store.read(ownerUserId, key);
    if (current !== null && current > now) {
      const latest = now + gapMs;
      if (current > now + gapMs * (1 + GAP_JITTER)) {
        await store.swap(ownerUserId, key, current, latest).catch(() => false); // best effort: whoever wins, the slot is no later than this
        return { ok: false, retryAt: latest };
      }
      return { ok: false, retryAt: current };
    }
    const base = current === null ? now : Math.max(current, now - WORKER_TICK_MS);
    const next = Math.round(base + gapMs * (1 - GAP_JITTER + 2 * GAP_JITTER * random()));
    if (await store.swap(ownerUserId, key, current, next)) return { ok: true, nextSlotAt: next };
  }
  // Lost every race: another sender of this mailbox is taking slots right now. Look again shortly; nothing was sent.
  return { ok: false, retryAt: now + MIN_GAP_MS };
}

/** When the slot frees, without taking it (a cheap look before the reply checks); null when it is free now (or never used). */
export async function peekSendSlot(store: PacingStore, ownerUserId: string, key: string, now: number = Date.now(), gapMs?: number): Promise<number | null> {
  const current = await store.read(ownerUserId, key);
  if (current === null || current <= now) return null;
  return gapMs !== undefined && current > now + gapMs * (1 + GAP_JITTER) ? now + gapMs : current; // as claimSendSlot: never later than one current gap
}

// ─── DynamoDB store (AW-Configs) ─────────────────────────────────────────────

const TABLE_PREFIX = process.env.NODE_ENV === 'production' ? '' : 'Dev-';
const CONFIGS_TABLE = `${TABLE_PREFIX}AW-Configs`;
export const pacingConfigId = (key: string) => `senderPacing:${key}`;

/** Built on first use, so importing this module makes no AWS client (the worker's unit suites never reach it). */
export function dynamoPacingStore(client?: Pick<AWS.DynamoDB.DocumentClient, 'get' | 'update'>): PacingStore {
  let db = client;
  const doc = () => (db ??= new AWS.DynamoDB.DocumentClient());
  return {
    async read(ownerUserId, key) {
      const r = await doc().get({ TableName: CONFIGS_TABLE, Key: { userId: ownerUserId, configId: pacingConfigId(key) }, ConsistentRead: true }).promise();
      const v = r.Item?.nextSlotAt;
      if (v === undefined) return null;
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      // Not a number (edited by hand, or written by something else): treated as free, and the next claim overwrites it (see swap). Never a stall.
      console.warn(`[dripSendPacing] ${pacingConfigId(key)} of ${ownerUserId} holds a nextSlotAt that is not a number; treated as free`);
      return null;
    },
    async swap(ownerUserId, key, expected, next) {
      try {
        await doc().update({
          TableName: CONFIGS_TABLE,
          Key: { userId: ownerUserId, configId: pacingConfigId(key) },
          UpdateExpression: 'SET nextSlotAt = :next, updatedAt = :at',
          // null: no value yet, or one that is not a number (read treats it as free, so it must be replaceable).
          ConditionExpression: expected === null ? 'attribute_not_exists(nextSlotAt) OR NOT attribute_type(nextSlotAt, :n)' : 'nextSlotAt = :expected',
          ExpressionAttributeValues: { ':next': next, ':at': new Date().toISOString(), ...(expected === null ? { ':n': 'N' } : { ':expected': expected }) },
        }).promise();
        return true;
      } catch (err: any) {
        if (err?.code === 'ConditionalCheckFailedException') return false;
        throw err;
      }
    },
  };
}

let store: PacingStore = dynamoPacingStore();
export function pacingStore(): PacingStore {
  return store;
}
/** Tests only: swap the store (an in-memory one), and get the previous back. */
export function setPacingStoreForTests(next: PacingStore): PacingStore {
  const prev = store;
  store = next;
  return prev;
}
