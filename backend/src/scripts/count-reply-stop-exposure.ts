/**
 * ENG-3401: read-only counts of what the reply stop changes, for the person deciding when to switch reply_stops_outreach_mode from detect to mark.
 *
 * 1. AW-DripSequences: sequences whose exit conditions do NOT end on a reply (exitConditions.onEmailEngagement lacks 'replied'). Under mark, a reply to outreach
 *    stops the person in these too. Counted by status, and how many have an email step.
 * 2. AW-SentMessages (the shadow send ledger): email sends of the last 30 days by adapter, with and without a `purpose`. Only the agent email tools give a purpose,
 *    and only after this change ships, so before it every row has none. The in-product email tool (adapter emma:email) and the email API (emmaApi:email) were
 *    not recorded at all before this change; sendAsSender:* rows mix people's sends (portal) and agents' sends (send_email_to_lead, send_email_from_sender),
 *    so how many AGENT emails had no purpose is not knowable from rows written before this change.
 *
 * It only reads, and prints counts: never an address, a name, an id or a subject.
 *
 * Usage (from backend/): npx ts-node --transpile-only src/scripts/count-reply-stop-exposure.ts --tables dev|prod
 * `--tables` is required, so the table set never depends on NODE_ENV. Credentials and region come from the environment. The ledger table may be overridden
 * with SENT_MESSAGES_TABLE, as the writer allows.
 */
/* eslint-disable no-console */
import AWS from 'aws-sdk';
import { paginatedScan } from '../utils/dynamoPagination';

type Sequence = { status?: string; exitConditions?: { onEmailEngagement?: unknown }; steps?: Array<{ channel?: string }> };
type Sent = { channel?: string; adapter?: string; purpose?: string; sentAt?: string };
export type Report = {
  sequences: { total: number; replyDoesNotStop: { total: number; byStatus: Record<string, number>; withEmailStep: number } };
  sentEmailLast30Days: { total: number; byAdapter: Record<string, { total: number; outreach: number; transactional: number; noPurpose: number }> };
};

const DAY = 86_400_000;
/** A label as printed: anything that is not a short plain word is not printed. */
const label = (v: unknown) => (typeof v === 'string' && /^[A-Za-z0-9_:.-]{1,60}$/.test(v) ? v : '(other)');

export function countExposure(sequences: Sequence[], sent: Sent[], now = Date.now()): Report {
  const stays = sequences.filter((s) => !(Array.isArray(s.exitConditions?.onEmailEngagement) && s.exitConditions!.onEmailEngagement.includes('replied')));
  const byStatus: Record<string, number> = {};
  for (const s of stays) byStatus[label(s.status ?? 'none')] = (byStatus[label(s.status ?? 'none')] ?? 0) + 1;
  const withEmailStep = stays.filter((s) => (s.steps ?? []).some((st) => (st?.channel ?? 'email') === 'email')).length;

  const since = now - 30 * DAY;
  const recent = sent.filter((r) => r.channel === 'email' && Number.isFinite(Date.parse(r.sentAt ?? '')) && Date.parse(r.sentAt!) >= since);
  const byAdapter: Report['sentEmailLast30Days']['byAdapter'] = {};
  for (const r of recent) {
    const row = (byAdapter[label(r.adapter ?? 'none')] ??= { total: 0, outreach: 0, transactional: 0, noPurpose: 0 });
    row.total++;
    if (r.purpose === 'outreach') row.outreach++;
    else if (r.purpose === 'transactional') row.transactional++;
    else row.noPurpose++;
  }
  return {
    sequences: { total: sequences.length, replyDoesNotStop: { total: stays.length, byStatus, withEmailStep } },
    sentEmailLast30Days: { total: recent.length, byAdapter },
  };
}

async function main(): Promise<void> {
  const tables = process.argv[process.argv.indexOf('--tables') + 1];
  if (!process.argv.includes('--tables') || (tables !== 'dev' && tables !== 'prod')) {
    console.error('Usage: count-reply-stop-exposure.ts --tables dev|prod');
    process.exit(2);
  }
  const prefix = tables === 'prod' ? '' : 'Dev-';
  const client = new AWS.DynamoDB.DocumentClient({ region: process.env.AWS_REGION || 'us-west-2' });
  const sequences = await paginatedScan<Sequence>(client, {
    TableName: `${prefix}AW-DripSequences`,
    ProjectionExpression: '#s, exitConditions, steps',
    ExpressionAttributeNames: { '#s': 'status' },
  });
  const sent = await paginatedScan<Sent>(client, {
    TableName: process.env.SENT_MESSAGES_TABLE || `${prefix}AW-SentMessages`,
    FilterExpression: '#c = :email AND sentAt >= :since',
    ExpressionAttributeNames: { '#c': 'channel' },
    ExpressionAttributeValues: { ':email': 'email', ':since': new Date(Date.now() - 30 * DAY).toISOString() },
    ProjectionExpression: '#c, adapter, purpose, sentAt',
  });
  console.log(JSON.stringify({ tables, ...countExposure(sequences, sent) }, null, 2));
}

if (require.main === module) {
  main().catch((e) => {
    console.error('Count failed:', e?.code || e?.name || 'error'); // not the message: it can quote a row
    process.exit(1);
  });
}
