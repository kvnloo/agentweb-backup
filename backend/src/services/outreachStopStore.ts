/**
 * ENG-3401: where "this person replied to our outreach" is kept. Two kinds of small item in the existing table AW-SmartleadPushRuns (it already has a TTL
 * attribute, point-in-time recovery, and nothing scans it; AW-SequenceEnrollments has no TTL and the drip worker scans it, so rows there would grow every pass):
 *
 *   outreach-sent#<accountId>#<gmailId>   a Gmail send that was outreach, with digests of the lead addresses it went to (only a reply by one of them
 *                                          counts); expires after 90 days, older ones are ignored when read
 *   outreach-stop#<digest(scope, address)> the stop itself, one per scope (an organisation, or a user) and address: the source of truth. No address is
 *                                          stored. No expiry: a stop lasts until a person lifts it, or its account or organisation is deleted
 *   outreach-scope#<digest(scope)> / <stop pk>  one per stop row, so the rows of a scope can be found and deleted with it (deleteScopeStops)
 *   outreach-stop-audit#<stop pk> / <iso>#<suffix>  ENG-3401 (B1-S): the history of one stop row: each reply that stopped (or stopped again) the person, and each
 *                                          bring-back. Listed under the scope too (outreach-scope#<digest(scope)> / outreach-stop-audit#<stop pk>), and deleted with it.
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

/** ENG-3401 (B1-S): from the weakest to the strongest. `asked_to_stop`: the reply asked us to stop writing (a request to stop, not only "not interested"). */
export type OutreachStopKind = 'replied' | 'not_interested' | 'asked_to_stop';
const KIND_RANK: Record<OutreachStopKind, number> = { replied: 0, not_interested: 1, asked_to_stop: 2 };
/** The stronger of two kinds (asked_to_stop > not_interested > replied). */
export const strongerKind = (a: OutreachStopKind, b: OutreachStopKind): OutreachStopKind => (KIND_RANK[b] > KIND_RANK[a] ? b : a);
/** A stored kind as read: anything that is not one of the three (a value a later version wrote, or garbage) is the strongest, `asked_to_stop`. */
const kindOf = (v: unknown): OutreachStopKind => (v === 'replied' || v === 'not_interested' || v === 'asked_to_stop' ? v : 'asked_to_stop');

/**
 * ENG-3401 (B1-S): where the reply that the row's `replyId` names came from. Every field is optional (rows written before B1-S have none):
 * `channel` the medium it came in by (`gmail`, `outlook`), `viaAccount` the mailbox account it came into, `repliedToUserId` the user whose outreach it answered,
 * `answeredEnrollmentId` the sequence enrollment whose email it answered (absent when found by the inbox pass), `classifierVersion` the reply classifier that let it count.
 */
export interface StopReplyMeta { channel?: string; viaAccount?: string; repliedToUserId?: string; answeredEnrollmentId?: string; classifierVersion?: string }
const META_FIELDS = ['channel', 'viaAccount', 'repliedToUserId', 'answeredEnrollmentId', 'classifierVersion'] as const;
/** The meta fields that are set (DynamoDB stores no undefined), each a string of at most 500 characters. */
const metaOf = (from: any): StopReplyMeta => {
  const out: StopReplyMeta = {};
  for (const f of META_FIELDS) if (typeof from?.[f] === 'string' && from[f]) out[f] = String(from[f]).slice(0, 500);
  return out;
};

/**
 * A stop as read. `address` is the one it was looked up by (it is not stored). Active while nobody brought them back, or a reply came after what the person saw
 * when they did (`seenAt`; on rows lifted before it was kept, `resumedAt`).
 */
export interface StopRow extends StopReplyMeta { scope: string; address: string; at: string; kind: OutreachStopKind; replyId: string; rev: number; resumedAt?: string; resumedBy?: string; seenAt?: string }

/** ENG-3401 (B1-S): one entry of a stop's history (outreach-stop-audit#). */
export interface StopAuditEntry {
  event: 'stopped' | 'restopped' | 'brought_back';
  /** When it was written. */
  at: string;
  /** The stop row's revision after it. */
  rev: number;
  by?: string;
  via?: string;
  replyId?: string;
  replyAt?: string;
  classifierVersion?: string;
}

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
/** Where the history of one stop row is kept (its partition is named after the stop row's key). */
const auditPk = (stopPk: string) => `outreach-stop-audit#${stopPk}`;
/** A short, unkeyed digest of a provider's reply id: the audit key of a reply, so the same reply read twice is written once. */
const replyTag = (replyId: string) => crypto.createHash('sha256').update(`aw-outreach-reply:v1\0${replyId}`).digest('hex').slice(0, 24);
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
 * CAN (r2): the scopes last resolved for this user on this instance, even when that entry has expired (the map keeps expired entries until it is cleared or the scope
 * is forgotten), or null when none was ever resolved here. Never reads; it is what a failed read of the user's scopes falls back to.
 */
