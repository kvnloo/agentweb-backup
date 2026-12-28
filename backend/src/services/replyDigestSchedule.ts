/**
 * The daily reply digest's clock (see replyDigestService.ts). Pure: no I/O, `now` always passed in.
 *
 * A digest is due at a local wall time ("09:00") on chosen local weekdays, in an IANA time zone stored as the customer gave it. Turning a wall time
 * into an instant is done per date, so daylight-saving changes are handled where they happen:
 *   - a time that does not exist that day (inside a spring-forward gap, e.g. 02:30 in New York on 2026-03-08) moves forward by the gap (03:30);
 *   - a time that occurs twice (inside a fall-back hour) uses its first occurrence.
 * The zoned conversion is the send window's own (services/dripSendWindow.ts), not a second implementation.
 */
import { isValidTimezone, localParts, localToUtc } from './dripSendWindow';

/** 0 = Sunday ... 6 = Saturday (the JavaScript Date convention). */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export interface DigestClock {
  weekdays: number[];
  /** "HH:MM", 24-hour. */
  time: string;
  timeZone: string;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** Whether this is an IANA time zone the runtime knows (as stored: never rewritten). Bounded and character-checked before Intl sees it. */
export function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64 || !/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(value)) return false;
  return isValidTimezone(value);
}

/** "HH:MM" (00:00 to 23:59) as minutes after midnight, or null. */
export function parseTime(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function isValidWeekdays(value: unknown): value is Weekday[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 7 && new Set(value).size === value.length
    && value.every((d) => Number.isInteger(d) && d >= 0 && d <= 6);
}

/** The local wall clock at an instant: date, minutes after midnight, weekday (the send window's own zoned reading, dripSendWindow.localParts). */
export function wallClock(ms: number, timeZone: string): { y: number; m: number; d: number; minutes: number; weekday: Weekday } {
  const p = localParts(ms, timeZone);
  return { y: p.year, m: p.month, d: p.day, minutes: p.hour * 60 + p.minute, weekday: p.weekday as Weekday };
}

/**
 * The instant of a local wall time on a local date, through the send window's own conversion (dripSendWindow.localToUtc, which resolves the hour): a time in a
 * spring-forward gap moves forward by the gap (02:30 -> 03:30), a time that occurs twice is its first occurrence. The minutes are added to the hour's instant:
 * zones change their offset on the hour (or, for Lord Howe's 30-minute shift, at 02:00, where the same rule still moves a time in the gap forward by the gap).
 */
export function wallTimeToInstant(y: number, m: number, d: number, minutes: number, timeZone: string): number {
  return localToUtc(y, m, d, Math.floor(minutes / 60), timeZone) + (minutes % 60) * MINUTE_MS;
}

/** The local calendar date `days` after (or before) a local date: plain date arithmetic, no zone. */
function addDays(y: number, m: number, d: number, days: number): { y: number; m: number; d: number; weekday: Weekday } {
  const t = new Date(Date.UTC(y, m - 1, d) + days * DAY_MS);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), weekday: t.getUTCDay() as Weekday };
}

/** Every scheduled instant whose local date is within `daysBack` days before to `daysAhead` days after the local date at `ms`, oldest first. */
function slotsAround(ms: number, clock: DigestClock, daysBack: number, daysAhead: number): number[] {
  const minutes = parseTime(clock.time);
  if (minutes === null || !isValidTimeZone(clock.timeZone) || !isValidWeekdays(clock.weekdays)) return [];
  const today = wallClock(ms, clock.timeZone);
  const out: number[] = [];
  for (let i = -daysBack; i <= daysAhead; i++) {
    const day = addDays(today.y, today.m, today.d, i);
    if (clock.weekdays.includes(day.weekday)) out.push(wallTimeToInstant(day.y, day.m, day.d, minutes, clock.timeZone));
  }
  return out.sort((a, b) => a - b);
}

/** The latest scheduled instant at or before `now`, within the last 8 days; null when none (or the clock is invalid). */
export function latestSlotAtOrBefore(now: number, clock: DigestClock): number | null {
  const slots = slotsAround(now, clock, 8, 1).filter((t) => t <= now);
  return slots.length ? slots[slots.length - 1] : null;
}

/** The scheduled instant before `slot`, at most 8 days earlier; null when none. */
export function previousSlotBefore(slot: number, clock: DigestClock): number | null {
  const slots = slotsAround(slot, clock, 9, 0).filter((t) => t < slot && slot - t <= 8 * DAY_MS);
  return slots.length ? slots[slots.length - 1] : null;
}

/** The first scheduled instant after `now`; null when the clock is invalid. */
export function nextSlotAfter(now: number, clock: DigestClock): number | null {
  const slots = slotsAround(now, clock, 0, 8).filter((t) => t > now);
  return slots.length ? slots[0] : null;
}

/** How late a digest may still go out after its slot (downtime catch-up). Later than this it is not sent; the next one covers its period. */
export const CATCH_UP_MS = 12 * 60 * 60 * 1000;

/**
 * The slot that is due now, or null. Only the latest slot is ever due (so downtime catches up at most one missed slot), only when it is no older than
 * CATCH_UP_MS, and never one from before the schedule was last turned on or changed (`scheduleChangedAt`): turning it on at 10:00 for a 09:00 digest
 * does not send one at once.
 */
export function dueSlot(now: number, clock: DigestClock, scheduleChangedAt?: string): number | null {
  const slot = latestSlotAtOrBefore(now, clock);
  if (slot === null || now - slot > CATCH_UP_MS) return null;
  const changed = Date.parse(scheduleChangedAt ?? '');
  if (Number.isFinite(changed) && slot < changed) return null;
  return slot;
}

/** "Dec 21, 2026, 9:00 AM" in the zone (no zone name: the caller adds it). */
export function formatLocal(ms: number, timeZone: string, withYear = false): string {
  const f = new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' as const } : {}), hour: 'numeric', minute: '2-digit', hour12: true });
  return f.format(new Date(ms)).replace(/[\u202f\u00a0]/g, ' ');
}

/** "Mon, Dec 21" in the zone. */
export function formatLocalDay(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(ms)).replace(/[\u202f\u00a0]/g, ' ');
}

export const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
