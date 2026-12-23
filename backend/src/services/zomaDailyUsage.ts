import { randomUUID } from 'crypto';
import AWS from 'aws-sdk';
import { LOOP_EVENTS_TABLE } from '../loops/core/sensors/eventTableEventSource';
import { EMMA_MCP_LOOP_ID, EVT_MCP_TOOL_USED } from './mcpUsageEventsService';
import type { SignupAttributionSink, DailyKeyUsage } from './signupAttribution';

const DAY_MS = 86_400_000;

/** The report of a UTC day D-1 is due from 00:05 UTC of day D and attempted until 06:05 UTC (a deploy or a failed read at 00:05 is retried, but a day is never reported much later). */
const USAGE_START_MS = 5 * 60 * 1000;
const USAGE_WINDOW_MS = 6 * 60 * 60 * 1000;
export function usageDayDue(now: Date): { day: string } | null {
  const midnight = new Date(now);
  midnight.setUTCHours(0, 0, 0, 0);
  const since = now.getTime() - midnight.getTime();
  if (since < USAGE_START_MS || since >= USAGE_START_MS + USAGE_WINDOW_MS) return null;
  return { day: new Date(midnight.getTime() - DAY_MS).toISOString().slice(0, 10) };
}

/** Tools that work without an ad account (an error-code lookup, help articles, status and usage readouts): calls of these say nothing about use of Zoma, and a stranger could loop them for free. */
const NO_ACCOUNT_TOOLS = new Set([
  'ads_get_errors', 'ads_get_help_article', 'zoma_status', 'zoma_usage', 'zoma_support_ticket', 'zoma_industry_benchmark',
  'zoma_report_schedule', 'zoma_report_schedule_read', 'zoma_report_schedule_write',
]);
/** A reported day never exceeds this per key: real agent use is in the hundreds, and the cap bounds what one key can make the dashboard say. */
export const DAILY_CALLS_CAP_PER_KEY = 5000;
/** At most this many keys of one account are reported (the sign-up side reports at most 5 per account too): an account's keys are free to make, so they are not free to count. */
export const MAX_KEYS_PER_ACCOUNT = 5;
/** At most this many rows a day, most used first: below the kit's 1000-row write queue, so a day can never overflow it and a stranger cannot make the job re-queue a day forever. (Many fake accounts, each with 5 busy keys, could still push real keys out of the 900: it takes hundreds of real sign-ups, and the cut is said once.) */
export const MAX_KEYS_PER_DAY = 900;
let saidCut = false;

interface UsageRow {
  ts?: string;
  eventType?: string;
  subjectId?: string;
  dimensions?: { product?: string; authMethod?: string; apiKeyId?: string; toolName?: string };
}

interface UsageSource {
  rows(start: string, end: string): Promise<UsageRow[]>;
  owner(keyId: string): Promise<string | undefined>;
}

const db = new AWS.DynamoDB.DocumentClient({ region: process.env.AWS_REGION || 'us-west-2' });
const source: UsageSource = {
  async rows(start, end) {
    const rows: UsageRow[] = [];
    let cursor: AWS.DynamoDB.DocumentClient.Key | undefined;
    do {
      const page = await db.query({
        TableName: LOOP_EVENTS_TABLE,
        KeyConditionExpression: 'loopId = :loop AND tsSession BETWEEN :start AND :end',
        FilterExpression: 'eventType = :event AND dimensions.product = :product AND dimensions.authMethod = :method',
        ProjectionExpression: 'ts, eventType, subjectId, dimensions.product, dimensions.authMethod, dimensions.apiKeyId, dimensions.toolName',
        ExpressionAttributeValues: {
          ':loop': EMMA_MCP_LOOP_ID, ':start': start, ':end': end,
          ':event': EVT_MCP_TOOL_USED, ':product': 'zoma', ':method': 'api_key',
        },
        ExclusiveStartKey: cursor,
      }).promise(); // eventually consistent on purpose: a closed day, and a consistent read of the whole emma-mcp day would cost twice as much
      rows.push(...(page.Items ?? []));
      cursor = page.LastEvaluatedKey;
    } while (cursor);
    return rows;
  },
  async owner(keyId) {
    const prefix = process.env.NODE_ENV === 'development' ? 'Dev-' : '';
    const result = await db.get({ TableName: `${prefix}AW-AgentApiKeys`, Key: { keyId }, ProjectionExpression: 'userId', ConsistentRead: true }).promise();
    // Revocation/expiry today doesn't erase historical calls.
    return result.Item?.userId;
  },
};

// Same ID rules as the measurement kit's live-key event; also reject AgentWeb raw-key prefixes.
const safeKeyId = (id: unknown): id is string => typeof id === 'string' &&
  /^[A-Za-z0-9_.:-]{1,64}$/.test(id) && !/^(?:(?:sk|rk|pk)[-_]|aw_)|secret|token|bearer/i.test(id);

