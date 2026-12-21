/**
 * HubSpot activity sync: the event ledger, the work queue and the per-person lock. Items in the existing AW-SmartleadPushRuns
 * table (pk/sk, TTL attribute `ttl`, nothing scans it; outreachStopStore set the precedent), so no new table:
 *
 *   hubspot-activity#<digest(eventKey)> / EVENT       the ledger: one per event, written with attribute_not_exists in the same
 *                                                     transaction as the queue item, so the same event is admitted once (a resend,
 *                                                     a second instance, the next pass of a reply check). Keeps the outcome.
 *                                                     180 days: longer than a reply can be found again (a check reads the lead's
 *                                                     mail from the enrollment's start; sequences end well within that).
 *   hubspot-activity-queue / <digest(eventKey)>       the work: payload, tries, when it is next due, a lease. Deleted when finished.
 *                                                     30-day TTL: events held by the kill switch wait up to that long.
 *   hubspot-activity-lock#<digest(...)> / LOCK        one person (scope + address) and one contact (portal + contact id) at a time: a send
 *                                                     and a reply for the same contact never interleave their read-then-write of
 *                                                     hs_lead_status. Each lock outlasts the lease of the item that holds it.
 *
 * None of these carries listId, ownerId, kind, createdAt, active or leaseUntil, so they stay out of that table's indexes.
 * The digests are plain SHA-256 with a distinct prefix: the key shows no address.
 */
import AWS from 'aws-sdk';
import crypto from 'crypto';
import { SMARTLEAD_PUSH_RUNS_TABLE } from './smartleadPushRunDb';

export type ActivityKind = 'sent' | 'replied';

export interface ActivityPayload {
  kind: ActivityKind;
  /** The AgentWeb user the send or reply belongs to (sequence owner, sender owner). */
  userId: string;
  /** Where the config lives (outreachStopStore.scopeOf(userId)). */
  scope: string;
  /** The lead's address, in stopAddress form. */
  address: string;
  /** ISO time the email was sent or the reply received. */
  at: string;
  subject?: string;
  /** Plain text, capped. */
  text?: string;
  /** The mailbox it went from / came into, when known (display only). */
  mailbox?: string;
  /** A reply that asks to stop / unsubscribe (classified by the reply check that reported it). */
  askedToStop?: boolean;
}

export interface QueueItem extends ActivityPayload {
  id: string;
  tries: number;
  nextAttemptAt: number;
  claimedUntil?: number;
  /** Progress, so a retry does not redo a finished step. */
  statusDone?: boolean;
  timelineId?: string;
  timelineAttempted?: boolean;
  /** How many tries ran out of their time budget (DeadlineHit); capped by the worker. */
  deadlines?: number;
}

export const QUEUE_PK = 'hubspot-activity-queue';
const LEDGER_SK = 'EVENT';
const LOCK_SK = 'LOCK';
const DAY_S = 86_400;
export const LEDGER_DAYS = 180;
export const QUEUE_DAYS = 30;
const TXN_CONFLICT_RETRIES = 2;
export const TEXT_MAX = 8000;
export const SUBJECT_MAX = 500;
const QUERY_PAGES_MAX = 10;

type Client = Pick<AWS.DynamoDB.DocumentClient, 'get' | 'put' | 'update' | 'delete' | 'query' | 'transactWrite'>;
let client: Client | null = null;
const db = (): Client => (client ??= new AWS.DynamoDB.DocumentClient({ region: process.env.AWS_REGION || 'us-west-2', maxRetries: 2, httpOptions: { connectTimeout: 1000, timeout: 3000 } }));
/** Tests only. */
export function setActivityStoreClient(c: Client | null): void { client = c; }

