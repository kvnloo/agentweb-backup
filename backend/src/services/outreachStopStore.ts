/**
 * ENG-3401: where "this person replied to our outreach" is kept. Two kinds of small item in the existing table AW-SmartleadPushRuns (it already has a TTL
 * attribute, point-in-time recovery, and nothing scans it; AW-SequenceEnrollments has no TTL and the drip worker scans it, so rows there would grow every pass):
 *
 *   outreach-sent#<accountId>#<gmailId>   a Gmail send that was outreach, with digests of the lead addresses it went to (only a reply by one of them
 *                                          counts); expires after 90 days, older ones are ignored when read
 *   outreach-stop#<digest(scope, address)> the stop itself, one per scope (an organisation, or a user) and address: the source of truth. No address is
 *                                          stored. No expiry: a stop lasts until a person lifts it, or its account or organisation is deleted
 *   outreach-scope#<digest(scope)> / <stop pk>  one per stop row, so the rows of a scope can be found and deleted with it (deleteScopeStops)
 *
 * The digests are plain versioned SHA-256 (a distinct prefix per kind), deliberately not keyed by a server secret: a rotated secret would make every stop
 * unfindable and silently let the people they stopped be written to again. The table holds nothing AW-Leads does not already hold in clear (the addresses).
 *
 * None of them carries listId, ownerId, kind, createdAt, active or leaseUntil, so they stay out of that table's indexes. Every write is a single-item
 * conditional write. Nothing here decides who is stopped: see outreachStop.
 */
import AWS from 'aws-sdk';
import { orgDb, userDb } from './db';
import crypto from 'crypto';
import { SMARTLEAD_PUSH_RUNS_TABLE } from './smartleadPushRunDb';

export type OutreachStopKind = 'replied' | 'not_interested';
/**
 * A stop as read. `address` is the one it was looked up by (it is not stored). Active while nobody brought them back, or a reply came after what the person saw
 * when they did (`seenAt`; on rows lifted before it was kept, `resumedAt`).
 */
export interface StopRow { scope: string; address: string; at: string; kind: OutreachStopKind; replyId: string; rev: number; resumedAt?: string; resumedBy?: string; seenAt?: string }

const SK = 'OUTREACH';
const DAY_MS = 86_400_000;
export const OUTREACH_SENT_DAYS = 90;
const SCOPE_TTL_MS = 60_000;
const BATCH = 100;

type Client = Pick<AWS.DynamoDB.DocumentClient, 'get' | 'put' | 'update' | 'batchGet' | 'query' | 'delete'>;
let client: Client | null = null;
/** Every read is checked before a send: about 1.5 seconds and one retry at most, then it fails (and the send waits or is refused, as for any failed read). */
const db = (): Client => (client ??= new AWS.DynamoDB.DocumentClient({ region: process.env.AWS_REGION || 'us-west-2', maxRetries: 1, httpOptions: { connectTimeout: 1000, timeout: 1500 } }));
/** Tests only: the client of every read and write here, the detached record included. */
export function setOutreachStoreClient(c: Client | null): void { client = c; recordClient = c; scopes.clear(); }

const isConditional = (e: unknown) => (e as { code?: string })?.code === 'ConditionalCheckFailedException';
const time = (v: unknown): number => { const t = Date.parse(String(v ?? '')); return Number.isFinite(t) ? t : NaN; };
const ttlIn = (days: number) => Math.floor((Date.now() + days * DAY_MS) / 1000);
/** A key part as stored: percent-encoded, so a `#` in a provider id cannot run into the next part. */
const part = (v: string): string => { const s = String(v ?? '').trim(); if (!s || s.length > 500) throw new Error('outreach store: unusable key'); return encodeURIComponent(s); };

/**
 * The one form of an address every stop is written and read under: trimmed and lower-cased in full (not only A-Z), so the writer and every reader agree whatever
 * case either was given. Null when the value is not one plain address (or its angle-bracketed form). Linear: one bounded pass, no backtracking.
 */
export function stopAddress(value: unknown): string | null {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > 320) return null;
  const inner = raw.startsWith('<') && raw.endsWith('>') ? raw.slice(1, -1).trim() : raw;
  return /^[^\s@<>",;()]+@[^\s@<>",;()]+$/.test(inner) ? inner.toLowerCase() : null;
}

