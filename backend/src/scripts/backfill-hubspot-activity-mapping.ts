/**
 * One-off, operator-run: fills the account's mapped HubSpot properties (e.g. lead_source___campaign = "AgentWeb", outreach_campaign =
 * "AgentWeb Email <Month YYYY>") on HubSpot contacts AgentWeb already emailed, before the live activity sync existed.
 *
 *   npx ts-node --transpile-only src/scripts/backfill-hubspot-activity-mapping.ts --user <userId>            dry run (default): counts only
 *   npx ts-node --transpile-only src/scripts/backfill-hubspot-activity-mapping.ts --user <userId> --apply    writes
 *   [--app-source-id <id>]   the AgentWeb HubSpot app id whose created contacts are reported (default 42952843); --app-source-id none skips it
 *
 * Inputs. Written: only contacts AgentWeb EMAILED, from the user's sequence enrollments (every enrollment with lastEmailSentAt: the addresses
 * in emailSends[].to, else leadEmail; the month is that of the last email). Reported, never written: contacts AgentWeb's HubSpot app CREATED
 * (HubSpot search hs_object_source_id = app id), split into also-emailed and never-emailed, because "AgentWeb Email <Month>" on a contact
 * that was never emailed would be false. Not an input: Emma's one-off sends (no per-address send record to read).
 *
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
import { exactMatches, planMappingWrite, type PropertyDef } from '../services/hubspotActivitySync';

const TABLE_PREFIX = process.env.NODE_ENV === 'development' ? 'Dev-' : '';
const ENROLLMENTS_TABLE = `${TABLE_PREFIX}AW-SequenceEnrollments`;
const PAUSE_MS = 600; // two searches per person; HubSpot's search API allows 5 a second per portal

export const AGENTWEB_HUBSPOT_APP_ID = '42952843';

export interface BackfillCounts {
  inputs: { emailedBySequences: number };
  /** Emailed people, by what happened to their contact (each person counted once). */
  wouldSet: number; skippedExisting: number; alreadySet: number; notFound: number; ambiguous: number; failed: number;
  written: number;
  perProperty: Record<string, { wouldSet: number; skippedExisting: number; alreadySet: number }>;
  warnings: Record<string, number>;
  /** Contacts AgentWeb's HubSpot app created: reported only. */
  createdByApp: { sourceId: string; total: number; alsoEmailed: number; neverEmailed: number; capped: boolean } | { sourceId: string; unavailable: string } | null;
}

/** The people a user's sequences emailed, with the time of the last email to each. */
export async function emailedPeople(userId: string, db = new AWS.DynamoDB.DocumentClient({ region: process.env.AWS_REGION || 'us-west-2' })): Promise<Map<string, number>> {
  const people = new Map<string, number>();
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
        const addresses = Array.isArray(e.emailSends) && e.emailSends.length ? e.emailSends.map((s) => s.to) : [e.leadEmail];
        for (const a of addresses) {
          const address = stopAddress(a);
          if (address) people.set(address, Math.max(people.get(address) ?? 0, sentAt));
        }
      }
      start = page.LastEvaluatedKey;
    } while (start);
  }
  return people;
}

export async function backfill(
  userId: string,
  apply: boolean,
  deps: { svc?: HubSpotService; people?: Map<string, number>; pauseMs?: number; appSourceId?: string | null } = {},
): Promise<BackfillCounts> {
  const scope = await scopeOf(userId);
  const config = await getActivitySyncConfig(scope, { fresh: true });
  if (!config.mapping.length) throw new Error('This account has no property mapping set (PUT /api/admin/hubspot-activity-sync/:userId).');
  if (!config.hubspotAccountId) throw new Error('This account has no HubSpot account chosen (hubspotAccountId); set it with the admin route first.');
  const svc = deps.svc ?? (await HubSpotService.create(userId, config.hubspotAccountId));
  const defs = new Map<string, PropertyDef | null>();
  for (const m of config.mapping) defs.set(m.property, await svc.getContactPropertyDefinition(m.property));
  const people = deps.people ?? (await emailedPeople(userId));
  const perProperty: BackfillCounts['perProperty'] = Object.fromEntries(config.mapping.map((m) => [m.property, { wouldSet: 0, skippedExisting: 0, alreadySet: 0 }]));
  const counts: BackfillCounts = {
    inputs: { emailedBySequences: people.size },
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
  const srcAt = args.indexOf('--app-source-id');
  const src = srcAt >= 0 ? args[srcAt + 1] : AGENTWEB_HUBSPOT_APP_ID;
  if (!args.includes('--user') || !userId || userId.startsWith('--') || !src || (src !== 'none' && !/^\d{1,20}$/.test(src))) {
    console.error('Usage: backfill-hubspot-activity-mapping.ts --user <userId> [--apply] [--app-source-id <id>|none]');
    process.exit(2);
  }
  backfill(userId, apply, { appSourceId: src === 'none' ? null : src })
    .then((c) => { console.log(`${apply ? 'APPLIED' : 'DRY RUN (nothing written; add --apply to write)'}:`, JSON.stringify(c, null, 2)); process.exit(0); })
    .catch((e) => { console.error('Backfill failed:', e?.message ?? e?.name); process.exit(1); });
}