const digest = (kind: string, ...parts: string[]) => crypto.createHash('sha256').update(`aw-hubspot-activity-${kind}:v1\0${parts.join('\0')}`).digest('hex');
export const eventIdOf = (eventKey: string): string => digest('event', eventKey);
const ledgerKey = (id: string) => ({ pk: `hubspot-activity#${id}`, sk: LEDGER_SK });
const lockKey = (kind: string, ...parts: string[]) => ({ pk: `hubspot-activity-lock#${digest(`lock-${kind}`, ...parts)}`, sk: LOCK_SK });
const ttlIn = (days: number, now = Date.now()) => Math.floor(now / 1000) + days * DAY_S;
const isConditional = (e: unknown) => (e as { code?: string })?.code === 'ConditionalCheckFailedException';
/** The cancellation reasons of a TransactionCanceledException (aws-sdk v2 often gives them only in the message: "[ConditionalCheckFailed, None]"). */
const cancelReasons = (e: unknown): string[] | null => {
  const err = e as { code?: string; message?: string; CancellationReasons?: Array<{ Code?: string }> };
  if (err?.code !== 'TransactionCanceledException') return null;
  if (Array.isArray(err.CancellationReasons)) return err.CancellationReasons.map((r) => String(r?.Code ?? 'None'));
  const listed = /\[([^\]]*)\]/.exec(String(err.message ?? ''));
  return listed ? listed[1].split(',').map((x) => x.trim()) : [];
};
const isCancelledByCondition = (e: unknown) => !!cancelReasons(e)?.includes('ConditionalCheckFailed');
const isTransactionConflict = (e: unknown) => !!cancelReasons(e)?.includes('TransactionConflict') || (e as { code?: string })?.code === 'TransactionConflictException';

const cap = (v: unknown, n: number): string | undefined => (typeof v === 'string' && v ? v.slice(0, n) : undefined);

/** Admits an event once. False when it was already admitted (a duplicate). Throws on a storage failure. */
export async function enqueueActivity(eventKey: string, payload: ActivityPayload, now = Date.now()): Promise<{ admitted: boolean; id: string }> {
  const id = eventIdOf(eventKey);
  const item: Record<string, unknown> = {
    pk: QUEUE_PK, sk: id,
    evKind: payload.kind, userId: payload.userId, scope: payload.scope, address: payload.address, at: payload.at,
    ...(cap(payload.subject, SUBJECT_MAX) ? { subject: cap(payload.subject, SUBJECT_MAX) } : {}),
    ...(cap(payload.text, TEXT_MAX) ? { text: cap(payload.text, TEXT_MAX) } : {}),
    ...(cap(payload.mailbox, 320) ? { mailbox: cap(payload.mailbox, 320) } : {}),
    ...(payload.askedToStop === true ? { askedStop: true } : {}),
    tries: 0, nextAttemptAt: now, queuedAt: new Date(now).toISOString(), ttl: ttlIn(QUEUE_DAYS, now),
  };
  for (let attempt = 0; ; attempt++) {
    try {
      await db().transactWrite({
        TransactItems: [
          { Put: { TableName: SMARTLEAD_PUSH_RUNS_TABLE, Item: { ...ledgerKey(id), evKind: payload.kind, outcome: 'queued', queuedAt: item.queuedAt, ttl: ttlIn(LEDGER_DAYS, now) }, ConditionExpression: 'attribute_not_exists(pk)' } },
          { Put: { TableName: SMARTLEAD_PUSH_RUNS_TABLE, Item: item, ConditionExpression: 'attribute_not_exists(pk)' } },
        ],
      }).promise();
      return { admitted: true, id };
    } catch (e) {
      if (isCancelledByCondition(e)) return { admitted: false, id };
      // Two instances admitting the same event at once: one transaction wins, the other is cancelled with TransactionConflict. Try again (the
      // condition then says "already admitted"); if it still conflicts, the other instance holds it: not admitted here, not a failure.
      if (isTransactionConflict(e)) {
        if (attempt < TXN_CONFLICT_RETRIES) { await new Promise((res) => setTimeout(res, 50 * (attempt + 1))); continue; }
        return { admitted: false, id };
      }
      throw e;
    }
  }
}