/** A versioned, unkeyed SHA-256 over the parts (NUL-separated, so no two part lists give the same input). Never change a prefix: stored keys use it. */
const digest = (kind: 'stop' | 'scope' | 'recipient', ...parts: string[]) => crypto.createHash('sha256').update(`aw-outreach-${kind}:v1\0${parts.join('\0')}`).digest('hex');
const stopKey = (scope: string, address: string) => {
  const email = stopAddress(address);
  if (!scope || !email) throw new Error('outreach store: unusable key');
  return { pk: `outreach-stop#${digest('stop', scope, email)}`, sk: SK };
};
/** Where the stop rows of a scope are listed. */
const scopeIndexPk = (scope: string) => `outreach-scope#${digest('scope', scope)}`;
/** A lead address as an outreach record keeps it: a digest, never the address. */
const recipientDigest = (address: string) => digest('recipient', address);

// ─── Scope ──────────────────────────────────────────────────────────────

const scopes = new Map<string, { scope: string; reads: string[]; until: number }>();
async function scopeEntry(userId: string): Promise<{ scope: string; reads: string[] }> {
  const hit = scopes.get(userId);
  if (hit && hit.until > Date.now()) return hit;
  const user = (await userDb.getUserById(userId)) as { orgId?: string } | null;
  const own = `user:${userId}`;
  const entry = user?.orgId ? { scope: `org:${user.orgId}`, reads: [`org:${user.orgId}`, own] } : { scope: own, reads: [own] };
  if (scopes.size > 5000) scopes.clear();
  scopes.set(userId, { ...entry, until: Date.now() + SCOPE_TTL_MS });
  return entry;
}

/** Drops every cached scope that writes to or reads this scope (an organisation being deleted): nothing on this instance writes there from a stale entry. */
export function forgetScope(scope: string): void {
  for (const [userId, entry] of scopes) if (entry.scope === scope || entry.reads.includes(scope)) scopes.delete(userId);
}

/** Where a reply this user's outreach got is written: the user's organisation, or the user alone. Cached a minute; a failed read throws and is not cached. */
export async function scopeOf(userId: string): Promise<string> {
  return (await scopeEntry(userId)).scope;
}

/**
 * Every scope a person bringing somebody back lifts for these users: the ones read for them, and for each of their organisations the own scope of every current
 * member (a stop written before that member joined is part of what the organisation sees through them). Throws when a member list cannot be read.
 */
export async function bringBackScopes(userIds: Array<string | undefined>): Promise<string[]> {
  const reads = await scopesOf(userIds);
  const members = await Promise.all(reads.filter((s) => s.startsWith('org:')).map((s) => orgDb.getOrgMembers(s.slice(4))));
  return [...new Set([...reads, ...members.flat().map((m: { userId?: string }) => (m?.userId ? `user:${m.userId}` : '')).filter(Boolean)])];
}

/**
 * Every scope these users' stops are read from: for a member of an organisation both the organisation's and their own (a stop written before they joined, or
 * while the organisation could not be read, is still theirs), for a user with none their own.
 */
export async function scopesOf(userIds: Array<string | undefined>): Promise<string[]> {
  const ids = [...new Set(userIds.filter((u): u is string => !!u))];
  return [...new Set((await Promise.all(ids.map(scopeEntry))).flatMap((e) => e.reads))];
}

// ─── Outreach sends ─────────────────────────────────────────────────────

let recordClient: Client | null = null;
let recordsInFlight = 0;
let recordFailures = 0;
const RECORDS_IN_FLIGHT = 32;
/** How many outreach records could not be written (or were dropped at the in-flight cap) since the process started. */
export const outreachRecordFailures = (): number => recordFailures;
/** Tests only. */
export function resetOutreachRecordFailures(): void { recordFailures = 0; }

/**
 * Records that this Gmail message (the id Gmail returned for the send) was outreach, so a reply to it can stop the person. Detached and bounded like the sent-message
 * ledger: the send never waits for it (at most one retry, about two seconds), at most 32 at once, and a failure is logged by name and counted, never thrown.
 * A send whose record is lost is not a send a reply can stop anybody by (see the dev note).
 */
export function recordOutreachSent(accountId: string, gmailId: string, userId: string, leads: string[]): void {
  const recipients = [...new Set(leads.map(stopAddress).filter((a): a is string => !!a))].slice(0, 50).map(recipientDigest);
  if (recipients.length === 0) return; // no lead address: a reply to it could stop nobody
  if (recordsInFlight >= RECORDS_IN_FLIGHT) {
    recordFailures++;
    console.warn('[outreachStopStore] outreach record dropped: too many in flight');
    return;
  }
  recordsInFlight++;
  void (async () => {
    const c = recordClient ??= new AWS.DynamoDB.DocumentClient({ region: process.env.AWS_REGION || 'us-west-2', maxRetries: 1, httpOptions: { connectTimeout: 1000, timeout: 2000 } });
    await c.put({
      TableName: SMARTLEAD_PUSH_RUNS_TABLE,
      Item: { pk: `outreach-sent#${part(accountId)}#${part(gmailId)}`, sk: SK, userId, recipients, sentAt: new Date().toISOString(), ttl: ttlIn(OUTREACH_SENT_DAYS) },
    }).promise();
  })().catch((error) => {
    recordFailures++;
    try { console.warn('[outreachStopStore] could not record an outreach send:', (error as Error)?.name || 'unknown'); } catch { /* best effort */ }
  }).finally(() => { recordsInFlight--; });
}

