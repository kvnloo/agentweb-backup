/**
 * A drip sequence's send window: the weekdays and local hours its email steps may go out in, and whose clock they are read on.
 *
 * Pure (no I/O, no AWS): shared by the sequence routes, the MCP / Emma tool, the read summaries and the drip worker. The time math itself is
 * dripSendWindow.ts (ENG-2536); this module owns the stored shape, its validation, and the worker's decision for one lead.
 *
 * Stored on the sequence as `sendWindow`. Absent (every sequence made before it, and any new one made without it) means no window: email steps go out at
 * any hour as soon as they are due, unpaced, which is right for onboarding and conversion mail. Input comes from any
 * authenticated caller or a model, so it is validated strictly and copied into a fresh object field by field (nothing else from the input is kept).
 */

import { isValidTimezone, localParts, localToUtc, nextAllowedSendAt, type SendWindow } from './dripSendWindow';
import { usAbbreviationZone, usStateZone } from './leadUsTimezone';

export type SendWindowTimezoneMode = 'recipient' | 'sequence';

export interface SequenceSendWindow {
  /** Allowed local weekdays, 0 = Sunday .. 6 = Saturday; sorted, unique, at least one. */
  days: number[];
  /** Local hour the window opens (0-23), inclusive. */
  startHour: number;
  /** Local hour the window closes (1-24), exclusive. Always after startHour: a window does not run past midnight. */
  endHour: number;
  /** IANA zone: the sequence's own zone, and the fallback for a lead whose zone is unknown. */
  timezone: string;
  /** 'recipient': the lead's own zone when it is known and valid, else `timezone`. 'sequence': always `timezone`. */
  timezoneMode: SendWindowTimezoneMode;
}

export const DEFAULT_SEND_WINDOW_TIMEZONE = 'America/New_York';
const DEFAULT_DAYS = [1, 2, 3, 4, 5];

/**
 * "Business hours": Monday to Friday, 9:00 to 17:00 in the lead's own zone. Not applied to new sequences by itself (they have no window unless one is
 * set); it is the preset the portal offers, the window a stored value that does not validate falls back to, and what the tools suggest for cold outreach.
 */
export function defaultSendWindow(timezone?: unknown): SequenceSendWindow {
  return {
    days: [...DEFAULT_DAYS],
    startHour: 9,
    endHour: 17,
    timezone: canonicalTimezone(timezone) ?? DEFAULT_SEND_WINDOW_TIMEZONE,
    timezoneMode: 'recipient',
  };
}

const TZ_SHAPE = /^[A-Za-z0-9_+\-/]{1,64}$/;

let knownZones: Map<string, string> | null = null;
function zoneByLowerName(lower: string): string | undefined {
  if (!knownZones) {
    knownZones = new Map();
    try { for (const z of (Intl as any).supportedValuesOf?.('timeZone') ?? []) knownZones.set(String(z).toLowerCase(), String(z)); } catch { /* older runtime: case is kept as given */ }
  }
  return knownZones.get(lower);
}

/**
 * The zone as the person chose it, trimmed, or null when it is not a zone Intl knows. Only its case is fixed, and only when Intl lists that name
 * ('america/new_york' → 'America/New_York'). A valid name Intl does not list is kept exactly as given, never renamed: 'Asia/Kolkata' stays 'Asia/Kolkata'
 * although this ICU calls it 'Asia/Calcutta'. The time math uses computeZone (Intl's own name), so its caches stay small whatever spellings arrive.
 */
export function canonicalTimezone(tz: unknown): string | null {
  if (typeof tz !== 'string') return null;
  const t = tz.trim();
  if (!TZ_SHAPE.test(t) || !isValidTimezone(t)) return null;
  return zoneByLowerName(t.toLowerCase()) ?? t;
}

/**
 * A LEAD's zone must name a place ('America/Chicago', 'Europe/London'). Abbreviations are refused: our own enrichment writes 'PST', 'EST', 'GMT' into
 * time_zone, and ICU reads them wrongly for this purpose ('CST' is Chicago, not China; 'EST' is Panama, with no summer time; 'IST' is India, not Ireland
 * or Israel; 'GMT' has no British summer time). So are UTC and Etc/ offsets. Same rule as the hot-lead calling hours (hotLeadCallConfig.normalizeTimezone).
 * A refused value means the lead's zone is unknown: the sequence's own zone is used.
 */
