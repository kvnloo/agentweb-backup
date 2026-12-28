/**
 * What is stored about CRM group emails, so that nobody gets the same one twice (ENG-265, ENG-2929, ENG-3551).
 *
 * Everything is in the existing AW-Configs table. All items of a list sit in one partition named after the LIST, not after a user: a teammate who
 * sends to the same list, or a list that changes owner, finds the same records.
 *
 *   pending:current            the email being sent now, or the last one that stopped early. Also the claim: one send per list at a time.
 *   pending:progress           the small item of the running send, written before every email (about 1 write unit; the email body is not).
 *   pending:waiting:<created>  an unfinished email that another email was sent in front of. It can still be resumed.
 *   sent:<finished>:<hash>:…   who was emailed by one run of one exact email. Asked for 24 hours, and as long as that email is unfinished.
 *
 * Records written before ENG-3551 are `groupEmailPendingBatch:<listId>` in the sending USER's partition. They are still read (for the caller and the
 * list owner), resumed and dismissed; a resume moves them here.
 */

import AWS from 'aws-sdk';
import { createHash, randomUUID } from 'crypto';

const TABLE_PREFIX = process.env.NODE_ENV === 'production' ? '' : 'Dev-';
const CONFIGS_TABLE = `${TABLE_PREFIX}AW-Configs`;

/** Start of the partition key of every group email item. Exported so table-wide scans can leave them out (they are not saved logins). */
export const GROUP_EMAIL_PARTITION_PREFIX = '__system__:groupEmail:';

/**
 * A run that has not written progress for this long is presumed dead (instance restart, deploy, a send that hangs) and may be taken over. Progress is
 * written before every email and one mailbox send is cut off after 60 s, so there is no separate heartbeat timer: it would keep a hung run "alive".
 * Taking over a run that is only slow is safe: its next progress write is refused and it stops.
 */
export const BACKGROUND_RUN_STALE_MS = 2 * 60 * 1000;
/** For this long the same email to the same people is asked about first. */
const REPEAT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Sent records are deleted after this. Longer than the 24 h because a capped mailbox can need weeks for one email. */
const SENT_RECORD_RETENTION_MS = 60 * 24 * 60 * 60 * 1000;
/** DynamoDB refuses an item over 400 KB (409,600 bytes). A lead takes 48 of them: about 8,300 leads with a small email, 6,200 with a 100 KB one. */
const MAX_ITEM_BYTES = 400_000;

/** Waiting between tries of a write that must not be lost, e.g. when AW-Configs is throttled (ENG-3633). Mutable for tests. */
export const GROUP_EMAIL_STORE_RETRY = { attempts: 8, baseDelayMs: 200, maxDelayMs: 8000 };

export interface GroupEmailPendingBatch {
  listId: string;
  senderId: string;
  senderEmail: string;
  senderName: string;
  subject: string;
  htmlContent: string;
  textContent?: string;
  unsubscribeFooterHtml?: string;
  /** Leads still owed this email. */
  skippedLeadIds: string[];
  /** Cumulative across every send/resume in this campaign's lifecycle, not just the latest call. */
  sentSoFar: number;
  /** The recipient count as of the FIRST call that created this record, carried forward on every resume so "X of Y contacted" stays accurate. */
  totalOriginal: number;
  /** Also the name of this email for a resume (`resumeOf`): carried across resumes. */
  createdAt: string;
  updatedAt: string;
  /** Set while a send owns this record (ENG-2929). */
  backgroundRunId?: string;
  /** ISO time of that send's latest progress write. */
  backgroundHeartbeatAt?: string;
  /** ENG-3401: why the send stopped early, when it did: 'outreach_paused', 'outreach_pause_unverified', 'daily_cap',
   * 'daily_cap_unverified' (the mailbox's daily limit could not be read), 'progress_not_saved', or the stopping error's own code. Records whose
   * leads are owed only because their sends failed have none. */
  stopReason?: string;
}

/** As stored. While a run owns it, `skippedLeadIds` is that run's whole ordered list (written once) and the progress item says how far it got. */
interface StoredBatch extends Omit<GroupEmailPendingBatch, 'listId'> {
  /** The address keys of the running send's leads, in the order of `skippedLeadIds`. */
  addressKeys?: string;
  /** Unfinished leads the running request did not name; still owed after it. */
  heldLeadIds?: string[];
  /** Set only when every lead ever emailed this email is in a sent record with this hash. */
  contentHash?: string;
  /** The running send keeps its position in the progress item. */
  progressItem?: boolean;
}

