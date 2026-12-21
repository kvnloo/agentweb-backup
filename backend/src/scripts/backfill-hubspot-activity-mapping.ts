/**
 * One-off, operator-run: fills the account's mapped HubSpot properties (e.g. lead_source___campaign = "AgentWeb", outreach_campaign =
 * "AgentWeb Email <Month YYYY>") on HubSpot contacts AgentWeb already emailed, before the live activity sync existed.
 *
 *   npx ts-node --transpile-only src/scripts/backfill-hubspot-activity-mapping.ts --user <userId>            dry run (default): counts only
 *   npx ts-node --transpile-only src/scripts/backfill-hubspot-activity-mapping.ts --user <userId> --apply    writes
 *   [--app-source-id <id>]   the AgentWeb HubSpot app id whose created contacts are reported (default 42952843); --app-source-id none skips it
 *
 *   [--emails-file <path>]   extra operator-verified addresses, one per line, optionally ",YYYY-MM" (the month of the email); blank lines and
 *                            lines starting with # are ignored
 *
 * Inputs (written, after matching): the union of every record that AgentWeb emailed a person, deduplicated by address; the month is that of the
 * latest record for the person, in the account's time zone:
 *   enrollments      AW-SequenceEnrollments of the user's sequences with lastEmailSentAt (addresses in emailSends[].to, else leadEmail)
 *   sentMessages     AW-SentMessages rows of the user (orgId = "USER#<userId>", and the user's org when there is one, filtered to the user),
 *                    sk begins_with "SENT#", channel email, written by sendAsSender, at `sentAt`. A row stores To, Cc and Bcc in one `recipients`
 *                    list and does not say whether the send was outreach, so this source is narrowed instead: an address counts only when
 *                    it is a lead in one of the user's own lists (a Cc'd colleague, a test send to staff or a Bcc copy is not)
 *   leadEngagements  AW-Leads rows in the user's own lists: each `custom.email_sent` engagement (its createdAt) on the lead's email
 *   emailsFile       --emails-file lines; a line without a month takes the latest month from the other sources, or is skipped (noMonth)
 * Reported, never written: contacts AgentWeb's HubSpot app CREATED (HubSpot search hs_object_source_id = app id), split into also-emailed and
 * never-emailed, because "AgentWeb Email <Month>" on a contact that was never emailed would be false.
 * Excluded from every source: the account's own sender mailboxes and the user's own address, and any address at their company domains
 * (free-mail domains such as gmail.com are not treated as company domains). Excluded counts are reported by reason.
 * Every address is matched against existing HubSpot contacts only: nothing is created. The matched contact is read directly (not from search,
 * which lags), and with --apply it is written under the same per-contact lock the live sync takes, so the two never interleave.
 * With --apply the run refuses to start while the kill switch is on (a dry run still reports). Opening the HubSpot connection may refresh
 * its token, which writes the new token to the database: that is the only write a dry run can cause.
 * Writes follow each mapping's mode, like the live sync: if_empty (default) fills only an empty value and never replaces another value
 * (counted skipped_existing); overwrite replaces it. Never changes hs_lead_status, never logs on a timeline, never creates a contact.
 * Matching is the live sync's (primary or additional email, exact; two matches = ambiguous, skipped). Idempotent. Prints counts only.
 *
 * Undo. With --apply every write is first appended to a local undo file (JSON lines: portal, contact id, property, previous value, new value;
 * no addresses), created new with owner-only permissions, named hubspot-backfill-undo-<portal>-<time>.jsonl, in an owner-only (700) directory
 * OUTSIDE any git checkout: --undo-dir <dir>, default $HOME/.agentweb-hubspot-undo. A directory inside a git checkout is refused (the file
 * holds contact ids and previous values and must never be committed). Keep the file until the run is confirmed good; on a server, copy it off
 * before the next deploy replaces the instance. A row is written before its PATCH, so a crash in between leaves a row whose value was never
 * written; the undo skips it (the current value differs).
 *   ... --user <userId> --undo <file>            dry run: counts what would be restored
 *   ... --user <userId> --undo <file> --apply    restores each previous value ONLY where the contact still holds exactly what the backfill
 *                                                wrote (a value changed since, by a person or the live sync, is left alone and counted), under
 *                                                the same contact lock. Rows of another portal, and rows for a property that is not in the
 *                                                account's current mapping, are refused. The kill switch does not block an undo (an operator
 *                                                may need to undo while the live sync is held). Compare-by-value: if the live sync later wrote
 *                                                the very same value (e.g. the same month), the undo cannot tell and restores the previous one.
 * Needs the account's mapping and HubSpot account to be set (admin route); the account need not be switched on. Run only with the owner's
 * explicit OK (a bulk write to a customer's CRM; CLAUDE.md: data-plane backfills need Harsha before they run).
 */