const PLACE_ZONE = /^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+$/;
export function leadPlaceTimezone(tz: unknown): string | null {
  if (typeof tz !== 'string') return null;
  const t = tz.trim();
  if (!PLACE_ZONE.test(t) || /^etc\//i.test(t)) return null;
  return canonicalTimezone(t);
}

// Intl's own name for a zone the time math runs in: every spelling and alias of one zone is one cache key in dripSendWindow's formatters.
const computeNames = new Map<string, string>();
function computeZone(tz: string): string {
  let name = computeNames.get(tz);
  if (name === undefined) {
    try { name = new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone || tz; } catch { name = tz; }
    if (computeNames.size > 2000) computeNames.clear(); // values come from lead fields: never let this map grow without bound
    computeNames.set(tz, name);
  }
  return name;
}

const DAY_NAMES: Record<string, number> = {
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
};
export const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

export type SendWindowParse = { ok: true; value: SequenceSendWindow } | { ok: false; error: string };

const isInt = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

/**
 * Validates a window from an untrusted caller. Field names are given so the API (camelCase) and the tool (snake_case) share one rule.
 * `dayNames`: the tool also accepts 'mon', 'Monday', ... (a model writes those); the API takes numbers only.
 * `timezoneDefault`: used when the input gives no timezone (an update that only changes hours, say, keeps the stored zone).
 */
function parseWith(
  raw: unknown,
  keys: { days: string; start: string; end: string; tz: string; mode: string },
  opts: { dayNames: boolean; timezoneDefault?: string; modeDefault?: SendWindowTimezoneMode; label?: string; current?: SequenceSendWindow | null },
): SendWindowParse {
  const label = opts.label ?? '';
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: `${label || 'send window'} must be an object` };
  const r = raw as Record<string, unknown>;
  const own = (k: string): unknown => (Object.prototype.hasOwnProperty.call(r, k) ? r[k] : undefined);
  // Field names as the caller wrote them, for the error messages.
  const f = Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, `${label ? `${label}.` : ''}${v}`])) as typeof keys;

  // An update may change one part: a field left out keeps the stored window's value (when there is one).
  const cur = opts.current ?? null;
  const rawDays = own(keys.days) ?? cur?.days;
  if (!Array.isArray(rawDays) || rawDays.length === 0 || rawDays.length > 7) {
    return { ok: false, error: `${f.days} must list 1 to 7 weekdays (0 = Sunday .. 6 = Saturday)` };
  }
  const days = new Set<number>();
  for (const d of rawDays) {
    if (isInt(d, 0, 6)) { days.add(d); continue; }
    if (opts.dayNames && typeof d === 'string' && Object.prototype.hasOwnProperty.call(DAY_NAMES, d.trim().toLowerCase())) { days.add(DAY_NAMES[d.trim().toLowerCase()]); continue; }
    return { ok: false, error: `${f.days} has ${JSON.stringify(d)?.slice(0, 20) ?? 'a value'} which is not a weekday (0 = Sunday .. 6 = Saturday${opts.dayNames ? ', or a day name' : ''})` };
  }

  const startHour = own(keys.start) ?? cur?.startHour;
  const endHour = own(keys.end) ?? cur?.endHour;
  if (!isInt(startHour, 0, 23)) return { ok: false, error: `${f.start} must be a whole hour from 0 to 23` };
  if (!isInt(endHour, 1, 24)) return { ok: false, error: `${f.end} must be a whole hour from 1 to 24` };
  if (startHour >= endHour) return { ok: false, error: `${f.end} must be after ${f.start} (a window cannot run past midnight)` };

  const rawTz = own(keys.tz);
  const tzGiven = !(rawTz === undefined || rawTz === null || (typeof rawTz === 'string' && rawTz.trim() === ''));
  const timezone = tzGiven ? canonicalTimezone(rawTz) : canonicalTimezone(opts.timezoneDefault ?? cur?.timezone) ?? DEFAULT_SEND_WINDOW_TIMEZONE;
  if (!timezone) return { ok: false, error: `${f.tz} must be an IANA time zone such as America/New_York or Europe/London` };

  const rawMode = own(keys.mode);
  let timezoneMode: SendWindowTimezoneMode;
  if (rawMode === undefined || rawMode === null || rawMode === '') timezoneMode = opts.modeDefault ?? cur?.timezoneMode ?? 'recipient';
  else if (rawMode === 'recipient' || rawMode === 'sequence') timezoneMode = rawMode;
  else return { ok: false, error: `${f.mode} must be "recipient" (the lead's own time zone when known) or "sequence" (always ${f.tz})` };

  return { ok: true, value: { days: [...days].sort((a, b) => a - b), startHour, endHour, timezone, timezoneMode } };
}

