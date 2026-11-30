/**
 * ENG-3214: backfill `email.sent` lead engagements for group emails sent before the send path
 * recorded them, so the CRM "Latest Signal" column reflects those sends.
 *
 * Reads the AW-SentMessages ledger (written by sentMessageShadow.recordSuccessfulSend on every
 * sendAsSender call) for one org partition and time window, matches each row's recipients to the
 * leads of one list by email, and appends one `email.sent` engagement per (lead, provider message
 * id). Idempotent: a lead that already carries an engagement with the same providerMessageId
 * (from the live path or an earlier run) is skipped, and each append is CAS-guarded on the lead's
 * updatedAt so a concurrent writer can't cause a duplicate.
 *
 * Caveat: the ledger stores neither subject nor sender address, and every sendAsSender email is
 * recorded there (not only group email) — scope FROM/TO to the campaign window. Backfilled
 * engagements carry source=group_email_backfill so they stay distinguishable.
 *
 * Env:
 *   ORG_ID     ledger partition: the user's orgId, or USER#<userId> for a user with no org (required)
 *   LIST_ID    lead list whose leads are matched (required)
 *   FROM, TO   ISO timestamps bounding sentAt (required)
 *   USER_ID    only rows sent by this user (optional, recommended)
 *   DRY_RUN    default 1 = print planned writes only; DRY_RUN=0 writes
 *   NODE_ENV=development -> Dev-* tables; production -> live tables
 *
 * Usage:
 *   ORG_ID=... LIST_ID=... FROM=2026-11-01T00:00:00Z TO=2026-11-30T00:00:00Z USER_ID=... \
 *     NODE_ENV=production npx ts-node backend/scripts/backfill-group-email-engagements.ts
 */

/* eslint-disable no-console */

import AWS from 'aws-sdk';
import { crmDb } from '../src/services/db';
import {
  hasEngagementForMessage,
  planGroupEmailEngagementBackfill,
  PlannedEngagementWrite,
  SentMessageRow,
} from '../src/services/groupEmailEngagement';

const TABLE_PREFIX = process.env.NODE_ENV === 'development' ? 'Dev-' : '';
const SENT_MESSAGES_TABLE = process.env.SENT_MESSAGES_TABLE || `${TABLE_PREFIX}AW-SentMessages`;
const MAX_CAS_ATTEMPTS = 3;

function requiredEnv(name: string): string {
  const value = (process.env[name] || '').trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function isoEnv(name: string): string {
  const value = requiredEnv(name);
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new Error(`${name} must be an ISO timestamp, got "${value}"`);
  return parsed.toISOString();
}

async function readLedger(orgId: string, from: string, to: string): Promise<SentMessageRow[]> {
  const db = new AWS.DynamoDB.DocumentClient({ region: process.env.AWS_REGION || 'us-west-2' });
  const rows: SentMessageRow[] = [];
  let lastKey: AWS.DynamoDB.DocumentClient.Key | undefined;
  do {
    const res = await db.query({
      TableName: SENT_MESSAGES_TABLE,
      KeyConditionExpression: 'orgId = :o AND sk BETWEEN :from AND :to',
      // sk is SENT#<sentAt>#<uuid>; '~' sorts after every uuid character, so TO is inclusive.
      ExpressionAttributeValues: { ':o': orgId, ':from': `SENT#${from}`, ':to': `SENT#${to}~` },
      ExclusiveStartKey: lastKey,
    }).promise();
    rows.push(...((res.Items ?? []) as SentMessageRow[]));
    lastKey = res.LastEvaluatedKey;
  } while (lastKey);
  return rows;
}

/** Appends one planned engagement, re-checking idempotency against the freshest lead each attempt. */
async function applyWrite(write: PlannedEngagementWrite): Promise<'written' | 'already' | 'missing'> {
  const messageId = write.engagement.eventData.providerMessageId;
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const lead = await crmDb.getLeadById(write.listId, write.leadId, { consistentRead: true });
    if (!lead) return 'missing';
    if (hasEngagementForMessage(lead, messageId)) return 'already';
    try {
      await crmDb.addLeadEngagement(write.listId, write.leadId, write.engagement, { expectedUpdatedAt: lead.updatedAt });
      return 'written';
    } catch (err: any) {
      if (!err?.preconditionFailed) throw err;
    }
  }
  throw new Error(`lead ${write.leadId} kept changing; gave up after ${MAX_CAS_ATTEMPTS} attempts`);
}

async function main(): Promise<void> {
  const orgId = requiredEnv('ORG_ID');
  const listId = requiredEnv('LIST_ID');
  const from = isoEnv('FROM');
  const to = isoEnv('TO');
  const userId = (process.env.USER_ID || '').trim() || undefined;
  const dryRun = process.env.DRY_RUN !== '0';
  if (from > to) throw new Error('FROM must not be after TO');

  console.log(`[ENG-3214] ${dryRun ? 'DRY RUN' : 'WRITE'} org=${orgId} list=${listId} user=${userId ?? '(any)'} window=${from}..${to} table=${SENT_MESSAGES_TABLE}`);

  const list = await crmDb.getLeadListById(listId);
  if (!list) throw new Error(`lead list ${listId} not found`);
  const [rows, leads] = await Promise.all([readLedger(orgId, from, to), crmDb.getAllLeadsByListId(listId)]);
  const plan = planGroupEmailEngagementBackfill({ rows, leads, listId, userId });

  console.log(`[ENG-3214] ledger rows=${rows.length} leads=${leads.length} planned=${plan.writes.length} alreadyRecorded=${plan.skippedAlreadyRecorded} noLeadMatch=${plan.skippedNoLeadMatch} ineligibleRows=${plan.skippedIneligibleRow}`);
  for (const w of plan.writes) {
    console.log(`  ${dryRun ? 'would add' : 'adding'} ${w.engagement.eventType} lead=${w.leadId} <${w.email}> msg=${w.engagement.eventData.providerMessageId} at=${w.engagement.createdAt}`);
  }
  if (dryRun) {
    console.log('[ENG-3214] dry run — nothing written. Re-run with DRY_RUN=0 to apply.');
    return;
  }

  const counts = { written: 0, already: 0, missing: 0, errors: 0 };
  for (const w of plan.writes) {
    try {
      counts[await applyWrite(w)]++;
    } catch (err: any) {
      counts.errors++;
      console.error(`  failed lead=${w.leadId}: ${err?.message || err}`);
    }
  }
  console.log(`[ENG-3214] done written=${counts.written} alreadyRecorded=${counts.already} leadMissing=${counts.missing} errors=${counts.errors}`);
  if (counts.errors > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[ENG-3214] backfill failed:', err?.message || err);
  process.exit(1);
});