const toQueueItem = (row: any): QueueItem | null => {
  if (!row || typeof row.sk !== 'string' || (row.evKind !== 'sent' && row.evKind !== 'replied')) return null;
  if (typeof row.userId !== 'string' || typeof row.scope !== 'string' || typeof row.address !== 'string' || typeof row.at !== 'string') return null;
  return {
    id: row.sk, kind: row.evKind, userId: row.userId, scope: row.scope, address: row.address, at: row.at,
    ...(typeof row.subject === 'string' ? { subject: row.subject } : {}),
    ...(typeof row.text === 'string' ? { text: row.text } : {}),
    ...(typeof row.mailbox === 'string' ? { mailbox: row.mailbox } : {}),
    tries: Number(row.tries) || 0,
    nextAttemptAt: Number(row.nextAttemptAt) || 0,
    ...(Number.isFinite(Number(row.claimedUntil)) && row.claimedUntil !== undefined ? { claimedUntil: Number(row.claimedUntil) } : {}),
    ...(row.statusDone === true ? { statusDone: true } : {}),
    ...(typeof row.timelineId === 'string' && row.timelineId ? { timelineId: row.timelineId } : {}),
    ...(row.timelineAttempted === true ? { timelineAttempted: true } : {}),
    ...(Number(row.deadlines) > 0 ? { deadlines: Number(row.deadlines) } : {}),
    ...(row.askedStop === true ? { askedToStop: true } : {}),
  };
};

/** Due, unleased work, oldest due first, at most `limit`. */
export async function dueActivities(limit = 50, now = Date.now()): Promise<QueueItem[]> {
  const found: QueueItem[] = [];
  let start: AWS.DynamoDB.DocumentClient.Key | undefined;
  for (let page = 0; page < QUERY_PAGES_MAX && found.length < limit; page++) {
    const out = await db().query({
      TableName: SMARTLEAD_PUSH_RUNS_TABLE,
      KeyConditionExpression: 'pk = :pk',
      FilterExpression: 'nextAttemptAt <= :now AND (attribute_not_exists(claimedUntil) OR claimedUntil < :now)',
      ExpressionAttributeValues: { ':pk': QUEUE_PK, ':now': now },
      ...(start ? { ExclusiveStartKey: start } : {}),
    }).promise();
    for (const row of out.Items ?? []) { const q = toQueueItem(row); if (q) found.push(q); }
    start = out.LastEvaluatedKey;
    if (!start) break;
  }
  return found.sort((a, b) => a.nextAttemptAt - b.nextAttemptAt).slice(0, limit);
}

/** How many events are waiting (for the status view). Counts at most one page per call budget. */
export async function pendingActivityCount(scope?: string): Promise<number> {
  let n = 0;
  let start: AWS.DynamoDB.DocumentClient.Key | undefined;
  for (let page = 0; page < QUERY_PAGES_MAX; page++) {
    const out = await db().query({
      TableName: SMARTLEAD_PUSH_RUNS_TABLE,
      KeyConditionExpression: 'pk = :pk',
      ...(scope ? { FilterExpression: '#sc = :scope', ExpressionAttributeNames: { '#sc': 'scope' } } : {}),
      ExpressionAttributeValues: { ':pk': QUEUE_PK, ...(scope ? { ':scope': scope } : {}) },
      ProjectionExpression: 'sk',
      ...(start ? { ExclusiveStartKey: start } : {}),
    }).promise();
    n += (out.Items ?? []).length;
    start = out.LastEvaluatedKey;
    if (!start) break;
  }
  return n;
}

