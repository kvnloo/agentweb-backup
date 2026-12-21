/**
 * HubSpot activity sync: per-account settings, the operator kill switch and the per-account status (design: hubspotActivitySync.ts).
 *
 * Storage: AW-Settings rows, no new table.
 *   hubspot_activity_sync:<scope>        the account's config (scope = org:<orgId> or user:<userId>, as outreachStopStore.scopeOf). Absent = OFF.
 *   hubspot_activity_status:<scope>      what happened last (times, outcome codes). Informational, last writer wins, never PII.
 *   hubspot_activity_sync_kill_switch    "on" stops every write to HubSpot by this feature, for every account. Unreadable = on (fail closed).
 *
 * Everything an admin sends is untrusted: property names, templates and the time zone are checked here, before they are stored.
 */
import { settingsService } from './settingsService';

export const CONFIG_PREFIX = 'hubspot_activity_sync:';
export const STATUS_PREFIX = 'hubspot_activity_status:';
export const KILL_SWITCH_SETTING = 'hubspot_activity_sync_kill_switch';

/**
 * if_empty (the default): set the property only when the contact has no value; a different existing value (another campaign's attribution,
 * e.g. "Penguin Program Dec 2026") is left alone and counted as skipped_existing. overwrite: an explicit per-mapping choice to replace it.
 */
export type MappingMode = 'if_empty' | 'overwrite';
export interface PropertyMapping { property: string; valueTemplate: string; mode: MappingMode }
/** The month in a template is read here unless the account sets another IANA zone (Keensight is US West). */
export const DEFAULT_TIME_ZONE = 'America/Los_Angeles';

export interface ActivitySyncConfig {
  v: 1;
  enabled: boolean;
  /** HubSpot portal (hub) id to use; absent = the user's only connection (HubSpotService.create's own/org-shared rule). */
  hubspotAccountId?: string;
  /** IANA zone the month in a template is read in. */
  timeZone: string;
  /** Log the email and the reply on the contact's timeline. */
  logTimeline: boolean;
  /**
   * Opt-in, default false. On a SEND (never a reply, never the backfill), when no contact holds the lead's address, create one from the lead in the
   * sender's own lists (email, first and last name, company, job title), then write the status and the mapped properties as usual. An ambiguous
   * match still writes nothing; an address that is not one of the sender's leads is never created.
   */
  createMissingContacts: boolean;
  mapping: PropertyMapping[];
  updatedAt?: string;
  updatedBy?: string;
  validatedAt?: string;
}

export interface ActivitySyncStatus {
  lastEventAt?: string;
  lastOutcome?: string;
  lastSuccessAt?: string;
  lastFailureAt?: string;
  lastFailureCode?: string;
  /** How the timeline was last written: an email engagement, a note (email scope refused), or not at all. */
  timelineMode?: 'email' | 'note' | 'none';
  /** Problems with the portal's properties on the last event that had any (e.g. invalid_option:outreach_campaign). */
  lastWarningAt?: string;
  lastWarnings?: string[];
  counts?: Record<string, number>;
}

/**
 * Keensight's mapping (portal 244540068, read-only audit 2026-12-21). NOT applied by default: an account switched on without a mapping writes the
 * lead status only. An admin sets this one explicitly (PUT mapping); it is here for the backfill's tests and as the documented example.
 */
export const KEENSIGHT_MAPPING: PropertyMapping[] = [
  { property: 'lead_source___campaign', valueTemplate: 'AgentWeb', mode: 'if_empty' },
  { property: 'outreach_campaign', valueTemplate: 'AgentWeb Email {Month} {YYYY}', mode: 'if_empty' },
];

export const MAX_MAPPINGS = 5;
export const MAX_TEMPLATE_CHARS = 200;
const PROPERTY_NAME = /^[a-z][a-z0-9_]{0,99}$/;
/** Ours (hs_lead_status), identity (email, additional emails, id) or lifecycle: never writable through a mapping. */
export const PROTECTED_PROPERTIES = new Set(['hs_lead_status', 'email', 'hs_additional_emails', 'hs_object_id', 'lifecyclestage']);
const TOKENS = new Set(['Month', 'MonthShort', 'YYYY', 'MM']);