interface Progress {
  runId: string;
  /** Leads before this index of `skippedLeadIds` were attempted. */
  nextIndex: number;
  sentCount: number;
  /** Bitmap (base64) of the indexes whose send failed: stays tiny when every send fails. */
  failedBits: string;
  heartbeatAt: string;
}

interface SentRecord {
  contentHash: string;
  runId: string;
  batchCreatedAt: string;
  finishedAt: string;
  leadIds: string[];
  /** Their address keys, in the same order. */
  addressKeys: string;
}

/** One unfinished group email, as it stands now. */
export interface PendingGroupEmail {
  kind: 'current' | 'waiting' | 'legacy';
  /** What the API shows: `skippedLeadIds` and `sentSoFar` include the running send's progress. */
  batch: GroupEmailPendingBatch;
  /** A send is working on it right now. */
  live: boolean;
  /** Hash of its subject and body; null when it has none. */
  contentHash: string | null;
  /** Everyone who already got it is known from sent records (false for records from before ENG-3551 and after an edited resume). */
  attemptsRecorded: boolean;
  /** Who a run that died emailed; not saved as a sent record yet. */
  unrecorded: SentRecord | null;
  key: { userId: string; configId: string };
  progress: Progress | null;
}

/** Another request changed the record first. Reload and decide again. */
export class PendingBatchConflictError extends Error {
  constructor(public listId: string) {
    super(`The pending group-email batch for list ${listId} was updated concurrently.`);
    this.name = 'PendingBatchConflictError';
  }
}

/** The recipients and the email do not fit in one record, so progress could not be kept. Nothing was sent. */
export class GroupEmailTooLargeError extends Error {
  constructor(public recipients: number) {
    super(`A group email to ${recipients} recipients does not fit in one record.`);
    this.name = 'GroupEmailTooLargeError';
  }
}

let cachedClient: AWS.DynamoDB.DocumentClient | null = null;
function client(): AWS.DynamoDB.DocumentClient {
  if (!cachedClient) cachedClient = new AWS.DynamoDB.DocumentClient({ maxRetries: 3 }); // withRetry does the long waiting
  return cachedClient;
}

/** Test seam: e.g. tests/helpers/inMemoryDynamo. */
export function __setGroupEmailStoreClientForTests(c: AWS.DynamoDB.DocumentClient | null): void {
  cachedClient = c;
}

const partitionOf = (listId: string) => `${GROUP_EMAIL_PARTITION_PREFIX}${listId}`;
const PENDING = 'pending:';
const CURRENT_ID = `${PENDING}current`;
const PROGRESS_ID = `${PENDING}progress`;
const waitingId = (createdAt: string) => `${PENDING}waiting:${createdAt}`;
const SENT = 'sent:';
const legacyId = (listId: string) => `groupEmailPendingBatch:${listId}`;

/** "The same email": same subject and same HTML body. */
export function groupEmailContentHash(subject: unknown, htmlContent: unknown): string {
  return createHash('sha256').update(JSON.stringify([String(subject ?? '').trim(), String(htmlContent ?? '')])).digest('hex');
}

const ADDRESS_KEY_LENGTH = 11;
/**
 * Stands for one person's address in the stored records, which hold no plain addresses: 66 bits of a hash that differs per list. The address is compared
 * trimmed and in lower case, as every do-not-contact check does.
 */
export function groupEmailAddressKey(listId: string, email: unknown): string {
  return createHash('sha256').update(`${listId}\n${String(email ?? '').trim().toLowerCase()}`).digest('base64url').slice(0, ADDRESS_KEY_LENGTH);
}
const addressKeyAt = (keys: string, i: number) => keys.slice(i * ADDRESS_KEY_LENGTH, (i + 1) * ADDRESS_KEY_LENGTH);

function isConditionFailure(err: any): boolean {
  if (err?.code === 'ConditionalCheckFailedException') return true;
  if (err?.code !== 'TransactionCanceledException') return false;
  // aws-sdk v2 gives the reasons in the message only: "... specific reasons [ConditionalCheckFailed, None]".
  return (err.CancellationReasons ?? []).some((r: any) => r?.Code === 'ConditionalCheckFailed') || /ConditionalCheckFailed/.test(String(err.message));
}

