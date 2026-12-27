import { randomUUID } from 'crypto';
import AWS from 'aws-sdk';
import { LOOP_EVENTS_TABLE } from '../loops/core/sensors/eventTableEventSource';
import { EMMA_MCP_LOOP_ID, EVT_MCP_TOOL_FAILED, EVT_MCP_TOOL_REFUSED, EVT_MCP_TOOL_USED } from './mcpUsageEventsService';
import type { SignupAttributionSink, DailyKeyUsage, DailyToolUsage } from './signupAttribution';
import { zomaConnectionId } from './zomaConnectionId';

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

/** Tools that work without an ad account (an error-code lookup, help articles, status and usage readouts): a key or connection that called nothing else that day is not reported as used. Once it did real work, its totals are whole-day totals, these calls included. */
const NO_ACCOUNT_TOOLS = new Set([
  'ads_get_errors', 'ads_get_help_article', 'zoma_status', 'zoma_usage', 'zoma_support_ticket', 'zoma_industry_benchmark',
  'zoma_report_schedule', 'zoma_report_schedule_read', 'zoma_report_schedule_write',
]);
/** A reported day never exceeds this per key: real agent use is in the hundreds, and the cap bounds what one key can make the dashboard say. */
export const DAILY_CALLS_CAP_PER_KEY = 5000;
/** At most this many keys of one account are reported (the sign-up side reports at most 5 per account too): an account's keys are free to make, so they are not free to count. */
export const MAX_KEYS_PER_ACCOUNT = 5;
/** At most this many different tool names a day; the server lists under a hundred. */
export const MAX_TOOLS_PER_DAY = 90;
/** At most this many key rows a day, most used first: with the tool rows, below the kit's 1000-row write queue, so a day can never overflow it and a stranger cannot make the job re-queue a day forever. (Many fake accounts, each with 5 busy keys, could still push real keys out of the 900: it takes hundreds of real sign-ups, and the cut is said once.) */
export const MAX_KEYS_PER_DAY = 900;
let saidCut = false;

interface UsageRow {
  ts?: string;
  eventType?: string;
  subjectId?: string;
  dimensions?: { product?: string; authMethod?: string; apiKeyId?: string; clientId?: string; toolName?: string };
}

