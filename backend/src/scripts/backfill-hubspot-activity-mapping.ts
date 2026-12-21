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
 *                    sk begins_with "SENT#", channel email, written by sendAsSender: every address in `recipients` (To, Cc and Bcc), at `sentAt`
 *   leadEngagements  AW-Leads rows in the user's own lists: each `custom.email_sent` engagement (its createdAt) on the lead's email
 *   emailsFile       --emails-file lines; a line without a month takes the latest month from the other sources, or is skipped (noMonth)
 * Reported, never written: contacts AgentWeb's HubSpot app CREATED (HubSpot search hs_object_source_id = app id), split into also-emailed and
 * never-emailed, because "AgentWeb Email <Month>" on a contact that was never emailed would be false.
 * Every address is matched against existing HubSpot contacts only: nothing is created. A Cc'd or Bcc'd address in sentMessages counts as
 * emailed; it is written only if it is an existing HubSpot contact with an empty mapped value.
 * Writes follow each mapping's mode, like the live sync: if_empty (default) fills only an empty value and never replaces another value
 * (counted skipped_existing); overwrite replaces it. Never changes hs_lead_status, never logs on a timeline, never creates a contact.
 * Matching is the live sync's (primary or additional email, exact; two matches = ambiguous, skipped). Idempotent. Prints counts only.
 * Needs the account's mapping and HubSpot account to be set (admin route); the account need not be switched on. Run only with the owner's
 * explicit OK (a bulk write to a customer's CRM; CLAUDE.md: data-plane backfills need Harsha before they run).
 */
import AWS from 'aws-sdk';
import { HubSpotService } from '../services/hubspotService';
import { dripSequenceDb, type SequenceEnrollment } from '../services/dripSequenceDb';
import { scopeOf, stopAddress } from '../services/outreachStopStore';
import { getActivitySyncConfig } from '../services/hubspotActivitySettings';
import { exactMatches, planMappingWrite, splitAddresses, type PropertyDef } from '../services/hubspotActivitySync';
import { crmDb, userDb } from '../services/db';
import { readFileSync } from 'fs';

const TABLE_PREFIX = process.env.NODE_ENV === 'development' ? 'Dev-' : '';
const ENROLLMENTS_TABLE = `${TABLE_PREFIX}AW-SequenceEnrollments`;
const SENT_MESSAGES_TABLE = process.env.SENT_MESSAGES_TABLE || `${TABLE_PREFIX}AW-SentMessages`;
const MAX_FILE_LINES = 20_000;
const PAUSE_MS = 600; // two searches per person; HubSpot's search API allows 5 a second per portal

export const AGENTWEB_HUBSPOT_APP_ID = '42952843';

export interface BackfillCounts {
  /** Distinct addresses per source, the union, and how many came from one source only. */
  inputs: { perSource: Record<SourceName, number>; onlyIn: Record<SourceName, number>; union: number; inSeveralSources: number; file?: EmailsFileReport };
  /** Emailed people, by what happened to their contact (each person counted once). */
  wouldSet: number; skippedExisting: number; alreadySet: number; notFound: number; ambiguous: number; failed: number;
  written: number;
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
export async function sentMessagePeople(userId: string, db: AWS.DynamoDB.DocumentClient = defaultDb(), orgId?: string | null): Promise<People> {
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
        if (row.userId !== userId || row.channel !== 'email' || !String(row.adapter ?? '').startsWith('sendAsSender')) continue;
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
): Promise<People> {
  const people: People = new Map();
  for (const list of (await crm.getLeadListsByUserId(userId)) ?? []) {
    if (!list?.listId) continue;
    for (const lead of (await crm.getAllLeadsByListId(String(list.listId))) ?? []) {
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

/** Every source, read live. */
export async function readSources(userId: string, emailsFile?: string): Promise<{ sources: Partial<Record<SourceName, People>>; undated: Set<string>; file?: EmailsFileReport }> {
  const db = defaultDb();
  const sources: Partial<Record<SourceName, People>> = {
    enrollments: await enrollmentPeople(userId, db),
    sentMessages: await sentMessagePeople(userId, db),
    leadEngagements: await leadEngagementPeople(userId),
  };
  if (!emailsFile) return { sources, undated: new Set() };
  const parsed = parseEmailsFile(readFileSync(emailsFile, 'utf8'));
  sources.emailsFile = parsed.dated;
  return { sources, undated: parsed.undated, file: parsed.report };
}

export async function backfill(
  userId: string,
  apply: boolean,
  deps: {
    svc?: HubSpotService; pauseMs?: number; appSourceId?: string | null; emailsFile?: string;
    /** Injected instead of reading the live sources (tests). */
    sources?: Partial<Record<SourceName, People>>; undated?: Set<string>; file?: EmailsFileReport;
  } = {},
): Promise<BackfillCounts> {
  const scope = await scopeOf(userId);
  const config = await getActivitySyncConfig(scope, { fresh: true });
  if (!config.mapping.length) throw new Error('This account has no property mapping set (PUT /api/admin/hubspot-activity-sync/:userId).');
  if (!config.hubspotAccountId) throw new Error('This account has no HubSpot account chosen (hubspotAccountId); set it with the admin route first.');
  const svc = deps.svc ?? (await HubSpotService.create(userId, config.hubspotAccountId));
  const defs = new Map<string, PropertyDef | null>();
  for (const m of config.mapping) defs.set(m.property, await svc.getContactPropertyDefinition(m.property));
  const read = deps.sources ? { sources: deps.sources, undated: deps.undated ?? new Set<string>(), file: deps.file } : await readSources(userId, deps.emailsFile);
  const { people, inputs, noMonth } = unionPeople(read.sources, read.undated);
  if (read.file) inputs.file = { ...read.file, noMonth };
  const perProperty: BackfillCounts['perProperty'] = Object.fromEntries(config.mapping.map((m) => [m.property, { wouldSet: 0, skippedExisting: 0, alreadySet: 0 }]));
  const counts: BackfillCounts = {
    inputs,
    wouldSet: 0, skippedExisting: 0, alreadySet: 0, notFound: 0, ambiguous: 0, failed: 0, written: 0, perProperty, warnings: {}, createdByApp: null,
  };
  const pause = deps.pauseMs ?? PAUSE_MS;
  for (const [address, sentAt] of people) {
    try {
      const matches = exactMatches(await svc.searchContactsForAddress(address, config.mapping.map((m) => m.property)), address);
      if (matches.length === 0) { counts.notFound++; continue; }
      if (matches.length > 1) { counts.ambiguous++; continue; }
      const plan = planMappingWrite(matches[0].properties, defs, config, new Date(sentAt));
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
        if (apply) { await svc.patchContactProperties(matches[0].id, plan.properties); counts.written++; }
      } else if (plan.skippedExisting.length) counts.skippedExisting++;
      else counts.alreadySet++;
    } catch (err: any) {
      counts.failed++;
      console.warn(`[backfill] one person failed: ${err?.response?.status ? `http ${err.response.status}` : err?.name ?? 'Error'}`);
    } finally {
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
  const srcAt = args.indexOf('--app-source-id');
  const src = srcAt >= 0 ? args[srcAt + 1] : AGENTWEB_HUBSPOT_APP_ID;
  if (!args.includes('--user') || !userId || userId.startsWith('--') || !src || (src !== 'none' && !/^\d{1,20}$/.test(src))) {
    console.error('Usage: backfill-hubspot-activity-mapping.ts --user <userId> [--apply] [--emails-file <path>] [--app-source-id <id>|none]');
    process.exit(2);
  }
  backfill(userId, apply, { appSourceId: src === 'none' ? null : src, emailsFile })
    .then((c) => { console.log(`${apply ? 'APPLIED' : 'DRY RUN (nothing written; add --apply to write)'}:`, JSON.stringify(c, null, 2)); process.exit(0); })
    .catch((e) => { console.error('Backfill failed:', e?.message ?? e?.name); process.exit(1); });
}