import AWS from 'aws-sdk';
import { HubSpotService } from '../services/hubspotService';
import { dripSequenceDb, type SequenceEnrollment } from '../services/dripSequenceDb';
import { scopeOf, stopAddress } from '../services/outreachStopStore';
import { getActivitySyncConfig, isKillSwitchOn, PROTECTED_PROPERTIES } from '../services/hubspotActivitySettings';
import { LOCK_MS } from '../services/hubspotActivitySync';
import { lockContact } from '../services/hubspotActivityStore';
import { isCompanyEmail } from '../utils/validation';
import { exactMatches, planMappingWrite, splitAddresses, type PropertyDef } from '../services/hubspotActivitySync';
import { crmDb, userDb } from '../services/db';
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, statSync } from 'fs';
import { homedir } from 'os';
import { dirname, join, relative, resolve } from 'path';

const TABLE_PREFIX = process.env.NODE_ENV === 'development' ? 'Dev-' : '';
const ENROLLMENTS_TABLE = `${TABLE_PREFIX}AW-SequenceEnrollments`;
const SENT_MESSAGES_TABLE = process.env.SENT_MESSAGES_TABLE || `${TABLE_PREFIX}AW-SentMessages`;
const MAX_FILE_LINES = 20_000;
const PAUSE_MS = 600; // two searches per person; HubSpot's search API allows 5 a second per portal

export const AGENTWEB_HUBSPOT_APP_ID = '42952843';

export interface BackfillCounts {
  /** Distinct addresses per source, the union, and how many came from one source only. */
  inputs: {
    perSource: Record<SourceName, number>; onlyIn: Record<SourceName, number>; union: number; inSeveralSources: number; file?: EmailsFileReport;
    /** Left out before matching, by reason. */
    excluded?: Exclusions;
  };
  /** Emailed people, by what happened to their contact (each person counted once). */
  wouldSet: number; skippedExisting: number; alreadySet: number; notFound: number; ambiguous: number; failed: number; lockBusy: number;
  written: number;
  /** --apply: the local undo file every write was recorded in BEFORE it was made (contact id, property, previous value, new value). */
  undoFile?: string;
  perProperty: Record<string, { wouldSet: number; skippedExisting: number; alreadySet: number }>;
  warnings: Record<string, number>;
  /** Contacts AgentWeb's HubSpot app created: reported only. */
  createdByApp: { sourceId: string; total: number; alsoEmailed: number; neverEmailed: number; capped: boolean } | { sourceId: string; unavailable: string } | null;
}

export type SourceName = 'enrollments' | 'sentMessages' | 'leadEngagements' | 'emailsFile';
export const SOURCE_NAMES: SourceName[] = ['enrollments', 'sentMessages', 'leadEngagements', 'emailsFile'];
/** address -> time (ms) of the latest email to it known to that source. */
export type People = Map<string, number>;
export interface EmailsFileReport { lines: number; withMonth: number; withoutMonth: number; noMonth: number; invalidLines: number[] }

const note = (people: People, raw: unknown, at: number) => {
  const address = stopAddress(raw);
  if (address && Number.isFinite(at)) people.set(address, Math.max(people.get(address) ?? 0, at));
};
const defaultDb = () => new AWS.DynamoDB.DocumentClient({ region: process.env.AWS_REGION || 'us-west-2' });

