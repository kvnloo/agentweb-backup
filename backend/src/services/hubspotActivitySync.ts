/**
 * HubSpot activity sync (Keensight): when AgentWeb sends outreach to a lead, or detects the lead's reply, the matching HubSpot
 * contact is updated (hs_lead_status, the account's mapped properties) and the email / reply is logged on its timeline.
 *
 * Shape (full design and reasoning: PR description):
 *   hooks (sendAsSender after an `outreach` send; dripNativeMailCheck and gmailOptOutSweep on a proven reply)
 *     -> notifyHubSpotActivity(): synchronous, returns void, never throws, never awaited by the send or the reply check
 *     -> detached: kill switch, account config (OFF unless an admin enabled it), ledger + queue write (hubspotActivityStore)
 *     -> processed at once (bounded) or by the sweep (runHubSpotActivitySweep, every minute)
 *
 * Rules that must hold:
 *   - Only a contact matched exactly by its primary email or one of its additional emails is touched; two or more matches = nothing
 *     written. A contact is created only with the account's opt-in createMissingContacts, only on a send, only for the sender's own lead,
 *     and at most once (createMissingContact). Replies and the backfill never create.
 *   - Never downgrade hs_lead_status (decideLeadStatus). Mapped properties fill only when empty unless set to overwrite; the one exception
 *     is our own value for an earlier month (isOwnEarlierValue).
 *   - Never log a token, an address, a name or a message body. Logs carry an event digest prefix and codes.
 *   - The same event (a resend of the same step, the same reply read twice, two instances) writes once.
 */
import { HubSpotService } from './hubspotService';
import { htmlToPlainText } from './dripPlainTextAlternative';
import { stopAddress, scopeOf } from './outreachStopStore';
import { crmDb } from './db';
import {
  getActivitySyncConfig, getActivitySyncStatus, isKillSwitchOn, isOwnEarlierValue, recordActivityOutcome, renderTemplate,
  type ActivitySyncConfig, type PropertyMapping,
} from './hubspotActivitySettings';
import {
  claimActivity, confirmHold, deferActivity, dueActivities, enqueueActivity, finishActivity, LEDGER_DAYS, lockContact, lockPerson, rescheduleActivity, saveProgress,
  SUBJECT_MAX, TEXT_MAX, type ActivityKind, type HeldLock, type QueueItem,
} from './hubspotActivityStore';

// ─── Lead status ordering ───────────────────────────────────────────────

/** Statuses that mean "not worked yet": ours to move forward. */
const NOT_WORKED = new Set(['', 'NEW', 'OPEN']);
export const STATUS_ATTEMPTED = 'ATTEMPTED_TO_CONTACT';
export const STATUS_CONNECTED = 'CONNECTED';
export const STATUS_UNQUALIFIED = 'UNQUALIFIED';

/**
 * The hs_lead_status this event may write, or null to leave it as it is. Only these states are ours: not worked (unset, NEW, OPEN)
 * -> ATTEMPTED_TO_CONTACT -> CONNECTED, and UNQUALIFIED for a reply that asks to stop. Every other value (CONNECTED for a stop reply,
 * IN_PROGRESS, OPEN_DEAL, BAD_TIMING, UNQUALIFIED itself, any custom option) may have been set by a person or a later process and is never
 * changed: HubSpot's options are not one progression, and a value we do not know is not ours to rank.
 *   sent                      ATTEMPTED_TO_CONTACT from unset, NEW, OPEN
 *   replied                   CONNECTED from unset, NEW, OPEN, ATTEMPTED_TO_CONTACT (a "not interested" reply included: they answered)
 *   replied, asked to stop    UNQUALIFIED from unset, NEW, OPEN, ATTEMPTED_TO_CONTACT only (owner decision 2026-12-21: a CONNECTED lead may
 *                             have been judged by a person after a real conversation; it stays, and the labelled timeline entry tells them)
 * UNQUALIFIED is never lifted automatically: a reply from an UNQUALIFIED lead goes on the timeline for a person to judge. Lead status does not
 * stop HubSpot's own email tools: an opt-out must also be honoured there (a HubSpot list or workflow on the timeline label, until a
 * subscription write exists).
 */
export function decideLeadStatus(kind: ActivityKind, current: unknown, askedToStop = false): string | null {
  const cur = String(current ?? '').trim().toUpperCase();
  if (kind === 'sent') return NOT_WORKED.has(cur) ? STATUS_ATTEMPTED : null;
  if (askedToStop) return NOT_WORKED.has(cur) || cur === STATUS_ATTEMPTED ? STATUS_UNQUALIFIED : null;
  return NOT_WORKED.has(cur) || cur === STATUS_ATTEMPTED ? STATUS_CONNECTED : null;
}

// ─── Matching ───────────────────────────────────────────────────────────

/** Candidates whose primary email or one of whose additional emails is exactly this address (both lower-cased). */
export function exactMatches<T extends { properties: Record<string, any> }>(candidates: T[], address: string): T[] {
  const want = address.trim().toLowerCase();
  return candidates.filter((c) => {
    if (String(c.properties?.email ?? '').trim().toLowerCase() === want) return true;
    return String(c.properties?.hs_additional_emails ?? '').split(';').some((a) => a.trim().toLowerCase() === want);
  });
}

// ─── Property plan ──────────────────────────────────────────────────────

export type PropertyDef = NonNullable<Awaited<ReturnType<HubSpotService['getContactPropertyDefinition']>>>;

