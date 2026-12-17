/**
 * ENG-3401: where "this person replied to our outreach" is kept. Three kinds of small item in the existing table AW-SmartleadPushRuns (it already has a TTL
 * attribute, point-in-time recovery, and nothing scans it; AW-SequenceEnrollments has no TTL and the drip worker scans it, so rows there would grow every pass):
 *
 *   outreach-sent#<accountId>#<gmailId>       a Gmail send that was outreach (expires after 90 days; older ones are ignored when read)
 *   outreach-stop#<scope>#<address>           the stop itself, one per organisation (or user with none) and lower-cased address: the source of truth
 *   outreach-answered#<accountId>#<messageId> an agent already answered this message of a stopped person (it may do so once)
 *
 * None of them carries listId, ownerId, kind, createdAt, active or leaseUntil, so they stay out of that table's indexes. Every write is a single-item
 * conditional write. Nothing here decides who is stopped: see outreachStop.
 */
import AWS from 'aws-sdk';
import { userDb } from './db';
import { SMARTLEAD_PUSH_RUNS_TABLE } from './smartleadPushRunDb';

export type OutreachStopKind = 'replied' | 'not_interested';
/** The stored stop. Active while `resumedAt` is missing or before `at` (a reply that came after a person brought them back stops them again). */
export interface StopRow { scope: string; address: string; at: string; kind: OutreachStopKind; replyId: string; rev: number; resumedAt?: string; resumedBy?: string }

const SK = 'OUTREACH';
const DAY_MS = 86_400_000;
export const OUTREACH_SENT_DAYS = 90;
const ANSWERED_DAYS = 400;
const SCOPE_TTL_MS = 60_000;
const BATCH = 100;

type Client = Pick<AWS.DynamoDB.DocumentClient, 'get' | 'put' | 'update' | 'delete' | 'batchGet'>;
let client: Client | null = null;
const db = (): Client => (client ??= new AWS.DynamoDB.DocumentClient({ region: process.env.AWS_REGION || 'us-west-2' }));
/** Tests only. */
export function setOutreachStoreClient(c: Client | null): void { client = c; scopes.clear(); }

const isConditional = (e: unknown) => (e as { code?: string })?.code === 'ConditionalCheckFailedException';
const time = (v: unknown): number => { const t = Date.parse(String(v ?? '')); return Number.isFinite(t) ? t : NaN; };
const ttlIn = (days: number) => Math.floor((Date.now() + days * DAY_MS) / 1000);
/** A key part as stored: percent-encoded, so a `#` in an address or a provider id cannot run into the next part. */
const part = (v: string): string => { const s = String(v ?? '').trim(); if (!s || s.length > 500) throw new Error('outreach store: unusable key'); return encodeURIComponent(s); };
const stopKey = (scope: string, address: string) => ({ pk: `outreach-stop#${part(scope)}#${part(address.toLowerCase())}`, sk: SK });

// ─── Scope ──────────────────────────────────────────────────────────────

const scopes = new Map<string, { scope: string; until: number }>();
/** Whose stops these are: the user's organisation, or the user alone. Cached a minute; a failed read throws and is not cached. */
export async function scopeOf(userId: string): Promise<string> {
  const hit = scopes.get(userId);
  if (hit && hit.until > Date.now()) return hit.scope;
  const user = (await userDb.getUserById(userId)) as { orgId?: string } | null;
  const scope = user?.orgId ? `org:${user.orgId}` : `user:${userId}`;
  if (scopes.size > 5000) scopes.clear();
  scopes.set(userId, { scope, until: Date.now() + SCOPE_TTL_MS });
  return scope;
}

/** The distinct scopes of these users. */
export async function scopesOf(userIds: Array<string | undefined>): Promise<string[]> {
  const ids = [...new Set(userIds.filter((u): u is string => !!u))];
  return [...new Set(await Promise.all(ids.map(scopeOf)))];
}

// ─── Outreach sends ─────────────────────────────────────────────────────