/** Sequence enrollments: the people a user's sequences emailed. */
export async function enrollmentPeople(userId: string, db: AWS.DynamoDB.DocumentClient = defaultDb()): Promise<People> {
  const people: People = new Map();
  for (const seq of await dripSequenceDb.listSequences(userId)) {
    let start: AWS.DynamoDB.DocumentClient.Key | undefined;
    do {
      const page = await db.query({
        TableName: ENROLLMENTS_TABLE, IndexName: 'sequenceId-status-index', KeyConditionExpression: 'sequenceId = :sid',
        ExpressionAttributeValues: { ':sid': seq.sequenceId }, ...(start ? { ExclusiveStartKey: start } : {}),
      }).promise();
      for (const e of (page.Items ?? []) as SequenceEnrollment[]) {
        const sentAt = Date.parse(e.lastEmailSentAt ?? '');
        if (!Number.isFinite(sentAt)) continue; // never emailed
        const addresses = Array.isArray(e.emailSends) && e.emailSends.length ? e.emailSends.map((x) => x.to) : [e.leadEmail];
        for (const a of addresses) note(people, a, sentAt);
      }
      start = page.LastEvaluatedKey;
    } while (start);
  }
  return people;
}

/** AW-SentMessages: every successful send through sendAsSender (Emma's direct sends included), recorded since the sent-message ledger existed. */
export interface Exclusions { sentMessagesOtherRows: number; sentMessagesNotALead: number; ownMailboxOrDomain: number }

export async function sentMessagePeople(userId: string, db: AWS.DynamoDB.DocumentClient = defaultDb(), orgId?: string | null, skipped = { rows: 0 }): Promise<People> {
  const people: People = new Map();
  const org = orgId === undefined ? ((await userDb.getUserById(userId)) as any)?.orgId : orgId;
  for (const partition of [...new Set([`USER#${userId}`, ...(org ? [String(org)] : [])])]) {
    let start: AWS.DynamoDB.DocumentClient.Key | undefined;
    do {
      const page = await db.query({
        TableName: SENT_MESSAGES_TABLE, KeyConditionExpression: 'orgId = :o AND begins_with(sk, :p)',
        ExpressionAttributeValues: { ':o': partition, ':p': 'SENT#' }, ...(start ? { ExclusiveStartKey: start } : {}),
      }).promise();
      for (const row of page.Items ?? []) {
        // An org partition holds every member's sends: only this user's, only email, only sendAsSender's.
        if (row.userId !== userId || row.channel !== 'email' || !String(row.adapter ?? '').startsWith('sendAsSender')) { skipped.rows++; continue; }
        const at = Date.parse(row.sentAt ?? '');
        for (const a of splitAddresses(row.recipients)) note(people, a, at);
      }
      start = page.LastEvaluatedKey;
    } while (start);
  }
  return people;
}

/** Leads in the user's own lists with a `custom.email_sent` engagement (sends recorded on the lead by hand or by Emma). */
export async function leadEngagementPeople(
  userId: string,
  crm: { getLeadListsByUserId(u: string): Promise<any[]>; getAllLeadsByListId(l: string): Promise<any[]> } = crmDb as any,
  leadAddresses: Set<string> = new Set(),
): Promise<People> {
  const people: People = new Map();
  for (const list of (await crm.getLeadListsByUserId(userId)) ?? []) {
    if (!list?.listId) continue;
    for (const lead of (await crm.getAllLeadsByListId(String(list.listId))) ?? []) {
      const own = stopAddress(lead?.email);
      if (own) leadAddresses.add(own);
      for (const e of Array.isArray(lead?.engagements) ? lead.engagements : []) {
        if (e?.eventType !== 'custom.email_sent') continue;
        note(people, lead.email, Date.parse(e.createdAt ?? e.eventData?.timestamp ?? e.eventData?.sentAt ?? ''));
      }
    }
  }
  return people;
}

/** A month given as YYYY-MM, as an instant inside that month in every time zone (the 15th, noon UTC). */
const monthInstant = (ym: string) => Date.parse(`${ym}-15T12:00:00Z`);

/**
 * --emails-file: one address per line, optionally ",YYYY-MM". Lines without a month are returned in `undated` (they take the latest month
 * from the other sources). Bad lines are reported by number only, never echoed.
 */