/** Takes a lease on one queued item. Null when another instance holds it, it is not due, or it is gone. Counts a try. */
export async function claimActivity(id: string, leaseMs: number, now = Date.now()): Promise<QueueItem | null> {
  try {
    const out = await db().update({
      TableName: SMARTLEAD_PUSH_RUNS_TABLE,
      Key: { pk: QUEUE_PK, sk: id },
      UpdateExpression: 'SET claimedUntil = :until, tries = if_not_exists(tries, :zero) + :one',
      ConditionExpression: 'attribute_exists(pk) AND nextAttemptAt <= :now AND (attribute_not_exists(claimedUntil) OR claimedUntil < :now)',
      ExpressionAttributeValues: { ':until': now + leaseMs, ':now': now, ':zero': 0, ':one': 1 },
      ReturnValues: 'ALL_NEW',
    }).promise();
    return toQueueItem(out.Attributes);
  } catch (e) {
    if (isConditional(e)) return null;
    throw e;
  }
}

/** Saves progress under the lease (a lost lease is not an error: the other holder redoes it, and every step is idempotent). */
export async function saveProgress(id: string, progress: { statusDone?: boolean; timelineId?: string; timelineAttempted?: boolean }): Promise<void> {
  const sets: string[] = [];
  const values: Record<string, unknown> = {};
  if (progress.statusDone) { sets.push('statusDone = :sd'); values[':sd'] = true; }
  if (progress.timelineId) { sets.push('timelineId = :tid'); values[':tid'] = progress.timelineId; }
  if (progress.timelineAttempted) { sets.push('timelineAttempted = :ta'); values[':ta'] = true; }
  // timelineAttempted = false: the create was answered with a refusal (it certainly made nothing), so the next try may create without looking first.
  const remove = progress.timelineAttempted === false ? ' REMOVE timelineAttempted' : '';
  if (!sets.length && !remove) return;
  try {
    await db().update({
      TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: { pk: QUEUE_PK, sk: id }, UpdateExpression: `${sets.length ? `SET ${sets.join(', ')}` : ''}${remove}`.trim(),
      ConditionExpression: 'attribute_exists(pk)', ...(sets.length ? { ExpressionAttributeValues: values } : {}),
    }).promise();
  } catch (e) {
    if (!isConditional(e)) throw e;
  }
}

/** Puts the item back for a later try (releases the lease). */
/** The lease condition: the item still carries the claim this holder made (another instance's later claim changes it). */
const leaseHeld = (claimedUntil: number | undefined) => (claimedUntil === undefined
  ? { cond: 'attribute_exists(pk)', values: {} as Record<string, unknown> }
  : { cond: 'attribute_exists(pk) AND claimedUntil = :cu', values: { ':cu': claimedUntil } as Record<string, unknown> });

export async function rescheduleActivity(id: string, nextAttemptAt: number, reason: string, claimedUntil?: number, opts: { countDeadline?: boolean } = {}): Promise<void> {
  const held = leaseHeld(claimedUntil);
  try {
    await db().update({
      TableName: SMARTLEAD_PUSH_RUNS_TABLE,
      Key: { pk: QUEUE_PK, sk: id },
      UpdateExpression: `SET nextAttemptAt = :next, lastError = :why${opts.countDeadline ? ', deadlines = if_not_exists(deadlines, :zero) + :one' : ''} REMOVE claimedUntil`,
      ConditionExpression: held.cond,
      ExpressionAttributeValues: { ':next': nextAttemptAt, ':why': reason.slice(0, 100), ...(opts.countDeadline ? { ':zero': 0, ':one': 1 } : {}), ...held.values },
    }).promise();
  } catch (e) {
    if (!isConditional(e)) throw e;
  }
}

/** Puts back without counting the try (lock busy, portal paused): the claim's increment is undone. */
export async function deferActivity(id: string, nextAttemptAt: number, reason: string, claimedUntil?: number): Promise<void> {
  const held = leaseHeld(claimedUntil);
  try {
    await db().update({
      TableName: SMARTLEAD_PUSH_RUNS_TABLE,
      Key: { pk: QUEUE_PK, sk: id },
      UpdateExpression: 'SET nextAttemptAt = :next, lastError = :why, tries = tries - :one REMOVE claimedUntil',
      ConditionExpression: held.cond,
      ExpressionAttributeValues: { ':next': nextAttemptAt, ':why': reason.slice(0, 100), ':one': 1, ...held.values },
    }).promise();
  } catch (e) {
    if (!isConditional(e)) throw e;
  }
}

