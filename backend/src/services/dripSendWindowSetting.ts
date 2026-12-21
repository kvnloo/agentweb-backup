/**
 * A drip sequence's send window: the weekdays and local hours its email steps may go out in, and whose clock they are read on.
 *
 * Pure (no I/O, no AWS): shared by the sequence routes, the MCP / Emma tool, the read summaries and the drip worker. The time math itself is
 * dripSendWindow.ts (ENG-2536); this module owns the stored shape, its validation, and the worker's decision for one lead.
 *
 * Stored on the sequence as `sendWindow` (absent on every sequence made before it: those keep sending at any hour, unpaced). Input comes from any
 * authenticated caller or a model, so it is validated strictly and copied into a fresh object field by field (nothing else from the input is kept).
 */

import { isValidTimezone, nextAllowedSendAt, type SendWindow } from './dripSendWindow';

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

/** The window a new sequence gets when the caller does not say: Monday to Friday, 9:00 to 17:00 in the lead's own zone. */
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
 * The zone, trimmed, with its usual spelling when Intl lists it ('america/new_york' → 'America/New_York'), or null when it is not a zone Intl knows.
 * A valid name Intl does not list (an alias such as 'Asia/Kolkata', which this ICU calls 'Asia/Calcutta') is kept as given: never renamed to the alias.
 */
export function canonicalTimezone(tz: unknown): string | null {
  if (typeof tz !== 'string') return null;
  const t = tz.trim();
  if (!TZ_SHAPE.test(t) || !isValidTimezone(t)) return null;
  const listed = zoneByLowerName(t.toLowerCase());
  if (listed) return listed;
  // An alias Intl accepts but does not list ('US/Eastern', 'est5edt', 'Asia/Kolkata' on an ICU that calls it 'Asia/Calcutta'): the name Intl resolves it to,
  // so every spelling of one zone is one name (the formatter caches are keyed by it and must stay small, as lead fields come from imports and webhooks).
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: t }).resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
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
  opts: { dayNames: boolean; timezoneDefault?: string; modeDefault?: SendWindowTimezoneMode; label?: string },
): SendWindowParse {
  const label = opts.label ?? '';
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: `${label || 'send window'} must be an object` };
  const r = raw as Record<string, unknown>;
  const own = (k: string): unknown => (Object.prototype.hasOwnProperty.call(r, k) ? r[k] : undefined);
  // Field names as the caller wrote them, for the error messages.
  const f = Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, `${label ? `${label}.` : ''}${v}`])) as typeof keys;

  const rawDays = own(keys.days);
  if (!Array.isArray(rawDays) || rawDays.length === 0 || rawDays.length > 7) {
    return { ok: false, error: `${f.days} must list 1 to 7 weekdays (0 = Sunday .. 6 = Saturday)` };
  }
  const days = new Set<number>();
  for (const d of rawDays) {
    if (isInt(d, 0, 6)) { days.add(d); continue; }
    if (opts.dayNames && typeof d === 'string' && Object.prototype.hasOwnProperty.call(DAY_NAMES, d.trim().toLowerCase())) { days.add(DAY_NAMES[d.trim().toLowerCase()]); continue; }
    return { ok: false, error: `${f.days} has ${JSON.stringify(d)?.slice(0, 20) ?? 'a value'} which is not a weekday (0 = Sunday .. 6 = Saturday${opts.dayNames ? ', or a day name' : ''})` };
  }

  const startHour = own(keys.start);
  const endHour = own(keys.end);
  if (!isInt(startHour, 0, 23)) return { ok: false, error: `${f.start} must be a whole hour from 0 to 23` };
  if (!isInt(endHour, 1, 24)) return { ok: false, error: `${f.end} must be a whole hour from 1 to 24` };
  if (startHour >= endHour) return { ok: false, error: `${f.end} must be after ${f.start} (a window cannot run past midnight)` };

  const rawTz = own(keys.tz);
  const tzGiven = !(rawTz === undefined || rawTz === null || (typeof rawTz === 'string' && rawTz.trim() === ''));
  const timezone = tzGiven ? canonicalTimezone(rawTz) : canonicalTimezone(opts.timezoneDefault) ?? DEFAULT_SEND_WINDOW_TIMEZONE;
  if (!timezone) return { ok: false, error: `${f.tz} must be an IANA time zone such as America/New_York or Europe/London` };

  const rawMode = own(keys.mode);
  let timezoneMode: SendWindowTimezoneMode;
  if (rawMode === undefined || rawMode === null || rawMode === '') timezoneMode = opts.modeDefault ?? 'recipient';
  else if (rawMode === 'recipient' || rawMode === 'sequence') timezoneMode = rawMode;
  else return { ok: false, error: `${f.mode} must be "recipient" (the lead's own time zone when known) or "sequence" (always ${f.tz})` };

  return { ok: true, value: { days: [...days].sort((a, b) => a - b), startHour, endHour, timezone, timezoneMode } };
}

/** The API shape: { days: number[], startHour, endHour, timezone, timezoneMode }. */
export function parseSendWindowInput(raw: unknown, current?: SequenceSendWindow | null): SendWindowParse {
  return parseWith(raw, { days: 'days', start: 'startHour', end: 'endHour', tz: 'timezone', mode: 'timezoneMode' }, {
    dayNames: false, timezoneDefault: current?.timezone, modeDefault: current?.timezoneMode,
  });
}

/**
 * The tool shape (MCP / Emma): { days: (number | day name)[], start_hour, end_hour, timezone, timezone_mode }. Returns the API shape. `current` (an update):
 * the stored zone and mode are kept when the model leaves them out.
 */
export function parseSendWindowToolInput(raw: unknown, current?: SequenceSendWindow | null): SendWindowParse {
  let value = raw;
  if (typeof value === 'string' && value.trim().startsWith('{')) {
    try { value = JSON.parse(value); } catch { return { ok: false, error: 'send_window must be an object' }; } // model clients sometimes send JSON text
  }
  return parseWith(value, { days: 'days', start: 'start_hour', end: 'end_hour', tz: 'timezone', mode: 'timezone_mode' }, { dayNames: true, label: 'send_window', timezoneDefault: current?.timezone, modeDefault: current?.timezoneMode });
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

/** The lead's own zone, when one is recorded and valid: `timezone` / `timeZone` on the lead, or a `timezone` / `time_zone` / `timeZone` custom field. */
export function recipientTimezoneOf(lead: any): string | null {
  const cf = lead?.customFields && typeof lead.customFields === 'object' ? lead.customFields : {};
  for (const v of [lead?.timezone, lead?.timeZone, cf.timezone, cf.time_zone, cf.timeZone]) {
    const tz = canonicalTimezone(v);
    if (tz) return tz;
  }
  return null;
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
    recipientTimezone: recipientTz,
    window: { days: w.days, startHour: w.startHour, endHour: w.endHour } satisfies SendWindow,
    fallbackTimezone: w.timezone,
  });
  let r = run(window);
  if (!r.ok) r = run(defaultSendWindow(window.timezone));
  if (!r.ok) return { inside: true, nextAt: at, timezone: 'UTC' }; // unreachable: the default window always resolves
  return { inside: r.sendAt.getTime() === at.getTime(), nextAt: r.sendAt, timezone: r.timezone };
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