export function parseEmailsFile(text: string): { dated: People; undated: Set<string>; report: EmailsFileReport } {
  const dated: People = new Map();
  const undated = new Set<string>();
  const report: EmailsFileReport = { lines: 0, withMonth: 0, withoutMonth: 0, noMonth: 0, invalidLines: [] };
  const lines = text.split(/\r?\n/);
  if (lines.length > MAX_FILE_LINES) throw new Error(`--emails-file has more than ${MAX_FILE_LINES} lines`);
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    report.lines++;
    const [addr, month, ...rest] = line.split(',').map((x) => x.trim());
    const address = stopAddress(addr);
    if (!address || rest.length || (month !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))) { report.invalidLines.push(i + 1); return; }
    if (month) { report.withMonth++; dated.set(address, Math.max(dated.get(address) ?? 0, monthInstant(month))); }
    else { report.withoutMonth++; undated.add(address); }
  });
  return { dated, undated, report };
}

/** The union of the sources, deduplicated by address, each person at the latest time any source knows. */
export function unionPeople(
  sources: Partial<Record<SourceName, People>>,
  undated: Set<string> = new Set(),
): { people: People; inputs: BackfillCounts['inputs']; noMonth: number } {
  const people: People = new Map();
  const seenIn = new Map<string, Set<SourceName>>();
  const mark = (a: string, s: SourceName) => { const set = seenIn.get(a) ?? new Set(); set.add(s); seenIn.set(a, set); };
  for (const name of SOURCE_NAMES) {
    for (const [a, at] of sources[name] ?? []) { people.set(a, Math.max(people.get(a) ?? 0, at)); mark(a, name); }
  }
  let noMonth = 0;
  for (const a of undated) {
    mark(a, 'emailsFile');
    if (!people.has(a)) { noMonth++; seenIn.delete(a); }
  }
  const perSource = Object.fromEntries(SOURCE_NAMES.map((n) => [n, 0])) as Record<SourceName, number>;
  const onlyIn = Object.fromEntries(SOURCE_NAMES.map((n) => [n, 0])) as Record<SourceName, number>;
  let several = 0;
  for (const set of seenIn.values()) {
    for (const n of set) perSource[n]++;
    if (set.size === 1) onlyIn[[...set][0]]++; else several++;
  }
  return { people, inputs: { perSource, onlyIn, union: people.size, inSeveralSources: several }, noMonth };
}

/** The account's own mailboxes (CRM senders, the user's own address) and their company domains: never written as "emailed by AgentWeb". */
export async function ownAddresses(userId: string): Promise<{ mailboxes: Set<string>; domains: Set<string> }> {
  const mailboxes = new Set<string>();
  const user = (await userDb.getUserById(userId)) as any;
  for (const a of [user?.email]) { const x = stopAddress(a); if (x) mailboxes.add(x); }
  try {
    const { loadSenderConfig } = await import('../services/crmSenderService');
    for (const s of (await loadSenderConfig(userId)).senders ?? []) { const x = stopAddress((s as any)?.email); if (x) mailboxes.add(x); }
  } catch { /* no sender config: the user's own address still counts */ }
  return { mailboxes, domains: companyDomainsOf(mailboxes) };
}
export const companyDomainsOf = (mailboxes: Iterable<string>): Set<string> => new Set([...mailboxes].filter(isCompanyEmail).map((a) => a.slice(a.lastIndexOf('@') + 1)));

/** sentMessages narrowed to leads of the user's own lists. Pure. */
export function onlyLeads(people: People, leadAddresses: Set<string>): { kept: People; dropped: number } {
  const kept: People = new Map();
  let dropped = 0;
  for (const [a, at] of people) { if (leadAddresses.has(a)) kept.set(a, at); else dropped++; }
  return { kept, dropped };
}

/** The union without the account's own mailboxes and company domains. Pure. */
export function withoutOwn(people: People, own: { mailboxes: Set<string>; domains: Set<string> }): { kept: People; dropped: number } {
  const kept: People = new Map();
  let dropped = 0;
  for (const [a, at] of people) {
    if (own.mailboxes.has(a) || own.domains.has(a.slice(a.lastIndexOf('@') + 1))) dropped++;
    else kept.set(a, at);
  }
  return { kept, dropped };
}

