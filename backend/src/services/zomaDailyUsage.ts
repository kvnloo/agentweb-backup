import AWS from 'aws-sdk';
import { LOOP_EVENTS_TABLE } from '../loops/core/sensors/eventTableEventSource';
import { EMMA_MCP_LOOP_ID, EVT_MCP_TOOL_USED } from './mcpUsageEventsService';
import type { SignupAttributionSink, DailyKeyUsage } from './signupAttribution';

const DAY_MS = 86_400_000;

export function nextZomaUsageRun(now: Date): Date {
  const today = new Date(now);
  today.setUTCHours(0, 5, 0, 0);
  return new Date(today.getTime() + (today <= now ? DAY_MS : 0));
}

interface UsageRow {
  ts?: string;
  eventType?: string;
  subjectId?: string;
  dimensions?: { product?: string; authMethod?: string; apiKeyId?: string };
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
        ProjectionExpression: 'ts, eventType, subjectId, dimensions.product, dimensions.authMethod, dimensions.apiKeyId',
        ExpressionAttributeValues: {
          ':loop': EMMA_MCP_LOOP_ID, ':start': start, ':end': end,
          ':event': EVT_MCP_TOOL_USED, ':product': 'zoma', ':method': 'api_key',
        },
        ExclusiveStartKey: cursor,
        ConsistentRead: true,
      }).promise();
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
): Promise<void> {
  if (!sink.usage) return;
  const midnight = new Date(now);
  midnight.setUTCHours(0, 0, 0, 0);
  const end = midnight.toISOString();
  const start = new Date(midnight.getTime() - DAY_MS).toISOString();
  const perKey = new Map<string, Map<string, number>>();
  for (const row of await data.rows(start, end)) {
    const { ts, subjectId, dimensions } = row;
    if (!ts || ts < start || ts >= end || !subjectId || row.eventType !== EVT_MCP_TOOL_USED ||
      dimensions?.product !== 'zoma' || dimensions.authMethod !== 'api_key' || !safeKeyId(dimensions.apiKeyId)) continue;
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
    if (accountId && calls) verified.push({ accountId, keyId, day: start.slice(0, 10), calls });
  }
  for (const total of verified) {
    try { await sink.usage(total); }
    catch (error) { console.warn('[zoma-daily-usage] sink failed:', error instanceof Error ? error.name : 'UnknownError'); }
  }
}