export const defaultConfig = (): ActivitySyncConfig => ({ v: 1, enabled: false, timeZone: DEFAULT_TIME_ZONE, logTimeline: true, createMissingContacts: false, mapping: [] });

export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** Problems with a template: tokens outside the closed set, unbalanced braces, length, control characters. */
export function templateProblems(t: unknown): string[] {
  if (typeof t !== 'string') return ['valueTemplate must be a string'];
  const out: string[] = [];
  if (!t.trim()) out.push('valueTemplate is empty');
  if (t.length > MAX_TEMPLATE_CHARS) out.push(`valueTemplate is longer than ${MAX_TEMPLATE_CHARS} characters`);
  if (/[\u0000-\u001f\u007f]/.test(t)) out.push('valueTemplate contains control characters');
  const stripped = t.replace(/\{([A-Za-z]+)\}/g, (_m, name: string) => { if (!TOKENS.has(name)) out.push(`unknown token {${name}} (allowed: {Month} {MonthShort} {YYYY} {MM})`); return ''; });
  if (/[{}]/.test(stripped)) out.push('valueTemplate has an unmatched { or }');
  return out;
}

/** The template's value for an instant, in a zone: {Month} "January", {MonthShort} "Jan", {YYYY} "2027", {MM} "01". */
export function renderTemplate(template: string, at: Date, timeZone: string): string {
  const zone = isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  const part = (opts: Intl.DateTimeFormatOptions, type: string) => new Intl.DateTimeFormat('en-US', { timeZone: zone, ...opts }).formatToParts(at).find((p) => p.type === type)?.value ?? '';
  const values: Record<string, string> = {
    Month: part({ month: 'long' }, 'month'),
    MonthShort: part({ month: 'short' }, 'month'),
    YYYY: part({ year: 'numeric' }, 'year'),
    MM: part({ month: '2-digit' }, 'month'),
  };
  return template.replace(/\{([A-Za-z]+)\}/g, (m, name: string) => values[name] ?? m);
}

const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * The month a value of this template names (year * 12 + month index), or null when the value is not exactly the template for some month, or the
 * template names no month and year (both {YYYY} and one of {Month} {MonthShort} {MM}). "AgentWeb Email November 2026" for
 * "AgentWeb Email {Month} {YYYY}" -> 2026 * 12 + 10. Case and spacing must match exactly: a value a person typed differently is not ours.
 */
export function templatePeriod(template: string, value: string): number | null {
  if (!/\{YYYY\}/.test(template) || !/\{(Month|MonthShort|MM)\}/.test(template)) return null;
  const order: string[] = [];
  const pattern = template.split(/(\{[A-Za-z]+\})/).map((piece) => {
    const token = /^\{([A-Za-z]+)\}$/.exec(piece)?.[1];
    if (!token) return piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    order.push(token);
    return token === 'Month' ? `(${MONTHS_LONG.join('|')})` : token === 'MonthShort' ? `(${MONTHS_SHORT.join('|')})` : token === 'MM' ? '(0[1-9]|1[0-2])' : '(\\d{4})';
  }).join('');
  const m = new RegExp(`^${pattern}$`).exec(value);
  if (!m) return null;
  let year: number | null = null;
  let month: number | null = null;
  for (let i = 0; i < order.length; i++) {
    const v = m[i + 1];
    const read = order[i] === 'YYYY' ? null : order[i] === 'Month' ? MONTHS_LONG.indexOf(v) : order[i] === 'MonthShort' ? MONTHS_SHORT.indexOf(v) : Number(v) - 1;
    if (order[i] === 'YYYY') { if (year !== null && year !== Number(v)) return null; year = Number(v); continue; }
    if (month !== null && month !== read) return null; // the same template naming two different months is nobody's value
    month = read;
  }
  return year === null || month === null ? null : year * 12 + month;
}

/**
 * if_empty's one exception: the current value is our own value for an EARLIER month (the same template), so it may move forward to this month.
 * A foreign value, a value for the same or a later month (an event processed late, the backfill's older month) is never replaced.
 */
export function isOwnEarlierValue(template: string, current: string, next: string): boolean {
  const a = templatePeriod(template, current);
  const b = templatePeriod(template, next);
  return a !== null && b !== null && a < b;
}

