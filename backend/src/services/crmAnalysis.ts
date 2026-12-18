/**
 * ENG-2840 (W2-11a): the CRM analysis shared by `POST /api/crm/lists/:listId/analyze` (the portal route Emma's own `analyze_crm_data`
 * calls) and `POST /api/emma/crm-analysis` (the route behind the MCP tool `analyze_crm_data`). Moved out of routes/crm.ts.
 *
 * It exports one lead list and the caller's email events to two CSV files in the caller's own storage folder, then runs Emma's data
 * analysis on them (`performDataAnalysis`: Gemini code execution, on the platform key, metered to the caller). Each route checks the
 * caller's access to the list before calling here; this module reads only the list it is given and the email events of the caller's own
 * `emailDomain`.
 *
 * Limits (`input.limits`), set by the MCP route only. The portal route Emma calls keeps its old behaviour (every lead, every event, no
 * single flight), so Emma's own `analyze_crm_data` is unchanged:
 *  - at most `maxLeads` leads. A bigger list is refused; at most one lead more than the cap is read to tell.
 *  - at most the `maxEvents` newest email events (inside the time range). `EmailDomainIndex` has no sort key
 *    (scripts/create-tables.ts), so finding the newest still reads (and is billed for) every event of the domain; the projection only
 *    trims what comes back (not the cached email bodies the stored events carry), and at most twice the cap is held in memory at a time.
 *  - one deadline for the whole call: the event scan stops at it, and the model request gets only the time that is left.
 *  - one analysis at a time per user, in this server process: a second one is refused, not queued.
 * The exported files stay cached per user, list and time range for 30 minutes, in this server process: a repeat call within that time
 * reuses them.
 *
 * Everything heavy (the database, S3, the analysis) is loaded on first use, so the routes and the MCP tool can import the checks.
 */

export const MAX_ANALYSIS_LEADS = 5000;
export const MAX_ANALYSIS_EVENTS = 50_000;
export const MAX_CRM_ANALYSIS_INSTRUCTION_CHARS = 2000;
export const MAX_TIME_RANGE_DAYS = 365;
export const CRM_CACHE_TTL_MS = 30 * 60 * 1000;

export const TOO_MANY_LEADS_MESSAGE = 'This list has more than 5,000 leads, the most that can be analysed at once';
export const ANALYSIS_RUNNING_MESSAGE = 'An analysis of yours is still running. Try again when it finishes.';

/**
 * Columns the leads CSV ALWAYS carries, in this order, whether or not any lead in the list happens to have them. The header used to be a
 * union of the keys present across the list, so a list where every lead is phone-only (ENG-2082) shipped a CSV with no `email` column
 * while the prompt promised one, and the generated pandas hit a KeyError. Shared with the prompt below so the two can never drift again.
 */
export const CRM_ANALYZE_CORE_LEAD_FIELDS: readonly string[] = [
  'leadId', 'email', 'phone', 'firstName', 'lastName', 'company', 'title', 'status', 'stage',
];

const EVENT_HEADERS = ['eventId', 'leadEmail', 'eventType', 'emailId', 'createdAt'] as const;
const NO_DOMAIN_EVENTS_CSV = `${EVENT_HEADERS.join(',')}\n(no email domain configured)`;
/** Leads read per page (DynamoDB still stops a page at 1 MB). */
const LEAD_PAGE_SIZE = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

export type InstructionCheck = { ok: true; instruction: string } | { ok: false; error: string };
export type TimeRangeCheck = { ok: true; days: number | undefined } | { ok: false; error: string };

/** The portal route treats a longer range as "every event" (100 years). */
export const PORTAL_MAX_TIME_RANGE_DAYS = 36_500;

/** Less than this left before the deadline: the model is not called at all. */
export const MIN_ANALYSIS_MS = 60_000;
/** Kept back from the deadline for the analysis's own file reads and chart uploads around the model request. */
export const ANALYSIS_TAIL_RESERVE_MS = 30_000;

/** The MCP route's limits; see the module header. */
export interface AnalysisLimits {
  maxLeads: number;
  maxEvents: number;
  /** Epoch ms by which the whole call (reads, uploads, the model request) must end. */
  deadlineAt: number;
}

/**
 * The portal route's time range, as it was: absent, empty or 0 means every event; any other value is read as a number of days (a string
 * such as "30" and a fraction still work). Only a value that is not a positive number is refused, where it used to become an invalid
 * date and a 500. Pure.
 */