/**
 * Whether this sent Gmail message was outreach sent in the last 90 days to this address as a lead (a colleague on Cc who replies to all is not one). Throws when
 * it cannot be read.
 */
export async function isOutreachSent(accountId: string, gmailId: string, sender: string): Promise<boolean> {
  const address = stopAddress(sender);
  if (!address) return false;
  const { Item } = await db().get({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: { pk: `outreach-sent#${part(accountId)}#${part(gmailId)}`, sk: SK }, ConsistentRead: true }).promise();
  return !!Item && Date.now() - time(Item.sentAt) <= OUTREACH_SENT_DAYS * DAY_MS && Array.isArray(Item.recipients) && Item.recipients.includes(recipientDigest(address));
}

// ─── Stops ──────────────────────────────────────────────────────────────

const toStop = (item: any, address: string): StopRow | null => {
  if (!item) return null;
  return {
    scope: String(item.scope ?? ''), address, at: String(item.at ?? ''), kind: item.stopKind === 'replied' ? 'replied' : 'not_interested', // anything unreadable is the stronger stop
    replyId: String(item.replyId ?? ''), rev: Number(item.rev) || 0,
    ...(item.resumedAt ? { resumedAt: String(item.resumedAt), resumedBy: String(item.resumedBy ?? '') } : {}),
    ...(item.seenAt ? { seenAt: String(item.seenAt) } : {}),
  };
};

/** What a reply must come after to stop a person who was brought back: the reply they had seen (rows lifted before that was kept: the time they lifted it). */
const liftedThrough = (row: StopRow): number => time(row.seenAt ?? row.resumedAt);

/** The stop in force, or null. A time that cannot be read counts as in force. */
export function isActive(row: StopRow | null): row is StopRow {
  if (!row) return false;
  if (!row.resumedAt) return true;
  const at = time(row.at);
  const through = liftedThrough(row);
  return Number.isNaN(at) || Number.isNaN(through) || at > through;
}