/** Parses an admin's mapping. Throws an Error listing every problem; returns the normalised mapping. */
export function parseMapping(input: unknown): PropertyMapping[] {
  if (!Array.isArray(input)) throw new Error('mapping must be an array');
  if (input.length > MAX_MAPPINGS) throw new Error(`mapping has more than ${MAX_MAPPINGS} entries`);
  const problems: string[] = [];
  const seen = new Set<string>();
  const out: PropertyMapping[] = [];
  input.forEach((raw, i) => {
    const property = typeof raw?.property === 'string' ? raw.property.trim() : '';
    if (!PROPERTY_NAME.test(property)) { problems.push(`mapping[${i}].property must be a HubSpot internal name (lowercase letters, digits, underscores)`); return; }
    if (PROTECTED_PROPERTIES.has(property)) { problems.push(`mapping[${i}].property ${property} cannot be mapped`); return; }
    if (seen.has(property)) { problems.push(`mapping[${i}].property ${property} is listed twice`); return; }
    seen.add(property);
    const tp = templateProblems(raw?.valueTemplate);
    if (tp.length) { problems.push(...tp.map((p) => `mapping[${i}]: ${p}`)); return; }
    const mode = raw?.mode === undefined ? 'if_empty' : raw.mode;
    if (mode !== 'if_empty' && mode !== 'overwrite') { problems.push(`mapping[${i}].mode must be "if_empty" or "overwrite"`); return; }
    out.push({ property, valueTemplate: String(raw.valueTemplate), mode });
  });
  if (problems.length) throw new Error(problems.join('; '));
  return out;
}

/** A stored config as read: anything malformed reads as OFF (a broken row must never start writing to a customer's CRM). */
export function parseStoredConfig(raw: string | undefined | null): ActivitySyncConfig {
  if (!raw) return defaultConfig();
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object' || v.v !== 1) return defaultConfig();
    let mapping: PropertyMapping[] = [];
    try { mapping = parseMapping(v.mapping ?? []); } catch { return defaultConfig(); }
    return {
      v: 1,
      enabled: v.enabled === true,
      ...(typeof v.hubspotAccountId === 'string' && /^\d{1,20}$/.test(v.hubspotAccountId) ? { hubspotAccountId: v.hubspotAccountId } : {}),
      timeZone: isValidTimeZone(v.timeZone) ? v.timeZone : DEFAULT_TIME_ZONE,
      logTimeline: v.logTimeline !== false,
      createMissingContacts: v.createMissingContacts === true,
      mapping,
      ...(typeof v.updatedAt === 'string' ? { updatedAt: v.updatedAt } : {}),
      ...(typeof v.updatedBy === 'string' ? { updatedBy: v.updatedBy } : {}),
      ...(typeof v.validatedAt === 'string' ? { validatedAt: v.validatedAt } : {}),
    };
  } catch {
    return defaultConfig();
  }
}

// ─── Reads (cached) ─────────────────────────────────────────────────────

const CONFIG_TTL_MS = 60_000;
const KILL_TTL_MS = 30_000;
const configCache = new Map<string, { config: ActivitySyncConfig; until: number }>();
let killCache: { on: boolean; until: number } | null = null;

/** Tests and the admin route (after a write on this instance). */
export function clearActivitySettingsCache(): void { configCache.clear(); killCache = null; }

/** The account's config, cached a minute. Throws when the row cannot be read (the caller decides: the hook skips, the worker retries). */
export async function getActivitySyncConfig(scope: string, opts: { fresh?: boolean } = {}): Promise<ActivitySyncConfig> {
  const hit = configCache.get(scope);
  if (!opts.fresh && hit && hit.until > Date.now()) return hit.config;
  const row = await settingsService.getSettingConsistent(CONFIG_PREFIX + scope);
  const config = parseStoredConfig(row?.settingValue);
  if (configCache.size > 5000) configCache.clear();
  configCache.set(scope, { config, until: Date.now() + CONFIG_TTL_MS });
  return config;
}

export async function saveActivitySyncConfig(scope: string, config: ActivitySyncConfig, updatedBy: string): Promise<ActivitySyncConfig> {
  const stored: ActivitySyncConfig = { ...config, v: 1, updatedAt: new Date().toISOString(), updatedBy };
  await settingsService.setSetting(CONFIG_PREFIX + scope, JSON.stringify(stored), 'HubSpot activity sync config (hubspotActivitySettings.ts)', updatedBy);
  configCache.set(scope, { config: stored, until: Date.now() + CONFIG_TTL_MS });
  return stored;
}