/**
 * What one event writes to the contact. Pure. Problems with the portal's properties come back as warnings (the rest is still written):
 * `lead_status_option_missing`, `property_missing:<name>`, `property_read_only:<name>`, `invalid_option:<name>`, `unsupported_type:<name>`.
 */
export function planContactWrite(
  kind: ActivityKind,
  current: Record<string, any>,
  defs: Map<string, PropertyDef | null>,
  config: Pick<ActivitySyncConfig, 'mapping' | 'timeZone'>,
  at: Date,
  askedToStop = false,
): { properties: Record<string, string>; warnings: string[]; skippedExisting: string[] } {
  const properties: Record<string, string> = {};
  const warnings: string[] = [];
  const skippedExisting: string[] = [];
  const target = decideLeadStatus(kind, current.hs_lead_status, askedToStop);
  if (target) {
    const def = defs.get('hs_lead_status');
    const option = def?.options.find((o) => o.value.toUpperCase() === target);
    if (!def || !option) warnings.push('lead_status_option_missing');
    else if (String(current.hs_lead_status ?? '') !== option.value) properties.hs_lead_status = option.value;
  }
  if (kind === 'sent') {
    const mapped = planMappingWrite(current, defs, config, at);
    Object.assign(properties, mapped.properties);
    warnings.push(...mapped.warnings);
    skippedExisting.push(...mapped.skippedExisting);
  }
  return { properties, warnings, skippedExisting };
}

/** The mapped properties alone (the send's part of planContactWrite; also the backfill's whole write). Pure. */
export function planMappingWrite(
  current: Record<string, any>,
  defs: Map<string, PropertyDef | null>,
  config: Pick<ActivitySyncConfig, 'mapping' | 'timeZone'>,
  at: Date,
): { properties: Record<string, string>; warnings: string[]; skippedExisting: string[] } {
  const properties: Record<string, string> = {};
  const warnings: string[] = [];
  const skippedExisting: string[] = [];
  for (const m of config.mapping) {
    const r = mappedValue(m, defs.get(m.property) ?? null, config.timeZone, at);
    if ('warning' in r) { warnings.push(r.warning); continue; }
    const existing = String(current[m.property] ?? '');
    if (m.mode !== 'overwrite' && existing.trim() && !(!r.multi && isOwnEarlierValue(m.valueTemplate, existing.trim(), r.value))) {
      // if_empty: the same value is already there (nothing to do), or another one is (never replaced: someone else's attribution). The one
      // exception (the condition above): our own value for an earlier month, e.g. "AgentWeb Email November 2026" -> "... December 2026".
      const same = r.multi ? existing.split(';').map((x) => x.trim()).includes(r.value) : existing.trim() === r.value.trim();
      if (!same) skippedExisting.push(m.property);
      continue;
    }
    const value = r.multi && existing.trim() ? mergeMulti(existing, r.value) : r.value;
    if (existing !== value) properties[m.property] = value;
  }
  return { properties, warnings, skippedExisting };
}

function mappedValue(m: PropertyMapping, def: PropertyDef | null, timeZone: string, at: Date): { value: string; multi: boolean } | { warning: string } {
  if (!def || def.archived) return { warning: `property_missing:${m.property}` };
  if (def.readOnlyValue || def.calculated) return { warning: `property_read_only:${m.property}` };
  const rendered = renderTemplate(m.valueTemplate, at, timeZone);
  if (def.type === 'string') return { value: rendered, multi: false };
  if (def.type === 'enumeration') {
    const option = def.options.find((o) => o.value === rendered) ?? def.options.find((o) => o.label.trim().toLowerCase() === rendered.trim().toLowerCase());
    if (!option) return { warning: `invalid_option:${m.property}` };
    return { value: option.value, multi: def.fieldType === 'checkbox' };
  }
  return { warning: `unsupported_type:${m.property}` };
}

/** A multi-checkbox value with one more option (HubSpot keeps them `;`-separated). */
const mergeMulti = (existing: string, add: string): string => {
  const parts = existing.split(';').map((s) => s.trim()).filter(Boolean);
  return parts.includes(add) ? existing : [...parts, add].join(';');
};

// ─── Timeline content ───────────────────────────────────────────────────

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

export const ASKED_TO_STOP_LABEL = 'Asked to stop (detected by AgentWeb)';

export function emailEngagementProperties(item: Pick<QueueItem, 'kind' | 'at' | 'subject' | 'text' | 'address' | 'mailbox' | 'askedToStop'>): Record<string, string> {
  const sent = item.kind === 'sent';
  const from = sent ? item.mailbox : item.address;
  const to = sent ? item.address : item.mailbox;
  return {
    hs_timestamp: String(Date.parse(item.at)),
    hs_email_direction: sent ? 'EMAIL' : 'INCOMING_EMAIL',
    hs_email_status: 'SENT',
    hs_email_subject: (item.subject ?? '').slice(0, SUBJECT_MAX),
    hs_email_text: `${!sent && item.askedToStop ? `${ASKED_TO_STOP_LABEL}\n\n` : ''}${(item.text ?? '').slice(0, TEXT_MAX)}`,
    hs_email_headers: JSON.stringify({ ...(from ? { from: { email: from } } : {}), ...(to ? { to: [{ email: to }] } : {}) }),
  };
}