export async function getStop(scope: string, address: string, consistent = false): Promise<StopRow | null> {
  const email = stopAddress(address);
  if (!email) return null;
  const { Item } = await db().get({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: stopKey(scope, email), ConsistentRead: consistent }).promise();
  return toStop(Item, email);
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

/** Of two stops in force for one address (two scopes), the one that decides: "not interested" first, then the later reply. Always one whole row, never a mix of two. */
const stronger = (a: StopRow, b: StopRow): StopRow => {
  if (a.kind !== b.kind) return a.kind === 'not_interested' ? a : b;
  return time(b.at) > time(a.at) ? b : a;
};

/**
 * Every stop in force for these addresses in these scopes, by address in its stop form (stopAddress; an address that has none is not looked up). Where several
 * scopes hold one, the one `stronger` picks. Throws when any read fails.
 */
export async function getActiveStops(scopes: string[], addresses: string[], consistent = false): Promise<Map<string, StopRow>> {
  const byPk = new Map<string, { address: string; key: { pk: string; sk: string } }>();
  for (const address of new Set(addresses.map(stopAddress).filter((a): a is string => !!a))) {
    for (const scope of scopes) { const key = stopKey(scope, address); byPk.set(key.pk, { address, key }); }
  }
  const keys = [...byPk.values()].map((k) => k.key);
  const found: StopRow[] = [];
  for (let i = 0; i < keys.length; i += BATCH) {
    let pending: AWS.DynamoDB.DocumentClient.KeyList = keys.slice(i, i + BATCH);
    for (let attempt = 0; pending.length > 0; attempt++) {
      if (attempt >= 4) throw new Error('outreach store: keys left unread');
      if (attempt > 0) await new Promise((r) => setTimeout(r, 50 * 2 ** attempt));
      const res = await batchRead(pending, consistent);
      for (const item of res.Responses?.[SMARTLEAD_PUSH_RUNS_TABLE] ?? []) {
        const asked = byPk.get(String(item?.pk ?? ''));
        const row = asked ? toStop(item, asked.address) : null;
        if (row) found.push(row);
      }
      pending = (res.UnprocessedKeys?.[SMARTLEAD_PUSH_RUNS_TABLE]?.Keys ?? []) as AWS.DynamoDB.DocumentClient.KeyList;
    }
  }
  const out = new Map<string, StopRow>();
  for (const row of found.filter(isActive)) {
    const was = out.get(row.address);
    out.set(row.address, was ? stronger(was, row) : row);
  }
  return out;
}

/**
 * Records a reply. A reply already counted, or one no later than what a person saw when they brought them back, changes nothing (`lifted` for the latter):
 * reading it again does not undo the person's decision. Otherwise the stop takes the latest time, and "not interested" is never softened by a later reply while
 * it is in force.
 */
export async function markStop(scope: string, address: string, reply: { at: string; kind: OutreachStopKind; replyId: string }): Promise<{ changed: boolean; lifted?: true }> {
  const email = stopAddress(address);
  if (!email) throw new Error('outreach store: unusable key');
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await getStop(scope, email, true);
    let next: { at: string; kind: OutreachStopKind; replyId: string };
    // A reply no later than what the person saw when they brought them back was part of their decision, whether or not a later one stopped them again since.
    const seenByPerson = !!row?.resumedAt && !(time(reply.at) > liftedThrough(row));
    if (!row) next = reply;
    else if (row.replyId === reply.replyId) return { changed: false, ...(isActive(row) ? {} : { lifted: true as const }) };
    else if (seenByPerson) return { changed: false, lifted: true };
    else if (!isActive(row)) next = reply; // a new reply after the bring-back: only it counts
    else {
      const later = time(reply.at) > time(row.at);
      next = { at: later ? reply.at : row.at, kind: row.kind === 'not_interested' || reply.kind === 'not_interested' ? 'not_interested' : 'replied', replyId: later ? reply.replyId : row.replyId };
      if (next.at === row.at && next.kind === row.kind) return { changed: false };
    }
    try {
      // A new row is listed under its scope first, so it can be found when that scope's account is deleted (a listing without a row is harmless).
      if (!row) await db().put({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Item: { pk: scopeIndexPk(scope), sk: stopKey(scope, email).pk } }).promise();
      await db().put({
        TableName: SMARTLEAD_PUSH_RUNS_TABLE,
        Item: { ...stopKey(scope, email), scope, at: next.at, stopKind: next.kind, replyId: next.replyId, rev: (row?.rev ?? 0) + 1, updatedAt: new Date().toISOString(),
          ...(row?.resumedAt ? { resumedAt: row.resumedAt, resumedBy: row.resumedBy } : {}),
          ...(row?.seenAt ? { seenAt: row.seenAt } : {}) },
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

/**
 * A person brings them back, having seen the stop as read (`seenAt` = its reply time: any reply after that stops them again, even one read later). Only while the
 * stop is as read: a reply recorded in between wins (false).
 */
export async function resumeStop(row: StopRow, by: string): Promise<boolean> {
  try {
    await db().update({
      TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: stopKey(row.scope, row.address),
      UpdateExpression: 'SET resumedAt = :now, resumedBy = :by, seenAt = :seen, rev = :next, updatedAt = :now',
      ConditionExpression: 'rev = :rev',
      ExpressionAttributeValues: { ':now': new Date().toISOString(), ':by': by, ':seen': row.at, ':rev': row.rev, ':next': row.rev + 1 },
    }).promise();
    return true;
  } catch (e) {
    if (isConditional(e)) return false;
    throw e;
  }
}

/**
 * Deletes every stop row of a scope (`user:<id>` when that account is deleted) and its listing. Returns how many rows went. Throws when a read or a delete fails:
 * run it again (deleting twice is harmless).
 */
export async function deleteScopeStops(scope: string): Promise<number> {
  forgetScope(scope); // first, whatever the reads below do: a member's cached entry must not write to the scope going away
  const pk = scopeIndexPk(scope);
  let deleted = 0;
  let start: AWS.DynamoDB.DocumentClient.Key | undefined;
  do {
    const page = await db().query({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk }, ...(start ? { ExclusiveStartKey: start } : {}) }).promise();
    for (const item of page.Items ?? []) {
      const stopPk = String(item.sk ?? '');
      if (stopPk.startsWith('outreach-stop#')) { await db().delete({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: { pk: stopPk, sk: SK } }).promise(); deleted++; }
      await db().delete({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: { pk, sk: item.sk } }).promise();
    }
    start = page.LastEvaluatedKey;
  } while (start);
  return deleted;
}