export function checkPortalTimeRangeDays(value: unknown): TimeRangeCheck {
  if (value === undefined || value === null || value === '' || value === 0 || value === false) return { ok: true, days: undefined };
  const days = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(days) || days <= 0) return { ok: false, error: 'time_range_days must be a positive number of days' };
  // A range longer than any stored history means every event; a huge number would otherwise make an invalid date (and a 500).
  if (days > PORTAL_MAX_TIME_RANGE_DAYS) return { ok: true, days: undefined };
  return { ok: true, days };
}

/** The instruction both routes accept (the MCP route adds its own character checks). Pure. */
export function checkAnalysisInstruction(value: unknown): InstructionCheck {
  if (!value || typeof value !== 'string') return { ok: false, error: 'instruction is required' };
  if (value.length > MAX_CRM_ANALYSIS_INSTRUCTION_CHARS) return { ok: false, error: `instruction must be at most ${MAX_CRM_ANALYSIS_INSTRUCTION_CHARS} characters` };
  return { ok: true, instruction: value };
}

/** Absent means every event (no time range). Anything else must be a whole number of days from 1 to 365. Pure. */
export function checkTimeRangeDays(value: unknown): TimeRangeCheck {
  if (value === undefined || value === null) return { ok: true, days: undefined };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_TIME_RANGE_DAYS) {
    return { ok: false, error: `time_range_days must be a whole number of days from 1 to ${MAX_TIME_RANGE_DAYS}` };
  }
  return { ok: true, days: value };
}

export interface CrmAnalysisInput {
  userId: string;
  /** A list the route has already checked the caller may read. */
  list: { listId: string; name?: unknown };
  instruction: string;
  timeRangeDays?: number;
  /** Set by the MCP route only. Absent: the portal route's old behaviour, and Emma's 20-minute model limit. */
  limits?: AnalysisLimits;
}

export type CrmAnalysisOutcome =
  | { kind: 'busy' }
  | { kind: 'too_many_leads' }
  | { kind: 'out_of_time' }
  | { kind: 'upload_failed' }
  | { kind: 'analysed'; result: any };

type CachedFiles = { leadsUrl: string; eventsUrl: string; eventsCapped: boolean; expiresAt: number };

// Key: `${userId}:${listId}`. In-process, like the single flight below.
const fileCache = new Map<string, CachedFiles>();
const running = new Set<string>();

/** Tests only. */
export function resetCrmAnalysisState(): void {
  fileCache.clear();
  running.clear();
}

function escapeCell(v: unknown): string {
  if (v === undefined || v === null) return '';
  const str = Array.isArray(v) ? JSON.stringify(v) : String(v);
  return str.includes(',') || str.includes('"') || str.includes('\n') ? `"${str.replace(/"/g, '""')}"` : str;
}

/** Thrown by a read that reaches the deadline. */
class OutOfTime extends Error {}

function checkDeadline(deadlineAt: number | undefined): void {
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) throw new OutOfTime('deadline');
}

/** Every lead of the list, or null when it has more than `maxLeads` (then at most one more than that is read). No cap: every lead. */
async function readLeads(listId: string, maxLeads?: number, deadlineAt?: number): Promise<any[] | null> {
  const { crmDb } = await import('./db');
  const leads: any[] = [];
  let lastKey: unknown;
  do {
    checkDeadline(deadlineAt);
    const pageSize = maxLeads === undefined ? LEAD_PAGE_SIZE : Math.min(LEAD_PAGE_SIZE, maxLeads + 1 - leads.length);
    const page: any = await crmDb.getLeadsByListId(listId, pageSize, lastKey);
    if (Array.isArray(page?.items)) leads.push(...page.items);
    if (maxLeads !== undefined && leads.length > maxLeads) return null;
    lastKey = page?.lastEvaluatedKey || undefined;
  } while (lastKey);
  return leads;
}

/** Include all fields of all leads, core identity fields first, then the rest alphabetically; nested objects (e.g. email drafts) are left out. */
export function buildLeadsCsv(leads: any[]): string {
  const keys = new Set<string>();
  for (const lead of leads) {
    for (const key of Object.keys(lead ?? {})) {
      const val = lead[key];
      if (val !== null && typeof val === 'object' && !Array.isArray(val)) continue;
      keys.add(key);
    }
  }
  // Core columns are emitted unconditionally, not only when some lead happens to have them (see CRM_ANALYZE_CORE_LEAD_FIELDS).
  const headers = [...CRM_ANALYZE_CORE_LEAD_FIELDS, ...[...keys].filter((k) => !CRM_ANALYZE_CORE_LEAD_FIELDS.includes(k)).sort()];
  const rows = leads.map((lead) => headers.map((h) => escapeCell(lead?.[h])).join(','));
  return [headers.join(','), ...rows].join('\n');
}