/** Every source, read live (sentMessages already narrowed to leads). */
export async function readSources(userId: string, emailsFile?: string): Promise<{
  sources: Partial<Record<SourceName, People>>; undated: Set<string>; file?: EmailsFileReport; own: { mailboxes: Set<string>; domains: Set<string> };
  excluded: Omit<Exclusions, 'ownMailboxOrDomain'>;
}> {
  const db = defaultDb();
  const leadAddresses = new Set<string>();
  const leadEngagements = await leadEngagementPeople(userId, crmDb as any, leadAddresses);
  const skipped = { rows: 0 };
  const narrowed = onlyLeads(await sentMessagePeople(userId, db, undefined, skipped), leadAddresses);
  const sources: Partial<Record<SourceName, People>> = { enrollments: await enrollmentPeople(userId, db), sentMessages: narrowed.kept, leadEngagements };
  const excluded = { sentMessagesOtherRows: skipped.rows, sentMessagesNotALead: narrowed.dropped };
  const own = await ownAddresses(userId);
  if (!emailsFile) return { sources, undated: new Set(), own, excluded };
  const parsed = parseEmailsFile(readFileSync(emailsFile, 'utf8'));
  sources.emailsFile = parsed.dated;
  return { sources, undated: parsed.undated, file: parsed.report, own, excluded };
}

/** One recorded write: enough to put the previous value back, and nothing about the person. */
export interface UndoRow { portal: string; contactId: string; property: string; previous: string; value: string }

/** A new undo file (refuses to overwrite one), owner-only; returns the append function. Each row is on disk before the write it records. */
export function openUndoFile(path: string): (row: UndoRow) => void {
  closeSync(openSync(path, 'wx', 0o600));
  return (row) => appendFileSync(path, `${JSON.stringify(row)}\n`);
}

export const DEFAULT_UNDO_DIR = join(homedir(), '.agentweb-hubspot-undo');

/** The git checkout that contains `path` (a `.git` in it or any parent), or null. */
export function gitCheckoutOf(path: string): string | null {
  let dir = resolve(path);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** The real path of `path` (symlinks resolved), for a path that may not exist yet: its nearest existing ancestor's real path, plus the rest. */
function realPathOf(path: string): string {
  let existing = resolve(path);
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  return join(realpathSync(existing), relative(existing, resolve(path)));
}

/**
 * The undo directory, made ready, or a throw. Its REAL path (a symlink into a checkout is refused) must be outside every git checkout. A missing
 * directory is created owner-only (700). An existing one is never changed: it must already be a directory owned by this user with no group or
 * world access (so `--undo-dir /tmp`, or a shared directory, is refused rather than locked down).
 */
export function prepareUndoDir(dir: string): string {
  const real = realPathOf(dir);
  const repo = gitCheckoutOf(real);
  if (repo) throw new Error(`The undo directory ${real} is inside a git checkout (${repo}); use --undo-dir with a private directory outside it.`);
  const mine = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (existsSync(real)) {
    const st = statSync(real);
    if (!st.isDirectory() || (mine !== undefined && st.uid !== mine) || (st.mode & 0o077) !== 0) {
      throw new Error(`The undo directory ${real} already exists and is not a private (700) directory owned by you; choose another --undo-dir.`);
    }
    return real;
  }
  mkdirSync(real, { recursive: true, mode: 0o700 });
  chmodSync(real, 0o700); // only the directory just created (the umask may have narrowed the mode; never widens it)
  return real;
}

const UNDO_PROPERTY = /^[a-z][a-z0-9_]{0,99}$/;
/** Parses an undo file; any malformed line refuses the whole file (an undo must not half-understand what it restores). */
export function parseUndoFile(text: string): UndoRow[] {
  const rows: UndoRow[] = [];
  const bad: number[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    try {
      const v = JSON.parse(line);
      const ok = v && typeof v === 'object' && typeof v.portal === 'string' && /^\d{1,20}$/.test(v.portal) && typeof v.contactId === 'string' && /^\d{1,20}$/.test(v.contactId)
        && typeof v.property === 'string' && UNDO_PROPERTY.test(v.property) && !PROTECTED_PROPERTIES.has(v.property)
        && typeof v.previous === 'string' && v.previous.length <= 10_000 && typeof v.value === 'string' && v.value.length <= 10_000;
      if (ok) rows.push({ portal: v.portal, contactId: v.contactId, property: v.property, previous: v.previous, value: v.value });
      else bad.push(i + 1);
    } catch { bad.push(i + 1); }
  });
  if (bad.length) throw new Error(`undo file: malformed line(s) ${bad.slice(0, 20).join(', ')}${bad.length > 20 ? ', ...' : ''}`);
  return rows;
}