/** Records that this Gmail message (the id Gmail returned for the send) was outreach. */
export async function recordOutreachSent(accountId: string, gmailId: string, userId: string): Promise<void> {
  await db().put({
    TableName: SMARTLEAD_PUSH_RUNS_TABLE,
    Item: { pk: `outreach-sent#${part(accountId)}#${part(gmailId)}`, sk: SK, userId, sentAt: new Date().toISOString(), purpose: 'outreach', ttl: ttlIn(OUTREACH_SENT_DAYS) },
  }).promise();
}

/** Whether this sent Gmail message was outreach sent in the last 90 days. Throws when it cannot be read. */
export async function isOutreachSent(accountId: string, gmailId: string): Promise<boolean> {
  const { Item } = await db().get({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: { pk: `outreach-sent#${part(accountId)}#${part(gmailId)}`, sk: SK }, ConsistentRead: true }).promise();
  return !!Item && Date.now() - time(Item.sentAt) <= OUTREACH_SENT_DAYS * DAY_MS;
}

// ─── Stops ──────────────────────────────────────────────────────────────

const toStop = (item: any): StopRow | null => {
  if (!item) return null;
  const at = String(item.at ?? '');
  return {
    scope: String(item.scope ?? ''), address: String(item.address ?? ''), at, kind: item.stopKind === 'replied' ? 'replied' : 'not_interested', // anything unreadable is the stronger stop
    replyId: String(item.replyId ?? ''), rev: Number(item.rev) || 0,
    ...(item.resumedAt ? { resumedAt: String(item.resumedAt), resumedBy: String(item.resumedBy ?? '') } : {}),
  };
};

/** The stop in force, or null. A time that cannot be read counts as in force. */
export function isActive(row: StopRow | null): row is StopRow {
  if (!row) return false;
  if (!row.resumedAt) return true;
  const at = time(row.at);
  return Number.isNaN(at) || at > time(row.resumedAt);
}

export async function getStop(scope: string, address: string, consistent = false): Promise<StopRow | null> {
  const { Item } = await db().get({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: stopKey(scope, address), ConsistentRead: consistent }).promise();
  return toStop(Item);
}

/** One BatchGetItem; where the role may not batch-read this table (not verified for it), the same keys one GetItem each. */
async function batchRead(keys: AWS.DynamoDB.DocumentClient.KeyList, consistent: boolean): Promise<AWS.DynamoDB.DocumentClient.BatchGetItemOutput> {
  try {
    return await db().batchGet({ RequestItems: { [SMARTLEAD_PUSH_RUNS_TABLE]: { Keys: keys, ConsistentRead: consistent } } }).promise();
  } catch (e) {
    if ((e as { code?: string })?.code !== 'AccessDeniedException') throw e;
    const items = await Promise.all(keys.map(async (Key) => (await db().get({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key, ConsistentRead: consistent }).promise()).Item));
    return { Responses: { [SMARTLEAD_PUSH_RUNS_TABLE]: items.filter((i): i is AWS.DynamoDB.DocumentClient.AttributeMap => !!i) } };
  }
}

/** Every stop in force for these addresses in these scopes, by lower-cased address (the strongest and latest when several scopes hold one). Throws when any read fails. */
export async function getActiveStops(scopes: string[], addresses: string[], consistent = false): Promise<Map<string, StopRow>> {
  const keys = [...new Set(addresses.map((a) => String(a ?? '').trim().toLowerCase()).filter(Boolean))].flatMap((a) => scopes.map((s) => stopKey(s, a)));
  const found: StopRow[] = [];
  for (let i = 0; i < keys.length; i += BATCH) {
    let pending: AWS.DynamoDB.DocumentClient.KeyList = keys.slice(i, i + BATCH);
    for (let attempt = 0; pending.length > 0; attempt++) {
      if (attempt >= 4) throw new Error('outreach store: keys left unread');
      if (attempt > 0) await new Promise((r) => setTimeout(r, 50 * 2 ** attempt));
      const res = await batchRead(pending, consistent);
      for (const item of res.Responses?.[SMARTLEAD_PUSH_RUNS_TABLE] ?? []) { const row = toStop(item); if (row) found.push(row); }
      pending = (res.UnprocessedKeys?.[SMARTLEAD_PUSH_RUNS_TABLE]?.Keys ?? []) as AWS.DynamoDB.DocumentClient.KeyList;
    }
  }
  const out = new Map<string, StopRow>();
  for (const row of found.filter(isActive)) {
    const key = row.address.toLowerCase();
    const was = out.get(key);
    out.set(key, !was ? row : { ...row, at: time(row.at) >= time(was.at) ? row.at : was.at, kind: row.kind === 'not_interested' || was.kind === 'not_interested' ? 'not_interested' : 'replied' });
  }
  return out;
}