/** Tries again with growing waits. A failed condition is an answer, and an invalid request stays invalid: those are thrown at once. */
async function withRetry<T>(op: () => Promise<T>, attempts = GROUP_EMAIL_STORE_RETRY.attempts): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await op();
    } catch (err: any) {
      if (n >= attempts || isConditionFailure(err) || err?.code === 'ValidationException') throw err;
      const wait = Math.min(GROUP_EMAIL_STORE_RETRY.baseDelayMs * 2 ** (n - 1), GROUP_EMAIL_STORE_RETRY.maxDelayMs);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

/** All or nothing. The token makes a retry after a lost answer count once. */
function transact(TransactItems: AWS.DynamoDB.DocumentClient.TransactWriteItemList, attempts?: number) {
  const ClientRequestToken = randomUUID();
  return withRetry(() => client().transactWrite({ TransactItems, ClientRequestToken }).promise(), attempts);
}

async function queryAll(params: Omit<AWS.DynamoDB.DocumentClient.QueryInput, 'TableName'>): Promise<any[]> {
  const items: any[] = [];
  let ExclusiveStartKey: any;
  do {
    const page = await client().query({ TableName: CONFIGS_TABLE, ConsistentRead: true, ...params, ExclusiveStartKey }).promise();
    items.push(...(page.Items ?? []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

function encodeFailed(failed: ReadonlySet<number>): string {
  if (failed.size === 0) return '';
  const bits = Buffer.alloc((Math.max(...failed) >> 3) + 1);
  for (const i of failed) bits[i >> 3] |= 1 << (i & 7);
  return bits.toString('base64');
}

function readPending(kind: PendingGroupEmail['kind'], listId: string, item: any, progressItem: any): PendingGroupEmail {
  const { userId, configId, heldLeadIds, addressKeys = '', contentHash: recordedHash, progressItem: _p, ...stored } = item as StoredBatch & { userId: string; configId: string };
  const order = stored.skippedLeadIds ?? [];
  const progress: Progress | null = stored.backgroundRunId && progressItem?.runId === stored.backgroundRunId ? progressItem : null;
  const contentHash = stored.subject || stored.htmlContent ? groupEmailContentHash(stored.subject, stored.htmlContent) : null;

  const failed: string[] = [];
  const attempted: string[] = [];
  let attemptedKeys = '';
  if (progress) {
    const bits = Buffer.from(progress.failedBits ?? '', 'base64');
    order.slice(0, progress.nextIndex).forEach((id, i) => {
      if ((bits[i >> 3] ?? 0) & (1 << (i & 7))) return failed.push(id);
      attemptedKeys += addressKeyAt(addressKeys, i);
      return attempted.push(id);
    });
  }
  const heartbeat = progress?.heartbeatAt ?? stored.backgroundHeartbeatAt;
  const live = !!stored.backgroundRunId && !!heartbeat && Date.now() - new Date(heartbeat).getTime() < BACKGROUND_RUN_STALE_MS;
  return {
    kind,
    batch: {
      listId,
      ...stored,
      // No progress item (a stopped send, or a record from before ENG-3551): skippedLeadIds is what is left.
      skippedLeadIds: [...failed, ...order.slice(progress?.nextIndex ?? 0), ...(heldLeadIds ?? [])],
      ...(progress ? { sentSoFar: (stored.sentSoFar ?? 0) + progress.sentCount, backgroundHeartbeatAt: progress.heartbeatAt } : {}),
    },
    live,
    contentHash,
    attemptsRecorded: !!recordedHash && recordedHash === contentHash && Date.now() - new Date(stored.createdAt).getTime() < SENT_RECORD_RETENTION_MS,
    unrecorded: progress && contentHash && attempted.length > 0
      ? { contentHash, runId: progress.runId, batchCreatedAt: stored.createdAt, finishedAt: progress.heartbeatAt, leadIds: attempted, addressKeys: attemptedKeys }
      : null,
    key: { userId, configId },
    progress,
  };
}

/**
 * Every unfinished group email of the list: the current one first, then the waiting ones (newest first), then records from before ENG-3551 of
 * `userIds`. Throws when they cannot be read: the caller must not send. `consistent: false` is for showing it only (the page asks every 10 s, and a
 * consistent read of a large record costs double).
 */
export async function loadPendingGroupEmails(listId: string, userIds: Array<string | undefined>, o: { consistent?: boolean } = {}): Promise<PendingGroupEmail[]> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const ConsistentRead = o.consistent !== false || attempt > 0;
    // Old records first: one that is being moved is then seen twice (and refused), never missed.
    const legacy = await Promise.all([...new Set(userIds)].filter((u): u is string => !!u).map((userId) =>
      client().get({ TableName: CONFIGS_TABLE, Key: { userId, configId: legacyId(listId) }, ConsistentRead }).promise()));
    const items = await queryAll({
      KeyConditionExpression: 'userId = :partition AND begins_with(configId, :pending)',
      ExpressionAttributeValues: { ':partition': partitionOf(listId), ':pending': PENDING },
      ConsistentRead,
    });
    const current = items.find((i) => i.configId === CURRENT_ID);
    const progress = items.find((i) => i.configId === PROGRESS_ID);
    if (current?.progressItem && progress?.runId !== current.backgroundRunId) continue; // read across a write: read again
    const waiting = items.filter((i) => i !== current && i !== progress).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    return [
      ...(current ? [readPending('current', listId, current, progress)] : []),
      ...waiting.map((i) => readPending('waiting', listId, i, null)),
      ...legacy.flatMap((r) => (r.Item ? [readPending('legacy', listId, r.Item, null)] : [])),
    ];
  }
  throw new Error(`The pending group email of list ${listId} kept changing while it was read.`);
}

/** The one the CRM page shows: the send that is running, else the newest with people still owed. */
export function shownPendingGroupEmail(pending: PendingGroupEmail[]): PendingGroupEmail | null {
  return pending.find((p) => p.live) ?? pending.find((p) => p.batch.skippedLeadIds.length > 0) ?? null;
}

/** An unfinished record of this same email. One without any content cannot be told apart, so it counts as the same. */
const isSameEmail = (p: PendingGroupEmail, contentHash: string) => p.contentHash === contentHash || p.contentHash === null;

/** Who already got an email: the leads, and their address keys, so the same person under another lead is recognised. */
export interface AlreadySent {
  leadIds: Set<string>;
  addressKeys: Set<string>;
  /** Address key -> the leads it was emailed as, by the unfinished email this request continues (whatever its text was then). */
  inBatch: Map<string, Set<string>>;
}

export const alreadyGotIt = (sent: AlreadySent, leadId: string, addressKey: string | undefined): boolean =>
  sent.leadIds.has(leadId) || (addressKey !== undefined && sent.addressKeys.has(addressKey));

/**
 * Everyone on the list who got this exact email in the last 24 hours, or at any time while it is still unfinished. Throws when it cannot be read.
 * `resumeOf`: the unfinished email being resumed, whose own recipients are read too.
 */
export async function readAlreadySent(listId: string, contentHash: string, pending: PendingGroupEmail[], resumeOf: string | null = null): Promise<AlreadySent> {
  const continued = pending.filter((p) => p.batch.createdAt === resumeOf || p.contentHash === contentHash);
  const batches = new Set(continued.map((p) => p.batch.createdAt));
  const unfinished = new Set(continued.filter((p) => p.contentHash === contentHash && p.attemptsRecorded).map((p) => p.batch.createdAt));
  const since = new Date(Date.now() - REPEAT_WINDOW_MS).toISOString();
  const from = [...batches].reduce((a, b) => (b < a ? b : a), since);
  const records = await queryAll({
    KeyConditionExpression: 'userId = :partition AND configId BETWEEN :from AND :to',
    ExpressionAttributeValues: { ':partition': partitionOf(listId), ':from': `${SENT}${from}`, ':to': `${SENT}~` },
  }) as SentRecord[];
  const sent: AlreadySent = { leadIds: new Set(), addressKeys: new Set(), inBatch: new Map() };
  const add = (r: SentRecord, asked: boolean) => r.leadIds.forEach((id, i) => {
    const key = addressKeyAt(r.addressKeys, i);
    if (asked) {
      sent.leadIds.add(id);
      sent.addressKeys.add(key);
    }
    if (batches.has(r.batchCreatedAt)) sent.inBatch.set(key, (sent.inBatch.get(key) ?? new Set()).add(id));
  });
  for (const r of records) add(r, r.contentHash === contentHash && (r.finishedAt >= since || unfinished.has(r.batchCreatedAt)));
  for (const p of continued) if (p.unrecorded) add(p.unrecorded, p.contentHash === contentHash);
  return sent;
}

export type GroupEmailPlan =
  | { kind: 'already_sent' }
  | { kind: 'repeat'; alreadySentCount: number; notYetSentCount: number }
  | {
      kind: 'send';
      /** One lead per address. */
      leadIds: string[];
      /** Leads left out because the person gets it, or got it, under another lead. */
      duplicates: number;
      /** Still owed this email, but not named by this request. */
      heldLeadIds: string[];
      /** Unfinished records of this same email, continued as one. */
      continues: PendingGroupEmail[];
      createdAt: string;
      sentSoFar: number;
      totalOriginal: number;
      attemptsRecorded: boolean;
    };

/**
 * Decides who a request emails. Pure. A person is an address: of several leads with one address, the first that may be emailed stands for all.
 * `eligibleIds`: who may be emailed at all, in list order; `namedIds`: the request's leadIds, null for the whole list; `addressKeys`: of every lead of
 * the list. `sentBeforeRecords`: for an email saved before ENG-3551, which kept no list of who got it, the leads that must have been emailed.
 */
export function planGroupEmail(o: {
  eligibleIds: string[];
  namedIds: ReadonlySet<string> | null;
  addressKeys: ReadonlyMap<string, string>;
  contentHash: string;
  /** createdAt of the unfinished email this request resumes. */
  resumeOf: string | null;
  repeat: 'skip' | 'send' | null;
  pending: PendingGroupEmail[];
  alreadySent: AlreadySent;
  sentBeforeRecords?: (p: PendingGroupEmail) => string[];
}): GroupEmailPlan {
  const { eligibleIds, contentHash, pending } = o;
  const isNamed = (id: string) => !o.namedIds || o.namedIds.has(id);
  const resumed = o.resumeOf === null ? null : pending.find((p) => p.batch.createdAt === o.resumeOf);
  if (resumed === undefined) return { kind: 'already_sent' };

  const keyOf = (id: string) => o.addressKeys.get(id) ?? id;
  const onePerAddress = (ids: string[]) => {
    const seen = new Set<string>();
    return ids.filter((id) => !seen.has(keyOf(id)) && !!seen.add(keyOf(id)));
  };
  const gotIt = (id: string) => alreadyGotIt(o.alreadySent, id, keyOf(id));

  const continues = pending.filter((p) => p === resumed || isSameEmail(p, contentHash));
  const owed = new Set(continues.flatMap((p) => p.batch.skippedLeadIds));
  const before = new Map<string, string>();
  for (const p of continues) if (p.kind === 'legacy') for (const id of o.sentBeforeRecords?.(p) ?? []) before.set(keyOf(id), id);
  /** This unfinished email already went to the person, as another lead. */
  const gotItAsAnother = (id: string) => {
    const as = o.alreadySent.inBatch.get(keyOf(id));
    return (!!as && !as.has(id)) || (before.has(keyOf(id)) && before.get(keyOf(id)) !== id);
  };

  let pool: string[];
  let covers = isNamed; // the owed leads this request answers for: emailed now, or no longer allowed to be
  if (resumed) {
    const mine = new Set(resumed.batch.skippedLeadIds);
    covers = (id) => mine.has(id) && isNamed(id);
    if (![...mine].some(isNamed)) return { kind: 'already_sent' };
    pool = eligibleIds.filter((id) => mine.has(id));
  } else if (o.repeat === 'send') {
    pool = eligibleIds;
  } else {
    // Without a full record of who got it (saved before ENG-3551), only the leads still owed are certainly not repeats.
    const known = continues.every((p) => p.attemptsRecorded);
    pool = eligibleIds.filter((id) => (known || owed.has(id)) && !gotIt(id));
    const alreadySentCount = onePerAddress(eligibleIds.filter(gotIt)).length;
    const notYetSentCount = onePerAddress(pool.filter((id) => !gotItAsAnother(id))).length;
    if (o.repeat !== 'skip' && alreadySentCount > 0) return { kind: 'repeat', alreadySentCount, notYetSentCount };
    if (notYetSentCount === 0 && eligibleIds.length > 0) {
      return o.repeat === 'skip' ? { kind: 'already_sent' } : { kind: 'repeat', alreadySentCount: onePerAddress(eligibleIds).length, notYetSentCount: 0 };
    }
  }
  const leadIds = onePerAddress(!resumed && o.repeat === 'send' ? pool : pool.filter((id) => !gotItAsAnother(id)));

  const sending = new Set(leadIds);
  const sendingTo = new Set(leadIds.map(keyOf));
  const owedTo = new Set([...owed].map(keyOf));
  const first = resumed ?? continues[0];
  return {
    kind: 'send',
    leadIds,
    duplicates: pool.length - leadIds.length,
    heldLeadIds: onePerAddress([...owed].filter((id) => !sending.has(id) && !covers(id) && !sendingTo.has(keyOf(id)) && !gotItAsAnother(id))),
    continues,
    createdAt: first?.batch.createdAt ?? new Date().toISOString(),
    sentSoFar: continues.reduce((n, p) => n + (p.batch.sentSoFar ?? 0), 0),
    totalOriginal: continues.reduce((n, p) => n + (p.batch.totalOriginal ?? 0), 0) + leadIds.filter((id) => !owedTo.has(keyOf(id))).length,
    attemptsRecorded: continues.every((p) => p.attemptsRecorded && p.contentHash === contentHash),
  };
}

/** A send that owns its list. */
export interface GroupEmailClaim {
  listId: string;
  runId: string;
  contentHash: string;
  leadIds: string[];
  heldLeadIds: string[];
  item: { userId: string; configId: string } & StoredBatch;
}

const strictlyAfter = (previous?: string): string => {
  // updatedAt is the condition of the next write, and the clock has millisecond steps: every write must move it.
  const now = new Date().toISOString();
  if (!previous || now > previous) return now;
  const bumped = new Date(new Date(previous).getTime() + 1);
  return Number.isNaN(bumped.getTime()) ? now : bumped.toISOString();
};

const itemBytes = (item: Record<string, any>): number =>
  Object.entries(item).reduce((n, [k, v]) => n + k.length + (Array.isArray(v) ? v.reduce((m, id) => m + Buffer.byteLength(String(id)) + 1, 0) : Buffer.byteLength(String(v ?? ''))) + 4, 0);

async function putSentRecord(listId: string, r: SentRecord, attempts?: number): Promise<void> {
  const Item = { userId: partitionOf(listId), configId: `${SENT}${r.finishedAt}:${r.contentHash}:${r.runId}`, ...r };
  await withRetry(() => client().put({ TableName: CONFIGS_TABLE, Item }).promise(), attempts);
}

const unchanged = (p: PendingGroupEmail) => ({ ConditionExpression: 'updatedAt = :u', ExpressionAttributeValues: { ':u': p.batch.updatedAt } });
/** The run read as dead has not moved since. */
const progressUnchanged = (p: Progress) => ({ ConditionExpression: 'runId = :r AND nextIndex = :n', ExpressionAttributeValues: { ':r': p.runId, ':n': p.nextIndex } });

/**
 * Takes the list for one send, before its first email. Refused (PendingBatchConflictError) when anything `pending` was read from has changed, so of
 * two requests only one gets it, and a run that was presumed dead cannot send another email once it is taken over.
 */
export async function claimGroupEmail(o: {
  listId: string;
  sender: { id: string; email: string; fromName: string };
  subject: string;
  htmlContent: string;
  textContent?: string;
  unsubscribeFooterHtml?: string;
  contentHash: string;
  addressKeys: ReadonlyMap<string, string>;
  plan: Extract<GroupEmailPlan, { kind: 'send' }>;
  pending: PendingGroupEmail[];
}): Promise<GroupEmailClaim> {
  const { listId, plan, pending } = o;
  const current = pending.find((p) => p.kind === 'current');
  const runId = randomUUID();
  const partition = partitionOf(listId);
  const updatedAt = strictlyAfter(current?.batch.updatedAt);
  const item: GroupEmailClaim['item'] = {
    userId: partition,
    configId: CURRENT_ID,
    senderId: o.sender.id,
    senderEmail: o.sender.email,
    senderName: o.sender.fromName,
    subject: o.subject,
    htmlContent: o.htmlContent,
    textContent: o.textContent,
    unsubscribeFooterHtml: o.unsubscribeFooterHtml,
    skippedLeadIds: plan.leadIds,
    addressKeys: plan.leadIds.map((id) => o.addressKeys.get(id)!).join(''),
    ...(plan.heldLeadIds.length > 0 ? { heldLeadIds: plan.heldLeadIds } : {}),
    sentSoFar: plan.sentSoFar,
    totalOriginal: plan.totalOriginal,
    createdAt: plan.createdAt,
    updatedAt,
    ...(plan.attemptsRecorded ? { contentHash: o.contentHash } : {}),
    backgroundRunId: runId,
    backgroundHeartbeatAt: updatedAt,
    progressItem: true,
  };
  if (itemBytes(item) > MAX_ITEM_BYTES) throw new GroupEmailTooLargeError(plan.leadIds.length);

  // Whoever a dead run emailed is written down before its record is replaced.
  for (const p of pending) if (p.unrecorded && (p === current || plan.continues.includes(p))) await putSentRecord(listId, p.unrecorded, 5);

  const progress: Progress = { runId, nextIndex: 0, sentCount: 0, failedBits: '', heartbeatAt: new Date().toISOString() };
  // A different unfinished email keeps its place: it is set aside, not overwritten.
  const setAside = current && !plan.continues.includes(current) && current.batch.skippedLeadIds.length > 0 ? current : null;
  try {
    await transact([
      { Put: { TableName: CONFIGS_TABLE, Item: item, ...(current ? unchanged(current) : { ConditionExpression: 'attribute_not_exists(configId)' }) } },
      { Put: { TableName: CONFIGS_TABLE, Item: { userId: partition, configId: PROGRESS_ID, ...progress }, ...(current?.progress ? progressUnchanged(current.progress) : {}) } },
      ...plan.continues.filter((p) => p !== current).map((p) => ({ Delete: { TableName: CONFIGS_TABLE, Key: p.key, ...unchanged(p) } })),
      ...(setAside ? [{ Put: { TableName: CONFIGS_TABLE, Item: stoppedItem(setAside, partition, updatedAt) } }] : []),
    ], 5);
  } catch (err) {
    if (isConditionFailure(err)) throw new PendingBatchConflictError(listId);
    throw err;
  }
  return { listId, runId, contentHash: o.contentHash, leadIds: plan.leadIds, heldLeadIds: plan.heldLeadIds, item };
}

function stoppedItem(p: PendingGroupEmail, partition: string, updatedAt: string) {
  const { listId: _l, backgroundRunId: _r, backgroundHeartbeatAt: _h, ...batch } = p.batch;
  return { ...batch, userId: partition, configId: waitingId(batch.createdAt), updatedAt, ...(p.attemptsRecorded && p.contentHash ? { contentHash: p.contentHash } : {}) };
}

/** Counts the leads before `nextIndex` as attempted. Called BEFORE the send, so a crash never leads to a second email. False: this run lost the list. */
export async function markGroupEmailAttempted(claim: GroupEmailClaim, p: { nextIndex: number; sentCount: number; failed: ReadonlySet<number> }): Promise<boolean> {
  try {
    await withRetry(() => client().update({
      TableName: CONFIGS_TABLE,
      Key: { userId: claim.item.userId, configId: PROGRESS_ID },
      UpdateExpression: 'SET nextIndex = :n, sentCount = :s, failedBits = :f, heartbeatAt = :h',
      ConditionExpression: 'runId = :r',
      ExpressionAttributeValues: { ':n': p.nextIndex, ':s': p.sentCount, ':f': encodeFailed(p.failed), ':h': new Date().toISOString(), ':r': claim.runId },
    }).promise());
    return true;
  } catch (err) {
    if (isConditionFailure(err)) return false;
    throw err;
  }
}

const ownRun = (claim: GroupEmailClaim, attribute: 'backgroundRunId' | 'runId') => ({ ConditionExpression: `${attribute} = :r`, ExpressionAttributeValues: { ':r': claim.runId } });
const deleteProgress = (claim: GroupEmailClaim) => ({ Delete: { TableName: CONFIGS_TABLE, Key: { userId: claim.item.userId, configId: PROGRESS_ID }, ...ownRun(claim, 'runId') } });

/**
 * Ends a run: first saves who was emailed, then keeps the record with `owedLeadIds` (or deletes it when nobody is owed). If who was emailed cannot be
 * saved, the record stays as a dead run's, which still knows it, and the next send or dismissal saves it. Never throws.
 */
export async function finishGroupEmail(claim: GroupEmailClaim, r: { attempted: number; sentCount: number; failed: ReadonlySet<number>; owedLeadIds: string[]; stopReason?: string }): Promise<void> {
  const { listId, item } = claim;
  const now = new Date().toISOString();
  try {
    const sentAt = claim.leadIds.slice(0, r.attempted).map((_, i) => i).filter((i) => !r.failed.has(i));
    if (sentAt.length > 0) {
      await putSentRecord(listId, {
        contentHash: claim.contentHash, runId: claim.runId, batchCreatedAt: item.createdAt, finishedAt: now,
        leadIds: sentAt.map((i) => claim.leadIds[i]),
        addressKeys: sentAt.map((i) => addressKeyAt(item.addressKeys!, i)).join(''),
      });
    }
    const { heldLeadIds: _held, addressKeys: _keys, backgroundRunId: _r, backgroundHeartbeatAt: _h, progressItem: _p, ...rest } = item;
    const Key = { userId: item.userId, configId: CURRENT_ID };
    await transact([
      r.owedLeadIds.length > 0
        ? { Put: { TableName: CONFIGS_TABLE, Item: { ...rest, skippedLeadIds: r.owedLeadIds, sentSoFar: item.sentSoFar + r.sentCount, updatedAt: strictlyAfter(item.updatedAt), ...(r.stopReason ? { stopReason: r.stopReason } : {}) }, ...ownRun(claim, 'backgroundRunId') } }
        : { Delete: { TableName: CONFIGS_TABLE, Key, ...ownRun(claim, 'backgroundRunId') } },
      deleteProgress(claim),
    ]);
  } catch (err) {
    console.error('[group-email] could not save the end of a send; its record stays until the next one:', { listId, runId: claim.runId, error: (err as Error)?.message });
    return;
  }
  await pruneSentRecords(listId).catch((err) => console.warn('[group-email] could not delete old sent records:', { listId, error: (err as Error)?.message }));
}

/** Gives back a claim under which nothing was sent and which continued nothing. */
export async function releaseUnusedClaim(claim: GroupEmailClaim): Promise<void> {
  await transact([{ Delete: { TableName: CONFIGS_TABLE, Key: { userId: claim.item.userId, configId: CURRENT_ID }, ...ownRun(claim, 'backgroundRunId') } }, deleteProgress(claim)], 5);
}

/** Forgets an unfinished email without sending the rest. Who already got it stays known. PendingBatchConflictError: it was resumed meanwhile. */
export async function dismissPendingGroupEmail(listId: string, p: PendingGroupEmail): Promise<void> {
  if (p.unrecorded) await putSentRecord(listId, p.unrecorded, 5);
  try {
    await transact([
      { Delete: { TableName: CONFIGS_TABLE, Key: p.key, ...unchanged(p) } },
      ...(p.progress ? [{ Delete: { TableName: CONFIGS_TABLE, Key: { userId: p.key.userId, configId: PROGRESS_ID }, ...progressUnchanged(p.progress) } }] : []),
    ], 5);
  } catch (err) {
    if (isConditionFailure(err)) throw new PendingBatchConflictError(listId);
    throw err;
  }
}

async function pruneSentRecords(listId: string): Promise<void> {
  const old = await client().query({
    TableName: CONFIGS_TABLE,
    KeyConditionExpression: 'userId = :partition AND configId BETWEEN :from AND :to',
    ExpressionAttributeValues: { ':partition': partitionOf(listId), ':from': SENT, ':to': `${SENT}${new Date(Date.now() - SENT_RECORD_RETENTION_MS).toISOString()}` },
    ProjectionExpression: 'userId, configId',
    Limit: 10,
  }).promise();
  for (const { userId, configId } of old.Items ?? []) await client().delete({ TableName: CONFIGS_TABLE, Key: { userId, configId } }).promise();
}