export interface UndoCounts { rows: number; contacts: number; wouldRestore: number; restored: number; changedSince: number; otherPortal: number; notMapped: number; notFound: number; lockBusy: number; failed: number }

/** Puts back the previous values of an undo file where the contact still holds exactly what the backfill wrote. Dry run unless `apply`. */
export async function undoBackfill(userId: string, apply: boolean, rows: UndoRow[], deps: { svc?: HubSpotService; pauseMs?: number } = {}): Promise<UndoCounts> {
  const scope = await scopeOf(userId);
  const config = await getActivitySyncConfig(scope, { fresh: true });
  if (!config.hubspotAccountId) throw new Error('This account has no HubSpot account chosen (hubspotAccountId).');
  const svc = deps.svc ?? (await HubSpotService.create(userId, config.hubspotAccountId));
  const portalId = String(svc.portalId ?? '');
  const counts: UndoCounts = { rows: rows.length, contacts: 0, wouldRestore: 0, restored: 0, changedSince: 0, otherPortal: 0, notMapped: 0, notFound: 0, lockBusy: 0, failed: 0 };
  const mapped = new Set(config.mapping.map((m) => m.property)); // only what the backfill can have written
  const byContact = new Map<string, UndoRow[]>();
  for (const row of rows) {
    if (!portalId || row.portal !== portalId) { counts.otherPortal++; continue; }
    if (!mapped.has(row.property)) { counts.notMapped++; continue; }
    byContact.set(row.contactId, [...(byContact.get(row.contactId) ?? []), row]);
  }
  counts.contacts = byContact.size;
  const pause = deps.pauseMs ?? PAUSE_MS;
  for (const [contactId, list] of byContact) {
    let release: (() => Promise<void>) | undefined;
    try {
      if (apply) {
        const lock = await lockContact(`portal:${portalId}`, contactId, LOCK_MS);
        if (!lock) { counts.lockBusy++; continue; }
        release = lock.release;
      }
      let current: Record<string, any>;
      try {
        current = { ...(await svc.getContactForActivity(contactId, [...new Set(list.map((r) => r.property))])).properties };
      } catch (err: any) {
        if (Number(err?.response?.status) === 404) { counts.notFound++; continue; }
        throw err;
      }
      const patch: Record<string, string> = {};
      // Newest first, so several writes to one property unwind in order.
      for (const row of [...list].reverse()) {
        if (String(current[row.property] ?? '') !== row.value) { counts.changedSince++; continue; }
        patch[row.property] = row.previous;
        current[row.property] = row.previous;
      }
      const n = Object.keys(patch).length;
      counts.wouldRestore += n;
      if (apply && n) { await svc.patchContactProperties(contactId, patch); counts.restored += n; }
    } catch (err: any) {
      counts.failed++;
      console.warn(`[backfill undo] one contact failed: ${err?.response?.status ? `http ${err.response.status}` : err?.name ?? 'Error'}`);
    } finally {
      if (release) await release();
      if (pause) await new Promise((res) => setTimeout(res, pause));
    }
  }
  return counts;
}