/**
 * Records a reply. A reply already counted, or one that arrived before a person brought them back, changes nothing (`lifted` for the latter): reading it again does
 * not undo the person's decision. Otherwise the stop takes the latest time, and "not interested" is never softened by a later reply while it is in force.
 */
export async function markStop(scope: string, address: string, reply: { at: string; kind: OutreachStopKind; replyId: string }): Promise<{ changed: boolean; lifted?: true }> {
  const email = address.trim().toLowerCase();
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await getStop(scope, email, true);
    let next: { at: string; kind: OutreachStopKind; replyId: string };
    if (!row) next = reply;
    else if (row.replyId === reply.replyId) return { changed: false, ...(isActive(row) ? {} : { lifted: true as const }) };
    else if (!isActive(row)) {
      if (!(time(reply.at) > time((row as StopRow).resumedAt))) return { changed: false, lifted: true }; // the cast: isActive is a type guard, so a resumed row reads as null here
      next = reply; // a new reply after the bring-back: only it counts
    } else {
      const later = time(reply.at) > time(row.at);
      next = { at: later ? reply.at : row.at, kind: row.kind === 'not_interested' || reply.kind === 'not_interested' ? 'not_interested' : 'replied', replyId: later ? reply.replyId : row.replyId };
      if (next.at === row.at && next.kind === row.kind) return { changed: false };
    }
    try {
      await db().put({
        TableName: SMARTLEAD_PUSH_RUNS_TABLE,
        Item: { ...stopKey(scope, email), scope, address: email, at: next.at, stopKind: next.kind, replyId: next.replyId, rev: (row?.rev ?? 0) + 1, updatedAt: new Date().toISOString(),
          ...(row?.resumedAt ? { resumedAt: row.resumedAt, resumedBy: row.resumedBy } : {}) },
        ConditionExpression: row ? 'rev = :rev' : 'attribute_not_exists(pk)',
        ...(row ? { ExpressionAttributeValues: { ':rev': row.rev } } : {}),
      }).promise();
      return { changed: true };
    } catch (e) {
      if (!isConditional(e)) throw e;
    }
  }
  throw new Error('outreach store: the stop kept changing');
}

/** A person brings them back. Only while the stop is as read: a reply recorded in between wins (false). */
export async function resumeStop(row: StopRow, by: string): Promise<boolean> {
  try {
    await db().update({
      TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: stopKey(row.scope, row.address),
      UpdateExpression: 'SET resumedAt = :now, resumedBy = :by, rev = :next, updatedAt = :now',
      ConditionExpression: 'rev = :rev',
      ExpressionAttributeValues: { ':now': new Date(Math.max(Date.now(), time(row.at) + 1 || 0)).toISOString(), ':by': by, ':rev': row.rev, ':next': row.rev + 1 },
    }).promise();
    return true;
  } catch (e) {
    if (isConditional(e)) return false;
    throw e;
  }
}

// ─── Answers ────────────────────────────────────────────────────────────

const answeredKey = (accountId: string, messageId: string) => ({ pk: `outreach-answered#${part(accountId)}#${part(messageId)}`, sk: SK });

/** Claims the one agent answer to this message. False when an agent already answered it. */
export async function claimAnswer(accountId: string, messageId: string): Promise<boolean> {
  try {
    await db().put({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Item: { ...answeredKey(accountId, messageId), answeredAt: new Date().toISOString(), ttl: ttlIn(ANSWERED_DAYS) }, ConditionExpression: 'attribute_not_exists(pk)' }).promise();
    return true;
  } catch (e) {
    if (isConditional(e)) return false;
    throw e;
  }
}

/** The send did not go out: the message may be answered again. */
export async function releaseAnswer(accountId: string, messageId: string): Promise<void> {
  await db().delete({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: answeredKey(accountId, messageId) }).promise();
}