/** The API shape: { days: number[], startHour, endHour, timezone, timezoneMode }. `current` (an update): fields left out keep their stored values. */
export function parseSendWindowInput(raw: unknown, current?: SequenceSendWindow | null): SendWindowParse {
  return parseWith(raw, { days: 'days', start: 'startHour', end: 'endHour', tz: 'timezone', mode: 'timezoneMode' }, { dayNames: false, current: validStored(current) });
}

/** A stored window used as the base of an update, only when it is itself valid (a corrupt one is not merged into a new value). */
function validStored(current: SequenceSendWindow | null | undefined): SequenceSendWindow | null {
  if (!current) return null;
  const r = parseWith(current, { days: 'days', start: 'startHour', end: 'endHour', tz: 'timezone', mode: 'timezoneMode' }, { dayNames: false });
  return r.ok ? r.value : null;
}

/**
 * The tool shape (MCP / Emma): { days: (number | day name)[], start_hour, end_hour, timezone, timezone_mode }. Returns the API shape. `current` (an update):
 * every field the model leaves out keeps its stored value (so { start_hour: 8 } moves only the opening hour).
 */
export function parseSendWindowToolInput(raw: unknown, current?: SequenceSendWindow | null): SendWindowParse {
  let value = raw;
  if (typeof value === 'string' && value.trim().startsWith('{')) {
    try { value = JSON.parse(value); } catch { return { ok: false, error: 'send_window must be an object' }; } // model clients sometimes send JSON text
  }
  return parseWith(value, { days: 'days', start: 'start_hour', end: 'end_hour', tz: 'timezone', mode: 'timezone_mode' }, { dayNames: true, label: 'send_window', current: validStored(current) });
}

/**
 * The window the worker applies for a stored value. Absent → null (no window: unchanged behaviour). A stored value that does not validate (written by
 * hand, or by an older build) never fails open into sending at any hour: it becomes the default window, in its own zone when that one is valid.
 */
export function effectiveSendWindow(stored: unknown): { window: SequenceSendWindow | null; corrupt: boolean } {
  if (stored === undefined || stored === null) return { window: null, corrupt: false };
  const parsed = parseSendWindowInput(stored);
  if (parsed.ok) return { window: parsed.value, corrupt: false };
  const tz = stored && typeof stored === 'object' ? (stored as { timezone?: unknown }).timezone : undefined;
  return { window: defaultSendWindow(tz), corrupt: true };
}

/**
 * The lead's own zone, or null when it is unknown (the sequence's zone is then used). In order:
 * 1. a place name in `timezone` / `timeZone` on the lead, or a `timezone` / `time_zone` / `timeZone` custom field (leadPlaceTimezone);
 * 2. a US abbreviation there ('EST', 'PT', ...) for a lead known to be in the US (leadUsTimezone.usAbbreviationZone; Arizona's Mountain time is Phoenix);
 * 3. the lead's US state, when the whole state keeps one zone (usStateZone).
 * Any other abbreviation ('GMT', 'IST', or 'CST' for a lead outside the US) counts as unknown.
 */
export function recipientTimezoneOf(lead: any): string | null {
  const cf = lead?.customFields && typeof lead.customFields === 'object' ? lead.customFields : {};
  const values = [lead?.timezone, lead?.timeZone, cf.timezone, cf.time_zone, cf.timeZone];
  for (const v of values) {
    const tz = leadPlaceTimezone(v);
    if (tz) return tz;
  }
  for (const v of values) {
    const tz = usAbbreviationZone(v, lead);
    if (tz) return tz;
  }
  return usStateZone(lead);
}