export async function reportZomaDailyUsage(
  now: Date,
  sink: Pick<SignupAttributionSink, 'usage'>,
  data: UsageSource = source,
): Promise<number> {
  if (!sink.usage) return 0;
  const midnight = new Date(now);
  midnight.setUTCHours(0, 0, 0, 0);
  const end = midnight.toISOString();
  const start = new Date(midnight.getTime() - DAY_MS).toISOString();
  const perKey = new Map<string, Map<string, number>>();
  for (const row of await data.rows(start, end)) {
    const { ts, subjectId, dimensions } = row;
    if (!ts || ts < start || ts >= end || !subjectId || row.eventType !== EVT_MCP_TOOL_USED ||
      dimensions?.product !== 'zoma' || dimensions.authMethod !== 'api_key' || !safeKeyId(dimensions.apiKeyId) || NO_ACCOUNT_TOOLS.has(String(dimensions.toolName ?? ''))) continue;
    const keyId = dimensions.apiKeyId;
    const counts = perKey.get(keyId) ?? new Map<string, number>();
    counts.set(subjectId, (counts.get(subjectId) ?? 0) + 1);
    perKey.set(keyId, counts);
  }
  // Finish every lookup before emitting anything so an incomplete DB read never yields a partial report.
  const verified: DailyKeyUsage[] = [];
  for (const [keyId, counts] of perKey) {
    const accountId = await data.owner(keyId);
    const calls = accountId && counts.get(accountId);
    if (accountId && calls) verified.push({ accountId, keyId, day: start.slice(0, 10), calls: Math.min(calls, DAILY_CALLS_CAP_PER_KEY) });
  }
  // Bounded by design: most used first, at most a few keys per account, at most MAX_KEYS_PER_DAY rows. Sorted with a fixed tie-break, so a retry reports the same set.
  verified.sort((a, b) => b.calls - a.calls || (a.keyId < b.keyId ? -1 : a.keyId > b.keyId ? 1 : 0));
  const perAccount = new Map<string, number>();
  const kept: DailyKeyUsage[] = [];
  for (const total of verified) {
    const n = perAccount.get(total.accountId) ?? 0;
    if (n >= MAX_KEYS_PER_ACCOUNT) continue;
    perAccount.set(total.accountId, n + 1);
    kept.push(total);
    if (kept.length >= MAX_KEYS_PER_DAY) break;
  }
  if (kept.length < verified.length && !saidCut) {
    saidCut = true;
    console.warn('[zoma-daily-usage] some keys were left out of the day\'s report (the per-account or per-day cap)');
  }
  for (const total of kept) {
    try { await sink.usage(total); }
    catch (error) { console.warn('[zoma-daily-usage] sink failed:', error instanceof Error ? error.name : 'UnknownError'); }
  }
  return kept.length; // queued only: the caller writes and sends them (and can send again without queueing twice)
}

const CLAIM_EVENT = 'signup_usage_day_claim';
/** How long a claim holds before another check may take the day over: a winner that died, or whose run failed, loses the day only until then (shorter than the 15-minute check). */
export const CLAIM_LEASE_MS = 10 * 60 * 1000;
// The environment is part of the key: production's backend shares this table's name with the others, and a non-production instance must never take (and finish) production's day.
const claimKey = (day: string) => ({ loopId: EMMA_MCP_LOOP_ID, tsSession: `${CLAIM_EVENT}#${process.env.NODE_ENV || 'unset'}#${day}` });
const claimRow = (day: string, owner: string, at: number, extra: Record<string, unknown>) => ({
  ...claimKey(day), eventType: CLAIM_EVENT, subjectId: 'usage-job', ts: new Date(at).toISOString(), owner, ...extra,
});

/**
 * Conditional write that takes the day: only when nobody has, or the last holder's lease ran out without finishing. Resolves the owner token of the winner, or null. The row is
 * ignored by every usage reader (its event type is its own). Only PutItem is needed.
 */
export async function claimUsageDay(day: string, at: number = Date.now()): Promise<string | null> {
  const owner = randomUUID();
  try {
    await db.put({
      TableName: LOOP_EVENTS_TABLE,
      Item: claimRow(day, owner, at, { leaseUntil: at + CLAIM_LEASE_MS }),
      ConditionExpression: 'attribute_not_exists(loopId) OR (attribute_not_exists(doneAt) AND leaseUntil < :now)',
      ExpressionAttributeValues: { ':now': at },
    }).promise();
    return owner;
  } catch (error) {
    if ((error as { code?: string })?.code === 'ConditionalCheckFailedException') return null;
    throw error;
  }
}

/** Marks the day as delivered, so no later check takes it over. Only the holder of the token can. */
export async function finishUsageDay(day: string, owner: string, at: number = Date.now()): Promise<void> {
  await db.put({
    TableName: LOOP_EVENTS_TABLE,
    Item: claimRow(day, owner, at, { doneAt: at }),
    ConditionExpression: 'attribute_exists(loopId) AND #owner = :owner',
    ExpressionAttributeNames: { '#owner': 'owner' },
    ExpressionAttributeValues: { ':owner': owner },
  }).promise();
}