interface UsageSource {
  rows(start: string, end: string): Promise<UsageRow[]>;
  owner(keyId: string): Promise<string | undefined>;
  /** The tool names the server can list. Any other name was made up by a caller and is counted as "other". */
  listedTools?(): Promise<ReadonlySet<string>>;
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
        FilterExpression: 'eventType IN (:used, :failed, :refused) AND dimensions.product = :product',
        ProjectionExpression: 'ts, eventType, subjectId, dimensions.product, dimensions.authMethod, dimensions.apiKeyId, dimensions.clientId, dimensions.toolName',
        ExpressionAttributeValues: {
          ':loop': EMMA_MCP_LOOP_ID, ':start': start, ':end': end,
          ':used': EVT_MCP_TOOL_USED, ':failed': EVT_MCP_TOOL_FAILED, ':refused': EVT_MCP_TOOL_REFUSED, ':product': 'zoma',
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
  listedTools: async () => (await import('../mcp/zomaListedTools')).zomaListedToolNames(),
};

// Same ID rules as the measurement kit's live-key event; also reject AgentWeb raw-key prefixes.
const safeKeyId = (id: unknown): id is string => typeof id === 'string' &&
  /^[A-Za-z0-9_.:-]{1,64}$/.test(id) && !/^(?:(?:sk|rk|pk)[-_]|aw_)|secret|token|bearer/i.test(id);

interface Totals { calls: number; units: number; real: boolean }

/**
 * Which key or connection a row belongs to. A key's owner is checked against the database later; an OAuth or device
 * connection is named by the signed-in account itself, so there is nothing more to check.
 */
function connectionOf(subjectId: string, dimensions: NonNullable<UsageRow['dimensions']>): { id: string; key: boolean } | null {
  switch (dimensions.authMethod) {
    case 'api_key': return safeKeyId(dimensions.apiKeyId) ? { id: dimensions.apiKeyId, key: true } : null;
    case 'oauth': return dimensions.clientId ? { id: zomaConnectionId({ userId: subjectId, clientId: dimensions.clientId }), key: false } : null;
    case 'zoma_token': return { id: zomaConnectionId({ userId: subjectId }), key: false };
    default: return null;
  }
}

/** Reads the previous UTC day once and queues one total per key or connection and one per tool. Returns how many rows it queued. */
export async function reportZomaDailyUsage(
  now: Date,
  sink: Pick<SignupAttributionSink, 'usage' | 'toolUsage'>,
  data: UsageSource = source,
): Promise<number> {
  if (!sink.usage) return 0;
  const midnight = new Date(now);
  midnight.setUTCHours(0, 0, 0, 0);
  const end = midnight.toISOString();
  const start = new Date(midnight.getTime() - DAY_MS).toISOString();
  const day = start.slice(0, 10);
  const perConnection = new Map<string, { key: boolean; byAccount: Map<string, Totals> }>();
  const perTool = new Map<string, { calls: number; failed: number }>();
  const rows = await data.rows(start, end);
  const listed = sink.toolUsage && data.listedTools ? await data.listedTools() : undefined;
  for (const { ts, subjectId, eventType, dimensions } of rows) {
    const failed = eventType === EVT_MCP_TOOL_FAILED || eventType === EVT_MCP_TOOL_REFUSED;
    if (!ts || ts < start || ts >= end || !subjectId || dimensions?.product !== 'zoma' || (!failed && eventType !== EVT_MCP_TOOL_USED)) continue;
    const name = String(dimensions.toolName ?? '');
    if (listed) {
      const tool = listed.has(name) ? name : 'other';
      const total = perTool.get(tool) ?? { calls: 0, failed: 0 };
      total.calls += 1;
      if (failed) total.failed += 1;
      perTool.set(tool, total);
    }
    const connection = connectionOf(subjectId, dimensions);
    if (!connection) continue;
    const entry = perConnection.get(connection.id) ?? { key: connection.key, byAccount: new Map<string, Totals>() };
    const totals = entry.byAccount.get(subjectId) ?? { calls: 0, units: 0, real: false };
    totals.calls += 1;
    if (!failed) totals.units += 1; // a used row is written only for a call that succeeded, and those are what the plan counts
    if (!failed && !NO_ACCOUNT_TOOLS.has(name)) totals.real = true;
    entry.byAccount.set(subjectId, totals);
    perConnection.set(connection.id, entry);
  }
  // Finish every lookup before emitting anything so an incomplete DB read never yields a partial report.
  const verified: Required<DailyKeyUsage>[] = [];
  for (const [keyId, { key, byAccount }] of perConnection) {
    if (![...byAccount.values()].some((t) => t.real)) continue;
    const accountId = key ? await data.owner(keyId) : byAccount.keys().next().value;
    const totals = accountId === undefined ? undefined : byAccount.get(accountId);
    if (accountId && totals?.real) {
      verified.push({ accountId, keyId, day, calls: Math.min(totals.calls, DAILY_CALLS_CAP_PER_KEY), units: Math.min(totals.units, DAILY_CALLS_CAP_PER_KEY) });
    }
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
  const tools: DailyToolUsage[] = [...perTool]
    .map(([tool, total]) => ({ tool, day, ...total }))
    .sort((a, b) => b.calls - a.calls || (a.tool < b.tool ? -1 : 1))
    .slice(0, MAX_TOOLS_PER_DAY);
  const queue = async (send: () => Promise<void> | undefined) => {
    try { await send(); }
    catch (error) { console.warn('[zoma-daily-usage] sink failed:', error instanceof Error ? error.name : 'UnknownError'); }
  };
  for (const total of kept) await queue(() => sink.usage?.(total));
  for (const total of tools) await queue(() => sink.toolUsage?.(total));
  return kept.length + tools.length; // queued only: the caller writes and sends them (and can send again without queueing twice)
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