/** Finishes an event: the outcome goes on the ledger (kept), the work item is removed. */
export async function finishActivity(id: string, outcome: string, result: Record<string, string | number | boolean> = {}, claimedUntil?: number): Promise<void> {
  await db().update({
    TableName: SMARTLEAD_PUSH_RUNS_TABLE,
    Key: ledgerKey(id),
    UpdateExpression: 'SET outcome = :o, finishedAt = :at, #r = :r',
    ExpressionAttributeNames: { '#r': 'result' },
    ExpressionAttributeValues: { ':o': outcome, ':at': new Date().toISOString(), ':r': result },
  }).promise();
  const held = leaseHeld(claimedUntil);
  try {
    await db().delete({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: { pk: QUEUE_PK, sk: id }, ConditionExpression: held.cond, ...(claimedUntil !== undefined ? { ExpressionAttributeValues: held.values } : {}) }).promise();
  } catch (e) {
    if (!isConditional(e)) throw e; // another holder has it now: it finishes it
  }
}

export interface HeldLock { key: { pk: string; sk: string }; token: string; until: number; release(): Promise<void> }

async function acquireLock(key: { pk: string; sk: string }, leaseMs: number, now: number): Promise<HeldLock | null> {
  const token = crypto.randomBytes(12).toString('hex');
  const until = now + leaseMs;
  try {
    await db().put({
      TableName: SMARTLEAD_PUSH_RUNS_TABLE,
      Item: { ...key, token, until, ttl: ttlIn(1, now) },
      ConditionExpression: 'attribute_not_exists(pk) OR #u < :now',
      ExpressionAttributeNames: { '#u': 'until' },
      ExpressionAttributeValues: { ':now': now },
    }).promise();
  } catch (e) {
    if (isConditional(e)) return null;
    throw e;
  }
  return {
    key, token, until,
    release: async () => {
      try {
        await db().delete({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: key, ConditionExpression: '#t = :t', ExpressionAttributeNames: { '#t': 'token' }, ExpressionAttributeValues: { ':t': token } }).promise();
      } catch (e) {
        if (!isConditional(e)) console.warn('[hubspotActivity] could not release a lock (it expires on its own):', (e as Error)?.name);
      }
    },
  };
}

/** One person (scope + address) at a time. Null when someone else holds it. */
export const lockPerson = (scope: string, address: string, leaseMs: number, now = Date.now()) => acquireLock(lockKey('person', scope, address), leaseMs, now);
/** One HubSpot contact (portal + id) at a time: two addresses of the same contact take different person locks. Null when someone else holds it. */
export const lockContact = (portal: string, contactId: string, leaseMs: number, now = Date.now()) => acquireLock(lockKey('contact', portal, contactId), leaseMs, now);

/**
 * True when this holder still has the item's lease (its claim is unchanged) and every lock (same token, not expired), checked in one conditional
 * transaction. Called right before each write to HubSpot: a holder that lost any of them stops.
 */
export async function confirmHold(id: string, claimedUntil: number | undefined, locks: HeldLock[], now = Date.now()): Promise<boolean> {
  if (claimedUntil === undefined || claimedUntil <= now || locks.some((l) => l.until <= now)) return false;
  try {
    await db().transactWrite({
      TransactItems: [
        { ConditionCheck: { TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: { pk: QUEUE_PK, sk: id }, ConditionExpression: 'claimedUntil = :cu', ExpressionAttributeValues: { ':cu': claimedUntil } } },
        ...locks.map((l) => ({ ConditionCheck: {
          TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: l.key, ConditionExpression: '#t = :t AND #u > :now',
          ExpressionAttributeNames: { '#t': 'token', '#u': 'until' }, ExpressionAttributeValues: { ':t': l.token, ':now': now },
        } })),
      ],
    }).promise();
    return true;
  } catch (e) {
    if (cancelReasons(e)) return false;
    throw e;
  }
}