/** A note that is clearly an email log. Every value from the email is escaped: a reply's text is anyone's words. */
export function noteEngagementProperties(item: Pick<QueueItem, 'kind' | 'at' | 'subject' | 'text' | 'address' | 'mailbox' | 'askedToStop'>): Record<string, string> {
  const sent = item.kind === 'sent';
  const title = sent ? 'Email sent by AgentWeb' : item.askedToStop ? ASKED_TO_STOP_LABEL : 'Reply received (detected by AgentWeb)';
  const lines = [
    sent ? `To: ${esc(item.address)}` : `From: ${esc(item.address)}`,
    ...(item.mailbox ? [sent ? `From: ${esc(item.mailbox)}` : `To: ${esc(item.mailbox)}`] : []),
    `Subject: ${esc((item.subject ?? '').slice(0, SUBJECT_MAX))}`,
    `${sent ? 'Sent' : 'Received'}: ${esc(new Date(Date.parse(item.at)).toISOString())}`,
  ];
  const body = esc((item.text ?? '').slice(0, TEXT_MAX)).replace(/\r?\n/g, '<br>');
  return {
    hs_timestamp: String(Date.parse(item.at)),
    hs_note_body: `<p><strong>${title}</strong></p><p>${lines.join('<br>')}</p>${body ? `<p>${body}</p>` : ''}`,
  };
}

// ─── Hook entry ─────────────────────────────────────────────────────────

export interface ActivityNotice {
  kind: ActivityKind;
  userId: string;
  /** Lead addresses (sent: the outreach recipients; replied: the person who replied): strings or arrays, display names allowed. */
  addresses: unknown;
  /** What makes this event one event: sent = the drip step key or the provider message id; replied = the reply's message id. */
  dedupeKey: string;
  at?: string;
  subject?: string;
  html?: string;
  text?: string;
  mailbox?: string;
  /** replied: the reply check read it as a request to stop / unsubscribe (readOptOut opt_out or readOutreachReply stop). */
  askedToStop?: boolean;
}

let enabledInJest = false;
/** Tests only: let notifyHubSpotActivity run under jest. */
export const __enableHubSpotActivityInJestForTests = (on = true): void => { enabledInJest = on; };

/** Addresses from strings ("A <a@x.com>, b@y.com"), arrays of them, or both. Anything that is not one plain address is dropped by stopAddress afterwards. */
export function splitAddresses(value: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown, depth: number) => {
    if (depth > 3 || out.length > 200) return;
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
    if (typeof v !== 'string' || v.length > 10_000) return;
    for (const piece of v.split(/[,;]/)) {
      const angle = /<([^<>]+)>/.exec(piece);
      out.push((angle ? angle[1] : piece).trim());
    }
  };
  walk(value, 0);
  return out;
}

/**
 * The text logged on the HubSpot timeline never carries an unsubscribe link: anyone who can open the contact in HubSpot (or a link scanner)
 * could follow the lead's signed link and opt them out. Every URL that is an unsubscribe link (`unsubscribe` in it, our signed crm-unsubscribe
 * page and one-click route included) or carries a signature (`sig=`) is removed, from sends and from replies (a reply may quote our footer). On a
 * send, the standard footer line ("Unsubscribe from future emails", with or without its link) is removed too; a reply's own words are kept.
 * Applied before the event is stored, so the queue never holds the token either.
 */