function newestFirst(events: Record<string, unknown>[], max: number): Record<string, unknown>[] {
  const at = (e: Record<string, unknown>) => (typeof e.createdAt === 'string' ? e.createdAt : '');
  return events.sort((a, b) => (at(a) < at(b) ? 1 : at(a) > at(b) ? -1 : 0)).slice(0, max);
}

/**
 * The newest `maxEvents` events of a domain (every event when absent), created at or after `sinceIso` when one is given, newest first.
 * Queried here rather than through `emailEventsDb.getEventsByEmailDomain`, which loads every attribute of every event (cached email
 * bodies included) into memory at once. Stops with OutOfTime at the deadline.
 */
export async function readNewestEvents(
  emailDomain: string,
  sinceIso: string | null,
  maxEvents?: number,
  deadlineAt?: number,
): Promise<{ events: Record<string, unknown>[]; capped: boolean }> {
  const { dynamodb } = await import('../config/aws');
  const { TABLE_PREFIX } = await import('../config/constants');
  const names: Record<string, string> = { '#d': 'emailDomain' };
  EVENT_HEADERS.forEach((h, i) => { names[`#c${i}`] = h; });
  const values: Record<string, unknown> = { ':d': emailDomain };
  if (sinceIso) values[':since'] = sinceIso;
  let kept: Record<string, unknown>[] = [];
  let matched = 0;
  let lastKey: unknown;
  do {
    checkDeadline(deadlineAt);
    const params: any = {
      TableName: `${TABLE_PREFIX}AW-EmailEvents`,
      IndexName: 'EmailDomainIndex',
      KeyConditionExpression: '#d = :d',
      ProjectionExpression: EVENT_HEADERS.map((_, i) => `#c${i}`).join(', '),
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ...(sinceIso ? { FilterExpression: `#c${EVENT_HEADERS.indexOf('createdAt')} >= :since` } : {}),
      ...(lastKey ? { ExclusiveStartKey: lastKey } : {}),
    };
    const page: any = await dynamodb.query(params).promise();
    const items: Record<string, unknown>[] = Array.isArray(page?.Items) ? page.Items : [];
    kept.push(...items);
    matched += items.length;
    if (maxEvents !== undefined && kept.length >= 2 * maxEvents) kept = newestFirst(kept, maxEvents);
    lastKey = page?.LastEvaluatedKey || undefined;
  } while (lastKey);
  if (maxEvents === undefined) return { events: newestFirst(kept, kept.length), capped: false };
  return { events: newestFirst(kept, maxEvents), capped: matched > maxEvents };
}

export function buildEventsCsv(events: Record<string, unknown>[]): string {
  const rows = events.map((ev) => EVENT_HEADERS.map((h) => escapeCell(ev[h] === undefined || ev[h] === null ? undefined : String(ev[h]))).join(','));
  return [EVENT_HEADERS.join(','), ...rows].join('\n');
}

type FilesOutcome = { kind: 'ready'; files: CachedFiles } | { kind: 'too_many_leads' } | { kind: 'upload_failed' } | { kind: 'out_of_time' };