export interface WindowDecision {
  /** True when `at` is inside the window for this lead. */
  inside: boolean;
  /** The earliest instant >= at inside the window (equal to `at` when inside). */
  nextAt: Date;
  /** The zone the window was read in. */
  timezone: string;
}

/** Whether `at` is inside the window for this lead, and when it next opens. Never throws (an impossible input falls back to the default window). */
export function sendWindowDecision(window: SequenceSendWindow, lead: unknown, at: Date): WindowDecision {
  const recipientTz = window.timezoneMode === 'recipient' ? recipientTimezoneOf(lead) : null;
  const run = (w: SequenceSendWindow) => nextAllowedSendAt({
    dueAt: at,
    recipientTimezone: recipientTz === null ? null : computeZone(recipientTz),
    window: { days: w.days, startHour: w.startHour, endHour: w.endHour } satisfies SendWindow,
    fallbackTimezone: computeZone(w.timezone),
  });
  let r = run(window);
  if (!r.ok) r = run(defaultSendWindow(window.timezone));
  if (!r.ok) return { inside: true, nextAt: at, timezone: 'UTC' }; // unreachable: the default window always resolves
  return { inside: r.sendAt.getTime() === at.getTime(), nextAt: r.sendAt, timezone: r.timezone };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The instant `offsetMs` of WINDOW time after `start` for this lead: time outside the window does not count. Used to give the k-th enrollment waiting
 * for one mailbox a wake time k slots ahead, so a backlog that outlasts today's window carries over to the next openings instead of waking at once.
 * Whole weeks are skipped arithmetically; a DST change inside a skipped week can shift the result by an hour (a wake time only: the gates decide).
 */
export function addWindowTime(window: SequenceSendWindow, lead: unknown, start: Date, offsetMs: number): Date {
  let t = sendWindowDecision(window, lead, start);
  let remaining = Math.max(0, offsetMs);
  const perWeek = windowLengthMs(window) * window.days.length;
  for (let i = 0; i < 16; i++) {
    if (perWeek > 0 && remaining >= perWeek) {
      const weeks = Math.floor(remaining / perWeek);
      remaining -= weeks * perWeek;
      t = sendWindowDecision(window, lead, new Date(t.nextAt.getTime() + weeks * 7 * DAY_MS));
    }
    const at = t.nextAt.getTime();
    const l = localParts(at, t.timezone);
    const close = localToUtc(l.year, l.month, l.day, window.endHour, t.timezone); // end hour 24: Date.UTC rolls it to the next midnight
    if (!(close > at) || at + remaining < close) return new Date(at + remaining);
    remaining -= close - at;
    t = sendWindowDecision(window, lead, new Date(close));
  }
  return t.nextAt;
}

/** The window length in milliseconds on one day (nominal: a DST day is not shortened). */
export function windowLengthMs(window: Pick<SequenceSendWindow, 'startHour' | 'endHour'>): number {
  return (window.endHour - window.startHour) * 60 * 60 * 1000;
}

const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;

/** One line a person (or Emma) can read: "Mon–Fri, 09:00–17:00, in each lead's own time zone (America/New_York when unknown)". */
export function describeSendWindow(window: SequenceSendWindow | null | undefined): string {
  if (!window) return 'No send window: email steps go out at any hour, as soon as they are due.';
  const d = window.days;
  const contiguous = d.length > 1 && d.every((x, i) => i === 0 || x === d[i - 1] + 1);
  const days = d.length === 7 ? 'Every day' : contiguous ? `${DAY_LABELS[d[0]]}–${DAY_LABELS[d[d.length - 1]]}` : d.map((x) => DAY_LABELS[x]).join(', ');
  const zone = window.timezoneMode === 'recipient' ? `in each lead's own time zone (${window.timezone} when unknown)` : `${window.timezone} time`;
  return `${days}, ${hh(window.startHour)}–${hh(window.endHour)}, ${zone}.`;
}

/** The tool / read shape (snake_case) of a stored window. */
export function sendWindowForTool(window: SequenceSendWindow | null | undefined): Record<string, unknown> | null {
  if (!window) return null;
  return {
    days: [...window.days],
    day_names: window.days.map((x) => DAY_LABELS[x]),
    start_hour: window.startHour,
    end_hour: window.endHour,
    timezone: window.timezone,
    timezone_mode: window.timezoneMode,
    summary: describeSendWindow(window),
  };
}