export async function backfill(
  userId: string,
  apply: boolean,
  deps: {
    svc?: HubSpotService; pauseMs?: number; appSourceId?: string | null; emailsFile?: string;
    /** --apply: the private directory the undo file is created in (default DEFAULT_UNDO_DIR). Tests inject a recorder instead. */
    undoDir?: string; undoLog?: (row: UndoRow) => void;
    /** Injected instead of reading the live sources (tests). */
    sources?: Partial<Record<SourceName, People>>; undated?: Set<string>; file?: EmailsFileReport;
    own?: { mailboxes: Set<string>; domains: Set<string> }; excluded?: Omit<Exclusions, 'ownMailboxOrDomain'>;
  } = {},
): Promise<BackfillCounts> {
  const scope = await scopeOf(userId);
  const config = await getActivitySyncConfig(scope, { fresh: true });
  if (!config.mapping.length) throw new Error('This account has no property mapping set (PUT /api/admin/hubspot-activity-sync/:userId).');
  if (!config.hubspotAccountId) throw new Error('This account has no HubSpot account chosen (hubspotAccountId); set it with the admin route first.');
  const killSwitch = await isKillSwitchOn({ fresh: true });
  if (apply && killSwitch) throw new Error('The HubSpot activity sync kill switch is on: --apply refused (a dry run still works).');
  const svc = deps.svc ?? (await HubSpotService.create(userId, config.hubspotAccountId));
  const portal = svc.portalId ? `portal:${svc.portalId}` : `scope:${scope}`; // the live sync's contact-lock key
  let undoLog = deps.undoLog;
  let undoFile: string | undefined;
  if (apply && !undoLog) {
    if (!svc.portalId) throw new Error('The HubSpot connection has no portal id: --apply refused (the undo file needs it).');
    undoFile = join(prepareUndoDir(deps.undoDir ?? DEFAULT_UNDO_DIR), `hubspot-backfill-undo-${svc.portalId}-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
    undoLog = openUndoFile(undoFile);
  }
  const defs = new Map<string, PropertyDef | null>();
  for (const m of config.mapping) defs.set(m.property, await svc.getContactPropertyDefinition(m.property));
  const read = deps.sources
    ? { sources: deps.sources, undated: deps.undated ?? new Set<string>(), file: deps.file, own: deps.own ?? { mailboxes: new Set<string>(), domains: new Set<string>() }, excluded: deps.excluded ?? { sentMessagesOtherRows: 0, sentMessagesNotALead: 0 } }
    : await readSources(userId, deps.emailsFile);
  const union = unionPeople(read.sources, read.undated);
  const { inputs, noMonth } = union;
  const own = withoutOwn(union.people, read.own);
  const people = own.kept;
  inputs.excluded = { ...read.excluded, ownMailboxOrDomain: own.dropped };
  if (read.file) inputs.file = { ...read.file, noMonth };
  const perProperty: BackfillCounts['perProperty'] = Object.fromEntries(config.mapping.map((m) => [m.property, { wouldSet: 0, skippedExisting: 0, alreadySet: 0 }]));
  const counts: BackfillCounts = {
    inputs,
    wouldSet: 0, skippedExisting: 0, alreadySet: 0, notFound: 0, ambiguous: 0, failed: 0, lockBusy: 0, written: 0, perProperty, warnings: {}, createdByApp: null,
    ...(undoFile ? { undoFile } : {}),
  };
  const pause = deps.pauseMs ?? PAUSE_MS;
  for (const [address, sentAt] of people) {
    let release: (() => Promise<void>) | undefined;
    try {
      const candidates = await svc.searchContactsForAddress(address, []);
      const matches = exactMatches(candidates, address);
      if (candidates.truncated || matches.length > 1) { counts.ambiguous++; continue; }
      if (matches.length === 0) { counts.notFound++; continue; }
      if (apply) {
        const lock = await lockContact(portal, matches[0].id, LOCK_MS);
        if (!lock) { counts.lockBusy++; continue; } // the live sync is writing this contact: a re-run picks it up
        release = lock.release;
      }
      // Read directly: search values lag recent writes (a value the live sync or a person just set must not be missed).
      const contact = await svc.getContactForActivity(matches[0].id, config.mapping.map((m) => m.property));
      if (exactMatches([contact], address).length !== 1) { counts.notFound++; continue; }
      const plan = planMappingWrite(contact.properties, defs, config, new Date(sentAt));
      for (const w of plan.warnings) counts.warnings[w] = (counts.warnings[w] ?? 0) + 1;
      const warned = new Set(plan.warnings.map((w) => w.slice(w.indexOf(':') + 1)));
      for (const m of config.mapping) {
        const row = perProperty[m.property];
        if (m.property in plan.properties) row.wouldSet++;
        else if (plan.skippedExisting.includes(m.property)) row.skippedExisting++;
        else if (!warned.has(m.property)) row.alreadySet++;
      }
      if (Object.keys(plan.properties).length) {
        counts.wouldSet++;
        if (apply) {
          for (const [property, value] of Object.entries(plan.properties)) {
            undoLog!({ portal: String(svc.portalId ?? ''), contactId: contact.id, property, previous: String(contact.properties[property] ?? ''), value });
          }
          await svc.patchContactProperties(contact.id, plan.properties);
          counts.written++;
        }
      } else if (plan.skippedExisting.length) counts.skippedExisting++;
      else counts.alreadySet++;
    } catch (err: any) {
      counts.failed++;
      console.warn(`[backfill] one person failed: ${err?.response?.status ? `http ${err.response.status}` : err?.name ?? 'Error'}`);
    } finally {
      if (release) await release();
      if (pause) await new Promise((r) => setTimeout(r, pause));
    }
  }
  const sourceId = deps.appSourceId === undefined ? AGENTWEB_HUBSPOT_APP_ID : deps.appSourceId;
  if (sourceId) {
    try {
      const { contacts, capped } = await svc.listContactsCreatedBySource(sourceId);
      const emailed = contacts.filter((c) => c.addresses.some((a) => people.has(stopAddress(a) ?? ''))).length;
      counts.createdByApp = { sourceId, total: contacts.length, alsoEmailed: emailed, neverEmailed: contacts.length - emailed, capped };
    } catch (err: any) {
      counts.createdByApp = { sourceId, unavailable: err?.response?.status ? `http ${err.response.status}` : err?.name ?? 'Error' };
    }
  }
  return counts;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const userId = args[args.indexOf('--user') + 1];
  const apply = args.includes('--apply');
  const fileAt = args.indexOf('--emails-file');
  const emailsFile = fileAt >= 0 ? args[fileAt + 1] : undefined;
  if (fileAt >= 0 && (!emailsFile || emailsFile.startsWith('--'))) { console.error('--emails-file needs a path'); process.exit(2); }
  const undoAt = args.indexOf('--undo');
  const undoIn = undoAt >= 0 ? args[undoAt + 1] : undefined;
  if (undoAt >= 0 && (!undoIn || undoIn.startsWith('--'))) { console.error('--undo needs a path'); process.exit(2); }
  const dirAt = args.indexOf('--undo-dir');
  const undoDir = dirAt >= 0 ? args[dirAt + 1] : undefined;
  if (dirAt >= 0 && (!undoDir || undoDir.startsWith('--'))) { console.error('--undo-dir needs a path'); process.exit(2); }
  if (undoIn && args.includes('--user') && userId && !userId.startsWith('--')) {
    let rows: UndoRow[];
    try { rows = parseUndoFile(readFileSync(undoIn, 'utf8')); } catch (e: any) { console.error(e?.message ?? 'undo file unreadable'); process.exit(2); }
    undoBackfill(userId, apply, rows!)
      .then((c) => { console.log(`${apply ? 'UNDO APPLIED' : 'UNDO DRY RUN (nothing written; add --apply to restore)'}:`, JSON.stringify(c, null, 2)); process.exit(0); })
      .catch((e) => { console.error('Undo failed:', e?.message ?? e?.name); process.exit(1); });
  } else {
  const srcAt = args.indexOf('--app-source-id');
  const src = srcAt >= 0 ? args[srcAt + 1] : AGENTWEB_HUBSPOT_APP_ID;
  if (!args.includes('--user') || !userId || userId.startsWith('--') || !src || (src !== 'none' && !/^\d{1,20}$/.test(src))) {
    console.error('Usage: backfill-hubspot-activity-mapping.ts --user <userId> [--apply] [--emails-file <path>] [--app-source-id <id>|none] [--undo-dir <dir>]\n'
      + '       backfill-hubspot-activity-mapping.ts --user <userId> --undo <file> [--apply]');
    process.exit(2);
  }
  backfill(userId, apply, { appSourceId: src === 'none' ? null : src, emailsFile, undoDir })
    .then((c) => { console.log(`${apply ? 'APPLIED' : 'DRY RUN (nothing written; add --apply to write)'}:`, JSON.stringify(c, null, 2)); process.exit(0); })
    .catch((e) => { console.error('Backfill failed:', e?.message ?? e?.name); process.exit(1); });
  }
}