async function dataFiles(input: CrmAnalysisInput): Promise<FilesOutcome> {
  const { userId, list } = input;
  // The time range is part of the key: the events file is filtered by it, so a different range must not reuse another range's file.
  // The limits are part of the key too: a capped MCP export must never answer the portal route (Emma), and the portal's uncapped export
  // must never let an MCP call skip the lead cap.
  const cacheKey = `${userId}:${list.listId}:${input.timeRangeDays ?? 'all'}:${input.limits ? 'limited' : 'full'}`;
  const cached = fileCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return { kind: 'ready', files: cached };

  const limits = input.limits;
  const leads = await readLeads(list.listId, limits?.maxLeads, limits?.deadlineAt);
  if (!leads) return { kind: 'too_many_leads' };
  const leadsCsv = buildLeadsCsv(leads);

  // Email events of the caller's own domain only.
  const { userDb } = await import('./db');
  const user: any = await userDb.getUserById(userId);
  const emailDomain = typeof user?.emailDomain === 'string' ? user.emailDomain.trim() : '';
  let eventsCsv = NO_DOMAIN_EVENTS_CSV;
  let eventsCapped = false;
  if (emailDomain) {
    const sinceIso = input.timeRangeDays ? new Date(Date.now() - input.timeRangeDays * DAY_MS).toISOString() : null;
    const { events, capped } = await readNewestEvents(emailDomain, sinceIso, limits?.maxEvents, limits?.deadlineAt);
    eventsCsv = buildEventsCsv(events);
    eventsCapped = capped;
  }

  const { uploadFileToS3 } = await import('../utils/s3Utils');
  const [leadsUpload, eventsUpload] = await Promise.all([
    uploadFileToS3(Buffer.from(leadsCsv, 'utf-8'), `crm_leads_${list.listId}.csv`, userId, 'text/csv'),
    uploadFileToS3(Buffer.from(eventsCsv, 'utf-8'), `crm_email_events_${list.listId}.csv`, userId, 'text/csv'),
  ]);
  if (!leadsUpload.success || !eventsUpload.success || !leadsUpload.url || !eventsUpload.url) return { kind: 'upload_failed' };

  const files: CachedFiles = { leadsUrl: leadsUpload.url, eventsUrl: eventsUpload.url, eventsCapped, expiresAt: Date.now() + CRM_CACHE_TTL_MS };
  fileCache.set(cacheKey, files);
  return { kind: 'ready', files };
}

/** Names the columns the CSVs are GUARANTEED to carry, from the same constants the headers are built from. */
export function buildAnalysisPrompt(listName: unknown, instruction: string, eventsCapped: boolean, maxEvents = MAX_ANALYSIS_EVENTS): string {
  const eventsNote = eventsCapped ? ` It holds only the newest ${maxEvents.toLocaleString('en-US')} events, newest first.` : '';
  // The text is the portal route's, unchanged, apart from the note when the events were capped.
  return `You are analyzing CRM data for the lead list "${listName}".\n\nFile 1 (crm_leads_*.csv): leads with at least these fields ${CRM_ANALYZE_CORE_LEAD_FIELDS.join(', ')} (further columns may be present; a blank cell means the lead has no value for it — note that a lead may legitimately have a phone and no email).\nFile 2 (crm_email_events_*.csv): email events with fields eventId, leadEmail, eventType (email.sent, email.delivered, email.opened, email.clicked, email.bounced), emailId, createdAt.${eventsNote}\n\nUser instruction: ${instruction}`;
}

/**
 * Builds (or reuses) the two CSV files and runs the analysis. With limits (the MCP route): one at a time per user, and the model request
 * gets only the time left before the deadline. Without (the portal route): exactly as before. The analysis result is Emma's, unchanged:
 * the routes decide what of it to pass on. Throws on a read or analysis failure; the slot is always released.
 */
export async function runCrmAnalysis(input: CrmAnalysisInput): Promise<CrmAnalysisOutcome> {
  const limits = input.limits;
  if (limits) {
    if (running.has(input.userId)) return { kind: 'busy' };
    running.add(input.userId);
  }
  try {
    let prepared: FilesOutcome;
    try {
      prepared = await dataFiles(input);
    } catch (error) {
      if (error instanceof OutOfTime) return { kind: 'out_of_time' };
      throw error;
    }
    if (prepared.kind !== 'ready') return prepared;
    const { files } = prepared;
    const { performDataAnalysis } = await import('../emma/impl/searchResearch');
    const prompt = buildAnalysisPrompt(input.list.name, input.instruction, files.eventsCapped, limits?.maxEvents);
    if (!limits) {
      return { kind: 'analysed', result: await performDataAnalysis([files.leadsUrl, files.eventsUrl], prompt, input.userId) };
    }
    // The analysis also reads its files and uploads any charts around the model request, so that much is kept back from the deadline.
    const left = limits.deadlineAt - Date.now() - ANALYSIS_TAIL_RESERVE_MS;
    if (left < MIN_ANALYSIS_MS) return { kind: 'out_of_time' };
    return { kind: 'analysed', result: await performDataAnalysis([files.leadsUrl, files.eventsUrl], prompt, input.userId, { timeoutMs: left }) };
  } finally {
    if (limits) running.delete(input.userId);
  }
}
