/**
 * One-off, operator-run: sets the account's mapped HubSpot properties (e.g. lead_source___campaign = "AgentWeb", outreach_campaign =
 * "AgentWeb Email <Month YYYY>") on HubSpot contacts AgentWeb already emailed from sequences, before the live activity sync existed.
 *
 *   npx ts-node --transpile-only src/scripts/backfill-hubspot-activity-mapping.ts --user <userId>            dry run (default): counts only
 *   npx ts-node --transpile-only src/scripts/backfill-hubspot-activity-mapping.ts --user <userId> --apply    writes
 *
 * What it does NOT do: change hs_lead_status, log anything on a timeline, or create a contact. Matching is the live sync's (primary email
 * or an additional email, exact; two matches = skipped). The month is the month of the last email sent to that person, in the account's
 * time zone. Idempotent: a contact already holding the value is not written again. Prints counts only, never an address.
 * Needs the account's mapping to be set (admin route); the account does NOT need to be switched on. Run only with the owner's explicit OK
 * (a bulk write to a customer's CRM; CLAUDE.md: data-plane backfills need Harsha before they run).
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

export interface BackfillCounts { people: number; matched: number; notFound: number; ambiguous: number; wouldWrite: number; written: number; unchanged: number; failed: number; warnings: Record<string, number> }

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

export async function backfill(userId: string, apply: boolean, deps: { svc?: HubSpotService; people?: Map<string, number>; pauseMs?: number } = {}): Promise<BackfillCounts> {
  const scope = await scopeOf(userId);
  const config = await getActivitySyncConfig(scope, { fresh: true });
  if (!config.mapping.length) throw new Error('This account has no property mapping set (PUT /api/admin/hubspot-activity-sync/:userId).');
  if (!config.hubspotAccountId) throw new Error('This account has no HubSpot account chosen (hubspotAccountId); set it with the admin route first.');
  const svc = deps.svc ?? (await HubSpotService.create(userId, config.hubspotAccountId));
  const defs = new Map<string, PropertyDef | null>();
  for (const m of config.mapping) defs.set(m.property, await svc.getContactPropertyDefinition(m.property));
  const people = deps.people ?? (await emailedPeople(userId));
  const counts: BackfillCounts = { people: people.size, matched: 0, notFound: 0, ambiguous: 0, wouldWrite: 0, written: 0, unchanged: 0, failed: 0, warnings: {} };
  const pause = deps.pauseMs ?? PAUSE_MS;
  for (const [address, sentAt] of people) {
    try {
      const matches = exactMatches(await svc.searchContactsForAddress(address, config.mapping.map((m) => m.property)), address);
      if (matches.length === 0) { counts.notFound++; continue; }
      if (matches.length > 1) { counts.ambiguous++; continue; }
      counts.matched++;
      const plan = planMappingWrite(matches[0].properties, defs, config, new Date(sentAt));
      for (const w of plan.warnings) counts.warnings[w] = (counts.warnings[w] ?? 0) + 1;
      if (!Object.keys(plan.properties).length) { counts.unchanged++; continue; }
      counts.wouldWrite++;
      if (apply) { await svc.patchContactProperties(matches[0].id, plan.properties); counts.written++; }
    } catch (err: any) {
      counts.failed++;
      console.warn(`[backfill] one person failed: ${err?.response?.status ? `http ${err.response.status}` : err?.name ?? 'Error'}`);
    } finally {
      if (pause) await new Promise((r) => setTimeout(r, pause));
    }
  }
  return counts;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const userId = args[args.indexOf('--user') + 1];
  const apply = args.includes('--apply');
  if (!args.includes('--user') || !userId || userId.startsWith('--')) {
    console.error('Usage: backfill-hubspot-activity-mapping.ts --user <userId> [--apply]');
    process.exit(2);
  }
  backfill(userId, apply)
    .then((c) => { console.log(`${apply ? 'APPLIED' : 'DRY RUN (nothing written; add --apply to write)'}:`, JSON.stringify(c, null, 2)); process.exit(0); })
    .catch((e) => { console.error('Backfill failed:', e?.message ?? e?.name); process.exit(1); });
}