export function withoutUnsubscribeLinks(text: string, kind: ActivityKind): string {
  if (!text) return text;
  const CUT = '\u0000';
  let out = text.replace(/\u0000/g, '').replace(/https?:\/\/[^\s<>"'()\[\]]+/gi, (url) => (/unsubscribe|[?&]sig=/i.test(url) ? CUT : url));
  // Only where a link was cut: the brackets around it go too ("Unsubscribe (<link>)" -> "Unsubscribe"); other brackets are the writer's own.
  out = out.replace(/[ \t]*[(\[<][ \t]*\u0000[ \t]*[)\]>]/g, '').replace(/\u0000/g, '');
  if (kind === 'sent') out = out.replace(/^[ \t]*unsubscribe[ \t]*from future emails\.?[ \t]*$/gim, '');
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

const MAX_IN_FLIGHT = 4;
/**
 * An event older than this is not queued. The ledger that makes an event once-only lives LEDGER_DAYS from when the event was queued, so an event
 * whose time is older than that can no longer be told apart from a re-detection (a long enrolment's reply check searches back to enrolledAt):
 * queuing it again could log the same reply twice. A week of margin.
 */
export const MAX_EVENT_AGE_MS = (LEDGER_DAYS - 7) * 86_400_000;
let inFlight = 0;
let enqueueFailures = 0;
export const hubspotActivityEnqueueFailures = (): number => enqueueFailures;

/** For tests: wait until detached work started by notify has finished. */
let pending: Promise<unknown> = Promise.resolve();
export const __drainHubSpotActivityForTests = (): Promise<unknown> => pending;

/**
 * The hook. Returns at once; never throws; never makes the caller wait. The kill switch, the config and the queue write all happen
 * detached; a failure is logged (codes only) and counted.
 */
export function notifyHubSpotActivity(notice: ActivityNotice): void {
  try {
    // Under jest, only suites that ask for it run this (the hook sits in sendAsSender and the reply checks, which many unrelated suites exercise).
    if (process.env.JEST_WORKER_ID !== undefined && !enabledInJest) return;
    if (!notice || (notice.kind !== 'sent' && notice.kind !== 'replied') || typeof notice.userId !== 'string' || !notice.userId) return;
    const key = String(notice.dedupeKey ?? '').trim();
    if (!key) return;
    const addresses = [...new Set(splitAddresses(notice.addresses).map(stopAddress).filter((a): a is string => !!a))].slice(0, 50);
    if (!addresses.length) return;
    const work = admit({ ...notice, dedupeKey: key }, addresses).catch((err) => {
      enqueueFailures++;
      console.warn(`[hubspotActivity] could not queue a ${notice.kind} event (${enqueueFailures} since start):`, (err as Error)?.name ?? 'Error');
    });
    if (enabledInJest) pending = Promise.all([pending, work]); // tracked for tests only: production keeps no reference to finished work
  } catch {
    // never reaches the caller
  }
}

/**
 * Queues the event when the account is switched on. The kill switch HOLDS events: they are queued and wait (the worker defers them) until it is
 * off, for up to the queue's TTL (30 days). OFF for the account: nothing is queued.
 */
async function admit(notice: ActivityNotice, addresses: string[]): Promise<void> {
  const scope = await scopeOf(notice.userId);
  const config = await getActivitySyncConfig(scope);
  if (!config.enabled) return; // OFF: nothing is written anywhere
  const at = Number.isFinite(Date.parse(notice.at ?? '')) ? new Date(Date.parse(notice.at!)).toISOString() : new Date().toISOString();
  if (Date.parse(at) < Date.now() - MAX_EVENT_AGE_MS) return; // older than the ledger remembers (M2)
  const text = withoutUnsubscribeLinks(notice.text ?? (notice.html ? htmlToPlainText(notice.html) : ''), notice.kind);
  for (const address of addresses) {
    const { admitted, id } = await enqueueActivity(`${notice.kind}|${scope}|${address}|${notice.dedupeKey}`, {
      kind: notice.kind, userId: notice.userId, scope, address, at,
      ...(notice.subject ? { subject: notice.subject } : {}),
      ...(text ? { text } : {}),
      ...(notice.mailbox ? { mailbox: notice.mailbox } : {}),
      ...(notice.kind === 'replied' && notice.askedToStop === true ? { askedToStop: true } : {}),
    });
    if (admitted && inFlight < MAX_IN_FLIGHT && !(await isKillSwitchOn())) await runOne(id); // otherwise the sweep takes it (once the switch is off)
  }
}

// ─── Worker ─────────────────────────────────────────────────────────────

/**
 * Time budget of one try. No write to HubSpot starts after DEADLINE_MS; each write is one call bounded by the client's 15 s timeout (no 429
 * sleep: ACTIVITY_CALL) plus at most one token refresh (15 s). So every write ends by DEADLINE_MS + 30 s = 105 s, inside the lease (120 s),
 * which is inside every lock (150 s). Before each write the lease and the locks are re-confirmed (confirmHold); a holder that lost one stops.
 */
export const LEASE_MS = 120_000;
export const LOCK_MS = 150_000;
export const DEADLINE_MS = 75_000;
export const MAX_TRIES = 6;
const BACKOFF_MS = [30_000, 120_000, 600_000, 1_800_000, 7_200_000, 21_600_000];
const EMAIL_REFUSED_MS = 6 * 3600_000;
const DEF_TTL_MS = 10 * 60_000;
const KILL_DEFER_MS = 5 * 60_000;

/** Per portal (or account scope before the portal is known): HubSpot told us to slow down until then. */
const pausedUntil = new Map<string, number>();
/** Per portal: an email engagement was refused (403); notes are used until then. */
const emailRefusedUntil = new Map<string, number>();
const defCache = new Map<string, { def: PropertyDef | null; until: number }>();

export function __resetHubSpotActivityStateForTests(): void { pausedUntil.clear(); emailRefusedUntil.clear(); defCache.clear(); inFlight = 0; enqueueFailures = 0; pending = Promise.resolve(); }

type Classified = { retry: boolean; code: string; waitMs?: number };

/** What a failure means: retry later (transient, rate limit, a grant that may be reconnected) or stop (with a code). */
export function classifyFailure(err: any): Classified {
  const status = Number(err?.response?.status);
  if (Number.isFinite(status) && status > 0) {
    if (status === 429) {
      const ra = parseInt(String(err.response?.headers?.['retry-after'] ?? ''), 10);
      return { retry: true, code: 'rate_limited', waitMs: Math.min(Number.isFinite(ra) && ra > 0 ? ra : 10, 300) * 1000 };
    }
    if (status >= 500) return { retry: true, code: 'hubspot_unavailable' };
    if (status === 401) return { retry: true, code: 'reconnect_required' };
    if (status === 403) return { retry: false, code: 'scope_missing' };
    if (status === 404) return { retry: false, code: 'contact_not_found' };
    if (status === 400 || status === 422) return { retry: false, code: 'invalid_property' };
    return { retry: false, code: `http_${status}` };
  }
  if (err?.isAxiosError || typeof err?.code === 'string') return { retry: true, code: 'network' };
  const msg = String(err?.message ?? '');
  if (/multiple hubspot accounts/i.test(msg)) return { retry: false, code: 'multiple_hubspot_accounts' };
  // Before the reconnect test: "account "<id>" not found. Please reconnect your account." means the chosen account is no longer connected at all.
  if (/not connected|not found/i.test(msg)) return { retry: false, code: 'no_hubspot' };
  if (/reconnect/i.test(msg)) return { retry: true, code: 'reconnect_required' };
  return { retry: true, code: 'error' };
}

const logFail = (id: string, code: string, err: any) => {
  const status = err?.response?.status ? ` http ${err.response.status}` : '';
  const category = typeof err?.response?.data?.category === 'string' ? ` ${String(err.response.data.category).slice(0, 40)}` : '';
  console.warn(`[hubspotActivity] event ${id.slice(0, 12)}: ${code}${status}${category}`);
};

async function propertyDefs(svc: HubSpotService, portal: string, names: string[]): Promise<Map<string, PropertyDef | null>> {
  const out = new Map<string, PropertyDef | null>();
  for (const name of [...new Set(names)]) {
    const key = `${portal}|${name}`;
    const hit = defCache.get(key);
    if (hit && hit.until > Date.now()) { out.set(name, hit.def); continue; }
    const def = await svc.getContactPropertyDefinition(name);
    if (defCache.size > 2000) defCache.clear();
    defCache.set(key, { def, until: Date.now() + DEF_TTL_MS });
    out.set(name, def);
  }
  return out;
}

const is403 = (e: any) => Number(e?.response?.status) === 403;
const is400 = (e: any) => [400, 422].includes(Number(e?.response?.status));

/** Claims one queued event and processes it. Never throws. Returns the outcome (or why it did not run). */
export async function runOne(id: string): Promise<string> {
  inFlight++;
  try {
    const item = await claimActivity(id, LEASE_MS);
    if (!item) return 'not_claimed';
    return await processItem(item);
  } catch (err) {
    console.warn(`[hubspotActivity] event ${id.slice(0, 12)} could not be run:`, (err as Error)?.name ?? 'Error');
    return 'store_error';
  } finally {
    inFlight--;
  }
}

async function finish(item: QueueItem, outcome: string, result: Record<string, string | number | boolean> = {}, extra: Parameters<typeof recordActivityOutcome>[2] = {}): Promise<string> {
  await finishActivity(item.id, outcome, result, item.claimedUntil);
  await recordActivityOutcome(item.scope, outcome, extra);
  return outcome;
}

/** A reason found by guard() to stop before a write. Never a HubSpot failure: no retry classification, no attempt mark cleared. */
class StopSignal extends Error {}
/** This holder lost its lease or a lock: it stops at once and leaves the item to whoever has it (or to the next sweep). */
class HoldLost extends StopSignal { constructor() { super('hold lost'); this.name = 'HoldLost'; } }
/** The try ran out of its time budget before a write: it is put back for a new try (with backoff, at most MAX_DEADLINES times). */
class DeadlineHit extends StopSignal { constructor() { super('deadline'); this.name = 'DeadlineHit'; } }
/** The operator switched the kill switch on while this try ran: nothing more is written; the event is held. */
class KillSwitchHeld extends StopSignal { constructor() { super('kill switch'); this.name = 'KillSwitchHeld'; } }

/** Tries that may run out of time before the event is given up as deadline_exhausted (backoff 5 s doubling, at most 10 minutes: about 2.5 h). */
export const MAX_DEADLINES = 20;
export const deadlineBackoffMs = (hits: number): number => Math.min(5_000 * 2 ** Math.max(0, hits - 1), 600_000);
/** A refusal with an answer (4xx, 429): the create certainly made nothing. A timeout, a network error or a 5xx may have made it. */
const definitelyNotCreated = (e: any) => { const st = Number(e?.response?.status); return Number.isFinite(st) && st > 0 && st < 500; };

async function processItem(item: QueueItem): Promise<string> {
  const started = Date.now();
  if (await isKillSwitchOn({ fresh: true })) { await deferActivity(item.id, Date.now() + KILL_DEFER_MS, 'kill_switch', item.claimedUntil); return 'kill_switch'; }
  const scopePause = pausedUntil.get(`scope:${item.scope}`) ?? 0;
  if (scopePause > Date.now()) { await deferActivity(item.id, scopePause, 'rate_limited', item.claimedUntil); return 'rate_limited'; }
  const personLock = await lockPerson(item.scope, item.address, LOCK_MS);
  if (!personLock) { await deferActivity(item.id, Date.now() + 20_000, 'lock_busy', item.claimedUntil); return 'lock_busy'; }
  const locks: HeldLock[] = [personLock];
  /** Right before every write: inside the time budget, the kill switch off (fresh read), and still holding the lease and every lock. */
  const guard = async () => {
    if (Date.now() - started > DEADLINE_MS) throw new DeadlineHit();
    if (await isKillSwitchOn({ fresh: true })) throw new KillSwitchHeld();
    if (!(await confirmHold(item.id, item.claimedUntil, locks))) throw new HoldLost();
    if (Date.now() - started > DEADLINE_MS) throw new DeadlineHit(); // again after the reads: no write STARTS past the deadline
  };
  let portal = `scope:${item.scope}`;
  try {
    const config = await getActivitySyncConfig(item.scope, { fresh: true });
    if (!config.enabled) return await finish(item, 'feature_off');
    // The HubSpot account is always the one an admin chose (the admin route pins it when enabling): a user may have several connected, and guessing
    // could write to the wrong portal. A config without one does nothing and says so.
    if (!config.hubspotAccountId) return await finish(item, 'no_hubspot_account_chosen');

    const svc = await HubSpotService.create(item.userId, config.hubspotAccountId);
    portal = svc.portalId ? `portal:${svc.portalId}` : portal;
    if ((pausedUntil.get(portal) ?? 0) > Date.now()) { await deferActivity(item.id, pausedUntil.get(portal)!, 'rate_limited', item.claimedUntil); return 'rate_limited'; }

    const mapped = item.kind === 'sent' ? config.mapping.map((m) => m.property) : [];
    // Search finds candidates and tells ambiguity; its property values may lag recent writes, so nothing is decided from them.
    const candidates = await svc.searchContactsForAddress(item.address, []);
    if (candidates.truncated) return await finish(item, 'ambiguous_contact', { truncated: true });
    let matches = exactMatches(candidates, item.address);
    let createdContact = false;
    if (matches.length === 0 && item.kind === 'sent' && config.createMissingContacts) {
      const made = await createMissingContact(svc, item, guard);
      if (made === 'not_a_lead') return await finish(item, 'contact_not_found', { createSkipped: 'not_a_lead' });
      if (made === 'ambiguous') return await finish(item, 'ambiguous_contact', { atCreate: true });
      matches = [{ id: made.id, properties: {} }];
      createdContact = made.created;
    }
    if (matches.length === 0) return await finish(item, 'contact_not_found');
    if (matches.length > 1) return await finish(item, 'ambiguous_contact', { matches: matches.length });

    const contactLock = await lockContact(portal, matches[0].id, LOCK_MS);
    if (!contactLock) { await deferActivity(item.id, Date.now() + 20_000, 'lock_busy', item.claimedUntil); return 'lock_busy'; }
    locks.push(contactLock);
    // The contact read directly (consistent), under its lock: the status and the fill-if-empty decisions are made from this.
    let contact: { id: string; properties: Record<string, any> };
    try {
      contact = await svc.getContactForActivity(matches[0].id, ['hs_lead_status', ...mapped]);
    } catch (err) {
      if (Number((err as any)?.response?.status) === 404) return await finish(item, 'contact_not_found');
      throw err;
    }
    if (exactMatches([contact], item.address).length !== 1) return await finish(item, 'contact_not_found'); // the address left the contact meanwhile

    const warnings: string[] = [];
    const skippedExisting: string[] = [];
    let statusFailed: string | undefined;
    let wrote = false;
    if (!item.statusDone) {
      const defs = await propertyDefs(svc, portal, ['hs_lead_status', ...mapped]);
      const plan = planContactWrite(item.kind, contact.properties, defs, config, new Date(Date.parse(item.at)), item.askedToStop === true);
      warnings.push(...plan.warnings);
      skippedExisting.push(...plan.skippedExisting);
      if (Object.keys(plan.properties).length) {
        try {
          await guard();
          await svc.patchContactProperties(contact.id, plan.properties);
          wrote = true;
        } catch (err) {
          if (err instanceof StopSignal) throw err;
          const c = classifyFailure(err);
          if (c.retry) throw err; // the whole item again (the timeline has not been tried yet)
          if (c.code === 'contact_not_found') return await finish(item, 'contact_not_found');
          // A refusal is not retried, and it must not cost the timeline entry (its own step, below). A mapped value the portal rejects must not
          // cost the status either: once more with the status alone.
          if (is400(err) && plan.properties.hs_lead_status && Object.keys(plan.properties).length > 1) {
            warnings.push('mapping_rejected');
            try {
              await guard();
              await svc.patchContactProperties(contact.id, { hs_lead_status: plan.properties.hs_lead_status });
              wrote = true;
            } catch (again) {
              if (again instanceof StopSignal) throw again;
              const c2 = classifyFailure(again);
              if (c2.retry) throw again;
              statusFailed = c2.code;
            }
          } else if (is400(err) && !plan.properties.hs_lead_status) {
            warnings.push('mapping_rejected');
          } else {
            statusFailed = c.code;
          }
        }
      }
      await saveProgress(item.id, { statusDone: true });
    }

    // The timeline entry: its own step, retried on its own (statusDone is kept), created at most once.
    let timelineMode: 'email' | 'note' | 'none' | undefined;
    let timelineId = item.timelineId;
    if (config.logTimeline && !timelineId) {
      const ts = Date.parse(item.at);
      if (item.timelineAttempted) {
        // An earlier create may have succeeded without our hearing it (a timeout, a 5xx): look before creating again (never two entries).
        try {
          timelineId = (await svc.findEngagementAt('emails', contact.id, ts)) ?? (await svc.findEngagementAt('notes', contact.id, ts)) ?? undefined;
        } catch (err) {
          if (!is403(err)) throw err;
          warnings.push('timeline_unverified'); // reading emails/notes is not granted: not created again, counted as its own outcome
          timelineMode = 'none';
        }
      }
      if (!timelineId && timelineMode !== 'none') {
        try {
          const r = await writeTimeline(svc, portal, contact.id, item, guard);
          timelineMode = r.mode;
          timelineId = r.id;
          if (r.mode === 'none') warnings.push('timeline_scope_missing');
        } catch (err) {
          if (!(err instanceof StopSignal) && definitelyNotCreated(err)) await saveProgress(item.id, { timelineAttempted: false });
          throw err;
        }
      }
      if (timelineId) { await saveProgress(item.id, { timelineId }); wrote = true; }
    }

    const outcome = warnings.includes('timeline_scope_missing') ? 'timeline_scope_missing'
      : statusFailed ? `status_failed:${statusFailed}`
      : warnings.includes('timeline_unverified') ? 'timeline_unverified'
      : wrote || createdContact ? 'done' : 'unchanged';
    await finishActivity(item.id, outcome, {
      contactId: contact.id, ...(createdContact ? { createdContact: true } : {}), ...(timelineId ? { timelineId } : {}), ...(warnings.length ? { warnings: warnings.join(',').slice(0, 500) } : {}),
      ...(skippedExisting.length ? { skippedExisting: skippedExisting.join(',').slice(0, 500) } : {}),
    }, item.claimedUntil);
    await recordActivityOutcome(item.scope, outcome, { ...(timelineMode ? { timelineMode } : {}), ...(warnings.length ? { warnings } : {}), ...(skippedExisting.length ? { skippedExisting: skippedExisting.length } : {}), ...(createdContact ? { createdContact: true } : {}) });
    if (warnings.length) console.warn(`[hubspotActivity] event ${item.id.slice(0, 12)}: ${outcome} with ${warnings.join(',')}`);
    return outcome;
  } catch (err) {
    if (err instanceof HoldLost) {
      console.warn(`[hubspotActivity] event ${item.id.slice(0, 12)}: lease or lock lost before a write; stopped (another holder or the next sweep finishes it)`);
      return 'hold_lost';
    }
    if (err instanceof KillSwitchHeld) {
      // Held, not lost: progress already saved stands; the rest is written once the switch is off. The try is given back.
      await deferActivity(item.id, Date.now() + KILL_DEFER_MS, 'kill_switch', item.claimedUntil);
      return 'kill_switch';
    }
    if (err instanceof DeadlineHit) {
      const hits = (item.deadlines ?? 0) + 1;
      if (hits >= MAX_DEADLINES) {
        console.warn(`[hubspotActivity] event ${item.id.slice(0, 12)}: out of time on ${hits} tries; given up`);
        return await finish(item, 'deadline_exhausted', { deadlines: hits });
      }
      console.warn(`[hubspotActivity] event ${item.id.slice(0, 12)}: out of time before a write; put back (${hits})`);
      await rescheduleActivity(item.id, Date.now() + deadlineBackoffMs(hits), 'deadline', item.claimedUntil, { countDeadline: true });
      return 'retry:deadline';
    }
    const c = classifyFailure(err);
    logFail(item.id, c.code, err);
    if (c.code === 'rate_limited' && c.waitMs) pausedUntil.set(portal, Date.now() + c.waitMs);
    if (c.retry && item.tries < MAX_TRIES) {
      const wait = Math.max(c.waitMs ?? 0, BACKOFF_MS[Math.min(item.tries - 1, BACKOFF_MS.length - 1)] ?? BACKOFF_MS[0]);
      await rescheduleActivity(item.id, Date.now() + wait, c.code, item.claimedUntil);
      return `retry:${c.code}`;
    }
    return await finish(item, c.retry ? `failed:${c.code}` : c.code);
  } finally {
    for (const l of locks.reverse()) await l.release();
  }
}

const LEAD_FIELD_MAX = 200;
/** The sender's own lead for this address, newest first (the index is cross-tenant: only rows owned by the event's user count), or null. */
async function findOwnLead(userId: string, address: string): Promise<Record<string, any> | null> {
  const rows = await crmDb.findAllLeadsByEmail(address, 1, (lead: any) => lead?.userId === userId && String(lead?.email ?? '').trim().toLowerCase() === address, { quietCap: true });
  return (rows[0] as Record<string, any> | undefined) ?? null;
}

/** HubSpot contact properties from our lead: email plus the name, company and job title it has (trimmed, capped). */
export function contactPropertiesFromLead(address: string, lead: Record<string, any>): Record<string, string> {
  const out: Record<string, string> = { email: address };
  const pick = (hubspot: string, value: unknown) => { if (typeof value === 'string' && value.trim()) out[hubspot] = value.trim().slice(0, LEAD_FIELD_MAX); };
  pick('firstname', lead.firstName);
  pick('lastname', lead.lastName);
  pick('company', lead.company);
  pick('jobtitle', lead.title);
  return out;
}

/** "Contact already exists. Existing ID: 301" (HubSpot's 409 for an email another contact already has): that contact's id. */
const existingIdOf = (err: any): string | null => {
  if (Number(err?.response?.status) !== 409) return null;
  const m = /Existing ID:\s*(\d{1,20})/i.exec(String(err?.response?.data?.message ?? ''));
  return m ? m[1] : null;
};

/**
 * createMissingContacts (send events only): no contact holds the address. Creates one from the sender's own lead, never for an address that is
 * not one. Once only across retries: search again by the exact address right before creating (search lags writes), and HubSpot itself refuses
 * a second contact with the same email (409, read as the match). Runs under the person lock and the hold check (guard).
 */
async function createMissingContact(svc: HubSpotService, item: QueueItem, guard: () => Promise<void>): Promise<{ id: string; created: boolean } | 'not_a_lead' | 'ambiguous'> {
  const lead = await findOwnLead(item.userId, item.address);
  if (!lead) return 'not_a_lead';
  const again = await svc.searchContactsForAddress(item.address, []);
  const found = exactMatches(again, item.address);
  if (again.truncated || found.length > 1) return 'ambiguous';
  if (found.length === 1) return { id: found[0].id, created: false };
  await guard();
  try {
    return { id: await svc.createContactForActivity(contactPropertiesFromLead(item.address, lead)), created: true };
  } catch (err) {
    const existing = existingIdOf(err);
    if (existing) return { id: existing, created: false };
    throw err; // a timeout or 5xx is retried: the retry finds the contact (search, or the 409) instead of creating a second one
  }
}

/** Email engagement when the portal accepts it; a note when it refuses (403); nothing when it refuses notes too. `guard` runs before each create. */
async function writeTimeline(svc: HubSpotService, portal: string, contactId: string, item: QueueItem, guard: () => Promise<void>): Promise<{ mode: 'email' | 'note' | 'none'; id?: string }> {
  const granted = svc.grantedScopes;
  const emailKnownRefused = (emailRefusedUntil.get(portal) ?? 0) > Date.now() && !granted?.includes('crm.objects.emails.write');
  if (!emailKnownRefused) {
    await guard();
    await saveProgress(item.id, { timelineAttempted: true });
    try {
      const id = await svc.createEmailEngagement(contactId, emailEngagementProperties(item));
      if (id) return { mode: 'email', id };
    } catch (err) {
      if (!is403(err)) throw err;
      emailRefusedUntil.set(portal, Date.now() + EMAIL_REFUSED_MS);
    }
  }
  await guard();
  await saveProgress(item.id, { timelineAttempted: true });
  try {
    const id = await svc.createNoteEngagement(contactId, noteEngagementProperties(item));
    return id ? { mode: 'note', id } : { mode: 'none' };
  } catch (err) {
    if (is403(err)) return { mode: 'none' };
    throw err;
  }
}

let sweeping = false;
/** One pass over due events (the ones not processed at notify time, retries, and anything a crashed instance left). Never throws. */
export async function runHubSpotActivitySweep(limit = 50): Promise<{ processed: number }> {
  if (sweeping) return { processed: 0 };
  sweeping = true;
  let processed = 0;
  try {
    if (await isKillSwitchOn()) return { processed };
    for (const item of await dueActivities(limit)) {
      const outcome = await runOne(item.id);
      if (outcome !== 'not_claimed') processed++;
    }
  } catch (err) {
    console.warn('[hubspotActivity] sweep failed:', (err as Error)?.name ?? 'Error');
  } finally {
    sweeping = false;
  }
  return { processed };
}

// ─── Validation for the admin route ─────────────────────────────────────

/**
 * Checks a config against the portal (reads only): hs_lead_status has ATTEMPTED_TO_CONTACT and CONNECTED, and every mapped property
 * exists, is writable and accepts this month's value. Returns problems (empty = valid) and what the timeline will be written as.
 */
export async function validateAgainstPortal(svc: HubSpotService, config: Pick<ActivitySyncConfig, 'mapping' | 'timeZone'>): Promise<{ problems: string[]; timeline: 'email' | 'email_or_note_unverified'; grantedScopes?: readonly string[] }> {
  const defs = new Map<string, PropertyDef | null>();
  for (const name of ['hs_lead_status', ...config.mapping.map((m) => m.property)]) defs.set(name, await svc.getContactPropertyDefinition(name));
  const problems: string[] = [];
  const ls = defs.get('hs_lead_status');
  for (const want of [STATUS_ATTEMPTED, STATUS_CONNECTED]) if (!ls?.options.some((o) => o.value.toUpperCase() === want)) problems.push(`hs_lead_status has no ${want} option`);
  const plan = planContactWrite('sent', {}, defs, config, new Date());
  problems.push(...plan.warnings.filter((w) => w !== 'lead_status_option_missing'));
  const granted = svc.grantedScopes;
  if (granted && !granted.includes('crm.objects.contacts.write')) problems.push('the HubSpot connection was not granted crm.objects.contacts.write');
  return { problems, timeline: granted?.includes('crm.objects.emails.write') ? 'email' : 'email_or_note_unverified', ...(granted ? { grantedScopes: granted } : {}) };
}

/**
 * What the feature does for this user's account, read-only (Emma's ACTIVITY_SYNC GET_STATUS). No addresses, ids of contacts or tokens: the config,
 * the operator switch and the last outcomes.
 */
export async function getHubSpotActivityView(userId: string): Promise<Record<string, unknown>> {
  const scope = await scopeOf(userId);
  const [config, status, killSwitch] = await Promise.all([getActivitySyncConfig(scope), getActivitySyncStatus(scope), isKillSwitchOn()]);
  return {
    enabled: config.enabled,
    paused_by_operator: killSwitch,
    hubspot_portal_id: config.hubspotAccountId ?? null,
    log_timeline: config.logTimeline,
    create_missing_contacts: config.createMissingContacts,
    time_zone: config.timeZone,
    mapping: config.mapping,
    lead_status_rule: 'Sent outreach sets Lead Status to Attempted to contact (only from empty, New or Open); a detected reply sets Connected (only from empty, New, Open or Attempted to contact); a reply asking to stop sets Unqualified (only from empty, New, Open or Attempted to contact) and is logged as "Asked to stop (detected by AgentWeb)". Any other status is never changed.',
    contact_rule: config.createMissingContacts
      ? 'A sent email to one of your leads who has no HubSpot contact creates one (email, name, company, job title). Replies never create contacts; an address on more than one contact is never written.'
      : 'Contacts are never created: an address with no HubSpot contact is skipped. An address on more than one contact is never written.',
    last_event_at: status.lastEventAt ?? null,
    last_outcome: status.lastOutcome ?? null,
    last_success_at: status.lastSuccessAt ?? null,
    last_failure_at: status.lastFailureAt ?? null,
    last_failure_code: status.lastFailureCode ?? null,
    last_warnings: status.lastWarnings ?? [],
    timeline_mode: status.timelineMode ?? null,
    counts: status.counts ?? {},
  };
}
