/**
 * `${prefix}AW-ZomaAdEvents`: visits to zomamcp.com that may be measured, and the events waiting to go to Meta (zomaAdEvents.ts).
 *
 *   pk `visit#<vid>`     one per visitor, overwritten by a later visit
 *   pk `event#<eventId>` one per event; the key is what makes each event happen once
 *
 * Every item, sent and failed ones included, carries a TTL of 30 days, as the ZOMA privacy notice says. The payload (hashed email, IP,
 * user agent) is dropped as soon as an event is sent or given up on. The index holds pending events only: `queue` is removed when done.
 */
import AWS from 'aws-sdk';
import type { AdEventStore, AdVisit, MetaEvent, PendingEvent } from './zomaAdEvents';

const TABLE_PREFIX = process.env.NODE_ENV === 'development' ? 'Dev-' : '';
export const ZOMA_AD_EVENTS_TABLE = `${TABLE_PREFIX}AW-ZomaAdEvents`;
export const ZOMA_AD_EVENTS_TTL_ATTRIBUTE = 'ttl';
export const ZOMA_AD_EVENTS_QUEUE_INDEX = 'queue-nextAttemptAt-index';
const QUEUE = 'pending';
const KEEP_MS = 30 * 24 * 3600 * 1000;

/** Created at boot by ensureCriticalTables, which also turns the TTL on. */
export const ZOMA_AD_EVENTS_TABLE_SPEC: AWS.DynamoDB.CreateTableInput = {
  TableName: ZOMA_AD_EVENTS_TABLE,
  AttributeDefinitions: [
    { AttributeName: 'pk', AttributeType: 'S' },
    { AttributeName: 'queue', AttributeType: 'S' },
    { AttributeName: 'nextAttemptAt', AttributeType: 'N' },
  ],
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
  GlobalSecondaryIndexes: [{
    IndexName: ZOMA_AD_EVENTS_QUEUE_INDEX,
    KeySchema: [{ AttributeName: 'queue', KeyType: 'HASH' }, { AttributeName: 'nextAttemptAt', KeyType: 'RANGE' }],
    Projection: { ProjectionType: 'ALL' },
  }],
  BillingMode: 'PAY_PER_REQUEST',
};

const isConditionFailure = (e: unknown) => (e as { code?: string } | undefined)?.code === 'ConditionalCheckFailedException';

export class ZomaAdEventStore implements AdEventStore {
  constructor(
    private readonly db: AWS.DynamoDB.DocumentClient = new AWS.DynamoDB.DocumentClient({ region: process.env.AWS_REGION || 'us-west-2' }),
    private readonly table: string = ZOMA_AD_EVENTS_TABLE,
  ) {}

  async saveVisit(visit: AdVisit): Promise<void> {
    await this.db.put({ TableName: this.table, Item: { pk: `visit#${visit.vid}`, ...visit, ttl: Math.floor((visit.at + KEEP_MS) / 1000) } }).promise();
  }

  async getVisit(vid: string): Promise<AdVisit | null> {
    const { Item } = await this.db.get({ TableName: this.table, Key: { pk: `visit#${vid}` }, ConsistentRead: true }).promise();
    return (Item as AdVisit | undefined) ?? null;
  }

  async enqueue(event: MetaEvent, vid: string, now: number): Promise<boolean> {
    try {
      await this.db.put({
        TableName: this.table,
        Item: {
          pk: `event#${event.event_id}`, vid, payload: event, queue: QUEUE, nextAttemptAt: now, attempts: 0,
          ttl: Math.floor((now + KEEP_MS) / 1000),
        },
        ConditionExpression: 'attribute_not_exists(pk)',
      }).promise();
      return true;
    } catch (error) {
      if (isConditionFailure(error)) return false;
      throw error;
    }
  }

  private async pending(now: number, limit?: number) {
    const { Items } = await this.db.query({
      TableName: this.table,
      IndexName: ZOMA_AD_EVENTS_QUEUE_INDEX,
      KeyConditionExpression: '#queue = :queue AND nextAttemptAt <= :now',
      ExpressionAttributeNames: { '#queue': 'queue' },
      ExpressionAttributeValues: { ':queue': QUEUE, ':now': now },
      ...(limit ? { Limit: limit } : {}),
    }).promise();
    return Items ?? [];
  }

  async due(now: number, limit: number): Promise<PendingEvent[]> {
    return (await this.pending(now, limit)).filter((i) => i.payload).map((i) => ({
      eventId: String(i.pk).slice('event#'.length), payload: i.payload as MetaEvent, attempts: Number(i.attempts), nextAttemptAt: Number(i.nextAttemptAt),
    }));
  }

  async claim(event: PendingEvent, retryAt: number): Promise<boolean> {
    try {
      await this.db.update({
        TableName: this.table,
        Key: { pk: `event#${event.eventId}` },
        UpdateExpression: 'SET nextAttemptAt = :retryAt, attempts = attempts + :one',
        ConditionExpression: '#queue = :queue AND nextAttemptAt = :seen',
        ExpressionAttributeNames: { '#queue': 'queue' },
        ExpressionAttributeValues: { ':retryAt': retryAt, ':one': 1, ':queue': QUEUE, ':seen': event.nextAttemptAt },
      }).promise();
      return true;
    } catch (error) {
      if (isConditionFailure(error)) return false;
      throw error;
    }
  }

  private async finish(eventId: string, status: 'sent' | 'failed' | 'forgotten', error?: string): Promise<void> {
    await this.db.update({
      TableName: this.table,
      Key: { pk: `event#${eventId}` },
      UpdateExpression: `SET #status = :status${error ? ', lastError = :error' : ''} REMOVE #queue, nextAttemptAt, payload`,
      ExpressionAttributeNames: { '#queue': 'queue', '#status': 'status' },
      ExpressionAttributeValues: { ':status': status, ...(error ? { ':error': error } : {}) },
      ConditionExpression: 'attribute_exists(pk)',
    }).promise().catch((e) => { if (!isConditionFailure(e)) throw e; });
  }

  markSent(eventId: string): Promise<void> { return this.finish(eventId, 'sent'); }

  async markFailed(eventId: string, error: string, final: boolean): Promise<void> {
    if (final) return this.finish(eventId, 'failed', error);
    await this.db.update({
      TableName: this.table, Key: { pk: `event#${eventId}` },
      UpdateExpression: 'SET lastError = :error', ConditionExpression: 'attribute_exists(pk)', ExpressionAttributeValues: { ':error': error },
    }).promise().catch((e) => { if (!isConditionFailure(e)) throw e; });
  }

  async forget(vid: string): Promise<void> {
    await this.db.delete({ TableName: this.table, Key: { pk: `visit#${vid}` } }).promise();
    for (const item of await this.pending(Number.MAX_SAFE_INTEGER)) {
      if (item.vid === vid) await this.finish(String(item.pk).slice('event#'.length), 'forgotten');
    }
  }
}