/** True when the operator stopped the feature, or when that cannot be read (fail closed). Cached 30 s. */
export async function isKillSwitchOn(opts: { fresh?: boolean } = {}): Promise<boolean> {
  if (!opts.fresh && killCache && killCache.until > Date.now()) return killCache.on;
  let on: boolean;
  try {
    const row = await settingsService.getSettingConsistent(KILL_SWITCH_SETTING);
    on = String(row?.settingValue ?? '').trim().toLowerCase() === 'on';
  } catch {
    on = true;
    console.warn('[hubspotActivity] the kill switch could not be read; treated as on (nothing is written to HubSpot until it can be read)');
  }
  killCache = { on, until: Date.now() + KILL_TTL_MS };
  return on;
}

export async function setKillSwitch(on: boolean, updatedBy: string): Promise<void> {
  await settingsService.setSetting(KILL_SWITCH_SETTING, on ? 'on' : 'off', 'HubSpot activity sync operator kill switch', updatedBy);
  killCache = { on, until: Date.now() + KILL_TTL_MS };
}

// ─── Status ─────────────────────────────────────────────────────────────

export function parseStatus(raw: string | undefined | null): ActivitySyncStatus {
  if (!raw) return {};
  try { const v = JSON.parse(raw); return v && typeof v === 'object' && !Array.isArray(v) ? v as ActivitySyncStatus : {}; } catch { return {}; }
}

export async function getActivitySyncStatus(scope: string): Promise<ActivitySyncStatus> {
  const row = await settingsService.getSettingConsistent(STATUS_PREFIX + scope);
  return parseStatus(row?.settingValue);
}

/** Outcomes that count as a success for the status line (the event was handled as designed, even when nothing needed writing). */
export const SUCCESS_OUTCOMES = new Set(['done', 'unchanged']);
/** Expected, neither success nor failure: the lead is not in HubSpot (the customer keeps them out until they approve), or the feature was switched off meanwhile. */
export const NEUTRAL_OUTCOMES = new Set(['contact_not_found', 'feature_off']);

/**
 * Records one finished event. Best effort, never throws. Read-modify-write without a condition: two finishing at once may lose a
 * count, which is acceptable for an informational line.
 */
export async function recordActivityOutcome(scope: string, outcome: string, extra: { timelineMode?: ActivitySyncStatus['timelineMode']; warnings?: string[]; skippedExisting?: number; createdContact?: boolean } = {}): Promise<void> {
  try {
    const now = new Date().toISOString();
    const prev = await getActivitySyncStatus(scope);
    const counts = { ...(prev.counts ?? {}) };
    counts[outcome] = (Number(counts[outcome]) || 0) + 1;
    // Mapped properties left alone because the contact already held a different value (if_empty). Counted per property, not an outcome.
    if (extra.skippedExisting) counts.skipped_existing = (Number(counts.skipped_existing) || 0) + extra.skippedExisting;
    if (extra.createdContact) counts.contacts_created = (Number(counts.contacts_created) || 0) + 1;
    const ok = SUCCESS_OUTCOMES.has(outcome);
    const neutral = NEUTRAL_OUTCOMES.has(outcome);
    const next: ActivitySyncStatus = {
      ...prev,
      lastEventAt: now,
      lastOutcome: outcome,
      ...(ok ? { lastSuccessAt: now } : neutral ? {} : { lastFailureAt: now, lastFailureCode: outcome }),
      ...(extra.timelineMode ? { timelineMode: extra.timelineMode } : {}),
      ...(extra.warnings?.length ? { lastWarningAt: now, lastWarnings: extra.warnings.slice(0, 10).map((w) => w.slice(0, 120)) } : {}),
      counts,
    };
    await settingsService.setSetting(STATUS_PREFIX + scope, JSON.stringify(next), 'HubSpot activity sync status (hubspotActivitySettings.ts)', 'system');
  } catch (err) {
    console.warn('[hubspotActivity] could not record the status:', (err as Error)?.name);
  }
}