export function lastKnownScopesOf(userId: string): string[] | null {
  const entry = scopes.get(userId);
  return entry ? [...entry.reads] : null;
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
    scope: String(item.scope ?? ''), address, at: String(item.at ?? ''), kind: kindOf(item.stopKind), // anything unreadable is the strongest stop
    replyId: String(item.replyId ?? ''), rev: Number(item.rev) || 0, ...metaOf(item),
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

/**
 * Of two stops in force for one address (two scopes), the one that decides: the stronger kind first (asked_to_stop > not_interested > replied), then the later
 * reply. Always one whole row, never a mix of two.
 */
const stronger = (a: StopRow, b: StopRow): StopRow => {
  if (a.kind !== b.kind) return strongerKind(a.kind, b.kind) === a.kind ? a : b;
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
 * ENG-3401 (B1-S): writes one history entry of a stop. A reply's entry is keyed by its time and its id, so the same reply read again (by another enrollment, or
 * the inbox pass) is written once; a bring-back's by the time and a random suffix. Throws when it cannot be written.
 */
async function writeAudit(stopPk: string, sk: string, entry: StopAuditEntry): Promise<void> {
  const item: Record<string, unknown> = { pk: auditPk(stopPk), sk };
  for (const [k, v] of Object.entries(entry)) if (v !== undefined && v !== '') item[k] = v;
  try {
    await db().put({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Item: item, ConditionExpression: 'attribute_not_exists(pk)' }).promise();
  } catch (e) {
    if (!isConditional(e)) throw e; // already written: the same reply, read again
  }
}

/** A reply as markStop records it: its time, kind and provider id, and where it came from (all of that optional). */
export type StopReply = { at: string; kind: OutreachStopKind; replyId: string } & StopReplyMeta;

/**
 * Records a reply. A reply already counted, or one no later than what a person saw when they brought them back, changes nothing (`lifted` for the latter):
 * reading it again does not undo the person's decision. Otherwise the stop takes the latest time and the stronger kind (asked_to_stop > not_interested >
 * replied: a stronger kind is never softened by a later reply while it is in force). The row keeps where its latest reply came from (StopReplyMeta).
 * B1-S: every reply that counts is also written to the stop's history (event `stopped`, or `restopped` after a bring-back), before the row: a history that cannot
 * be written fails the record like the row would (call again; the same reply is not written twice).
 */
export async function markStop(scope: string, address: string, reply: StopReply): Promise<{ changed: boolean; lifted?: true }> {
  const email = stopAddress(address);
  if (!email) throw new Error('outreach store: unusable key');
  const key = stopKey(scope, email);
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await getStop(scope, email, true);
    let next: { at: string; kind: OutreachStopKind; replyId: string; meta: StopReplyMeta };
    // A reply no later than what the person saw when they brought them back was part of their decision, whether or not a later one stopped them again since.
    const seenByPerson = !!row?.resumedAt && !(time(reply.at) > liftedThrough(row));
    if (row && row.replyId === reply.replyId) return { changed: false, ...(isActive(row) ? {} : { lifted: true as const }) };
    if (seenByPerson) return { changed: false, lifted: true };
    const restopped = !!row && !isActive(row);
    if (!row || restopped) next = { at: reply.at, kind: reply.kind, replyId: reply.replyId, meta: metaOf(reply) }; // a new reply after the bring-back: only it counts
    else {
      const later = time(reply.at) > time(row.at);
      next = { at: later ? reply.at : row.at, kind: strongerKind(row.kind, reply.kind), replyId: later ? reply.replyId : row.replyId, meta: later ? metaOf(reply) : metaOf(row) };
    }
    const unchanged = !!row && !restopped && next.at === row.at && next.kind === row.kind;
    // A new row and its history are listed under the scope first (a listing without a row or an entry is harmless), so no history entry is ever written that deleteScopeStops cannot find.
    if (!row) {
      await db().put({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Item: { pk: scopeIndexPk(scope), sk: key.pk } }).promise();
      await db().put({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Item: { pk: scopeIndexPk(scope), sk: auditPk(key.pk) } }).promise();
    }
    // Then the history, before the row: a row is never changed by a reply its history does not show.
    await writeAudit(key.pk, `${reply.at}#r${replyTag(reply.replyId)}`, {
      event: restopped ? 'restopped' : 'stopped', at: new Date().toISOString(), rev: unchanged ? row!.rev : (row?.rev ?? 0) + 1,
      replyId: reply.replyId, replyAt: reply.at, ...(metaOf(reply).classifierVersion ? { classifierVersion: metaOf(reply).classifierVersion } : {}),
    });
    if (unchanged) return { changed: false };
    try {
      await db().put({
        TableName: SMARTLEAD_PUSH_RUNS_TABLE,
        Item: { ...key, scope, at: next.at, stopKind: next.kind, replyId: next.replyId, ...next.meta, rev: (row?.rev ?? 0) + 1, updatedAt: new Date().toISOString(),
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
 * stop is as read: a reply recorded in between wins (false). B1-S: written to the stop's history first (`brought_back`, by whom, `via`: `session` for a person in
 * the app); a history that cannot be written refuses the bring-back (throws), and the entry is taken back when the row changed in between.
 */
export async function resumeStop(row: StopRow, by: string, via = 'session'): Promise<boolean> {
  const key = stopKey(row.scope, row.address);
  const at = new Date().toISOString();
  const sk = `${at}#b${crypto.randomBytes(6).toString('hex')}`;
  await writeAudit(key.pk, sk, { event: 'brought_back', at, rev: row.rev + 1, by, via });
  try {
    await db().update({
      TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: key,
      UpdateExpression: 'SET resumedAt = :now, resumedBy = :by, seenAt = :seen, rev = :next, updatedAt = :now',
      ConditionExpression: 'rev = :rev',
      ExpressionAttributeValues: { ':now': at, ':by': by, ':seen': row.at, ':rev': row.rev, ':next': row.rev + 1 },
    }).promise();
    return true;
  } catch (e) {
    if (isConditional(e)) {
      await db().delete({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: { pk: auditPk(key.pk), sk } }).promise()
        .catch((err) => console.warn('[outreachStopStore] could not take back a bring-back entry that did not happen:', (err as Error)?.name)); // best effort; its rev names no row state
      return false;
    }
    throw e;
  }
}

/** The most pages of a stop row's history one read follows (see getStopAudit). */
const MAX_AUDIT_PAGES = 20;

/**
 * ENG-3401 (B1-S): the history of one stop row, oldest first, the newest `limit` entries by the time each was written (a reply read late is listed when it was read, not when it arrived;
 * entries written at the same moment by their key). The entries are keyed by reply time, so the pages are read, then cut: selecting and ordering use the same time. At most
 * `MAX_AUDIT_PAGES` pages are read, newest reply first (a history that long is not a real one: one small entry per reply). Throws when it cannot be read.
 */
export async function getStopAudit(scope: string, address: string, limit = 50): Promise<StopAuditEntry[]> {
  const email = stopAddress(address);
  if (!email) return [];
  const pk = auditPk(stopKey(scope, email).pk);
  const found: Array<{ out: StopAuditEntry; sk: string }> = [];
  let start: AWS.DynamoDB.DocumentClient.Key | undefined;
  let pages = 0;
  do {
    const page = await db().query({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk }, ScanIndexForward: false, ...(start ? { ExclusiveStartKey: start } : {}) }).promise();
    for (const i of page.Items ?? []) {
      const out: StopAuditEntry = { event: i.event === 'restopped' || i.event === 'brought_back' ? i.event : 'stopped', at: String(i.at ?? ''), rev: Number(i.rev) || 0 };
      for (const f of ['by', 'via', 'replyId', 'replyAt', 'classifierVersion'] as const) if (typeof i[f] === 'string' && i[f]) out[f] = i[f];
      found.push({ out, sk: String(i.sk ?? '') });
    }
    start = page.LastEvaluatedKey;
  } while (start && ++pages < MAX_AUDIT_PAGES);
  found.sort((a, b) => ((time(a.out.at) || 0) - (time(b.out.at) || 0)) || (a.sk < b.sk ? -1 : a.sk > b.sk ? 1 : 0));
  return (limit > 0 ? found.slice(-limit) : []).map((e) => e.out);
}

/**
 * Deletes every stop row of a scope (`user:<id>` when that account is deleted), its history (B1-S) and its listing. Returns how many rows went. Throws when a read or a delete fails:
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
      const listed = String(item.sk ?? '');
      if (listed.startsWith('outreach-stop#')) {
        await db().delete({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: { pk: listed, sk: SK } }).promise();
        deleted++;
        await deleteAuditOf(auditPk(listed)); // B1-S: its history too (also for a row written before its history was listed)
      } else if (listed.startsWith('outreach-stop-audit#')) await deleteAuditOf(listed);
      await db().delete({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: { pk, sk: item.sk } }).promise();
    }
    start = page.LastEvaluatedKey;
  } while (start);
  return deleted;
}

/** Deletes every history entry of one stop row (deleteScopeStops). Throws when a read or a delete fails. */
async function deleteAuditOf(pk: string): Promise<void> {
  let start: AWS.DynamoDB.DocumentClient.Key | undefined;
  do {
    const page = await db().query({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk }, ...(start ? { ExclusiveStartKey: start } : {}) }).promise();
    for (const item of page.Items ?? []) await db().delete({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: { pk, sk: item.sk } }).promise();
    start = page.LastEvaluatedKey;
  } while (start);
}
