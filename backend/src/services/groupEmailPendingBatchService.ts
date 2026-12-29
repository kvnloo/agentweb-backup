/**
 * What is remembered about CRM group emails, so that nobody gets the same one twice unasked (ENG-265, ENG-2929, ENG-3551).
 *
 * THE MODEL
 * - About whom: a PERSON, which is an email address on one list. Never a lead: leads are copied, imported again, and get corrected addresses.
 * - One EMAIL is one unit, from its first send through every stop, resume and edit until it ENDS (nobody is owed any more, or it was dismissed). It is
 *   named by its `createdAt`. It never goes to the same person twice, whatever its text was at the time. "Send to everyone again" is a new email, and so
 *   is a new send of a text that an unfinished email was changed to.
 * - What: each run of an email leaves a SENT RECORD: the text (a hash) and the people it reached, each either `sent` (the provider took it) or `maybe`
 *   (it may have: a timeout, a dropped connection, a crash in the middle of a send). Neither is ever emailed again by itself, and only `sent` is
 *   ever called "already sent". Somebody the provider certainly refused is not in it. So after any failure, everybody who certainly did
 *   not get the email can still get it: as still owed, or as "the others" when it is sent again. An outage makes 3 people `maybe` at most (the send
 *   pauses, then stops: see sendClaimedGroupEmail). Scattered failures do not stop a send: when every third one is a server error, a third of the
 *   people end up `maybe`.
 * - Until when: a record counts exactly as long as the email that owns it: while that is unfinished, however long, and for 24 hours after it ENDS. All
 *   of its records count until then, the oldest too, and the same text to the same people is asked about first. For an UNFINISHED email, what other
 *   emails did since it was created counts for as long as it is unfinished, so an ended email is kept while an older unfinished one is on the list.
 * - Ownership is by reference: the unfinished email, and then its END MARKER, lists its records. Nothing else decides whether a record counts, so
 *   whatever ends, replaces, merges or sets aside an email has to hand its list on.
 * - Emails saved before ENG-3551 kept no list of people. The first time one is touched, everyone else who was on the list then and has what the email
 *   needs becomes a record of `maybe`: we say that we do not know, and leave them alone.
 * - Times are the list's own: every write to the slot moves its `updatedAt` forward, and an email's `createdAt` and every end are taken from it. So
 *   "after" is certain, also within one millisecond or between servers whose clocks differ a little.
 *
 * STORAGE: additive items in AW-Configs, one partition per LIST, so every teammate and a later owner of the list see the same.
 *   pending:current            the one slot a send has to take. Holds the running or last stopped email; `idle` in between. It is never deleted, so
 *                              its `updatedAt` proves that no other send came and went since it was read.
 *   pending:progress           the running send's position, written before every email (about 1 write unit; the email body is not).
 *   pending:waiting:<created>  an unfinished email another one was sent in front of. Kept 30 days, 5 at most; then it ends, as if dismissed.
 *   sent:<hash>:<run>          a sent record: 11 characters of a hash per person, no plain addresses.
 *   ended:<time>:<created>     an end marker.
 * Emails from before ENG-3551 are `groupEmailPendingBatch:<listId>` in the partition of the USER who sent them; found through the ConfigIdIndex.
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
const DAY_MS = 24 * 60 * 60 * 1000;
/** For this long after an email ended, the same text to the same people is asked about first. */
const REPEAT_WINDOW_MS = DAY_MS;
const WAITING_MAX_AGE_MS = 30 * DAY_MS;
const WAITING_MAX = 5;
/** DynamoDB refuses an item over 400 KB (409,600 bytes). A lead takes 48 of them: about 8,300 leads. An email that does not fit beside its leads is not kept. */
const MAX_ITEM_BYTES = 400_000;

/** Waiting between tries of a write that must not be lost, e.g. when AW-Configs is throttled (ENG-3633). Mutable for tests. */
export const GROUP_EMAIL_STORE_RETRY = { attempts: 8, baseDelayMs: 200, maxDelayMs: 8000 };

export interface GroupEmailPendingBatch {
  listId: string;
  senderId: string;
  senderEmail: string;
  senderName: string;
  subject: string;
  /** Absent with `contentNotKept`. */
  htmlContent?: string;
  textContent?: string;
  unsubscribeFooterHtml?: string;
  /** The email is too large to keep beside its people: a resume has nothing to fill in. Sending the same email again goes on with this one. */
  contentNotKept?: true;
  /** Leads still owed this email. */
  skippedLeadIds: string[];
  /** Cumulative across every send/resume in this campaign's lifecycle, not just the latest call. */
  sentSoFar: number;
  /** The recipient count as of the FIRST call that created this record, carried forward on every resume so "X of Y contacted" stays accurate. */
  totalOriginal: number;
  /** Leads that may have been emailed: not in `sentSoFar`, not owed. Absent when there are none. */
  uncertainSoFar?: number;
  uncertainLeadIds?: string[];
  /** Also the name of this email for a resume (`resumeOf`): carried across resumes. */
  createdAt: string;
  updatedAt: string;
  /** Set while a send owns this record (ENG-2929). */
  backgroundRunId?: string;
  /** ISO time of that send's latest progress write. */
  backgroundHeartbeatAt?: string;
  /** The send waits until then for a provider that cannot be reached, and then goes on. It can be dismissed meanwhile. */
  pausedUntil?: string;
  /** ENG-3401: why the send stopped early, when it did: 'outreach_paused', 'outreach_pause_unverified', 'daily_cap',
   * 'daily_cap_unverified' (the mailbox's daily limit could not be read), 'progress_not_saved', or the stopping error's own code. Records whose
   * leads are owed only because their sends failed have none. */
  stopReason?: string;
}

/** An email that ended in the last 24 hours. */
export interface EndedGroupEmail {
  createdAt: string;
  endedAt: string;
  subject: string;
  sentSoFar: number;
  totalOriginal: number;
  uncertainLeadIds: string[];
}

/** What an email hands on as long as it is remembered. */
interface Memory {
  /** Ids of its sent records. */
  records?: string[];
}

/** As stored. While a run owns it, `skippedLeadIds` is that run's whole ordered list (written once) and the progress item says how far it got. */
interface StoredBatch extends Omit<GroupEmailPendingBatch, 'listId' | 'uncertainSoFar'>, Memory {
  /** The address keys of the running send's leads, in the order of `skippedLeadIds`. */
  addressKeys?: string;
  /** Unfinished leads the running request did not name; still owed after it. */
  heldLeadIds?: string[];
  /** With `contentNotKept`: the hash of the text that is not here. */
  textHash?: string;
  /** Hash of the text this email was started with by "send to everyone again": repeating what went out before it was the point. */
  repeatOf?: string;
  /** The running send keeps its position in the progress item. */
  progressItem?: boolean;
}

interface EndMarker extends Memory, EndedGroupEmail {
  userId: string;
  configId: string;
}

interface Progress {
  runId: string;
  /** Leads before this index of `skippedLeadIds` were attempted. */
  nextIndex: number;
  sentCount: number;
  /** Bitmaps (base64) of the indexes that were certainly not sent, and that may have been: tiny also when every send fails. */
  failedBits: string;
  uncertainBits: string;
  heartbeatAt: string;
  /** Not empty while the run waits between two sends: nothing is going out. */
  pausedUntil?: string;
}

interface SentRecord {
  /** `sent:<content hash>:<run>` */
  id: string;
  /** When the run ended. */
  at: string;
  /** Address keys, one after the other. */
  sent: string;
  maybe: string;
}

/** One unfinished group email, as it stands now. */
export interface PendingGroupEmail {
  /** 'legacy': saved before ENG-3551. */
  kind: 'current' | 'waiting' | 'legacy';
  /** What the API shows: `skippedLeadIds` and `sentSoFar` include the running send's progress. */
  batch: GroupEmailPendingBatch;
  /** A send is working on it right now. */
  live: boolean;
  /** Hash of its subject and body; null when it has none. */
  contentHash: string | null;
  memory: Required<Memory>;
  repeatOf?: string;
  /** People it reached that no saved record has yet: by a run that died, or before ENG-3551 (see rememberOldRecipients). */
  unrecorded: SentRecord[];
  key: { userId: string; configId: string };
  progress: Progress | null;
}

export interface OpenGroupEmails {
  /** `updatedAt` of the slot; null when the list never had a send. */
  slot: string | null;
  open: PendingGroupEmail[];
}

/** Another request changed the record first. Reload and decide again. */
export class PendingBatchConflictError extends Error {
  constructor(public listId: string) {
    super(`The pending group-email batch for list ${listId} was updated concurrently.`);
    this.name = 'PendingBatchConflictError';
  }
}

/** So many recipients do not fit in one record, even without the email itself, so progress could not be kept. Nothing was sent. */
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
const ENDED = 'ended:';
const recordId = (contentHash: string, runId: string) => `sent:${contentHash}:${runId}`;
const isRecordOf = (id: string, contentHash: string) => id.startsWith(`sent:${contentHash}:`);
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
const splitKeys = (keys: string) => Array.from({ length: keys.length / ADDRESS_KEY_LENGTH }, (_, i) => addressKeyAt(keys, i));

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

type Write = AWS.DynamoDB.DocumentClient.TransactWriteItem;
const put = (Item: Record<string, any>, condition: object = {}): Write => ({ Put: { TableName: CONFIGS_TABLE, Item, ...condition } });
const remove = (Key: { userId: string; configId: string }, condition: object = {}): Write => ({ Delete: { TableName: CONFIGS_TABLE, Key, ...condition } });

/** All or nothing. The token makes a retry after a lost answer count once. PendingBatchConflictError when something changed since it was read. */
async function transact(listId: string, TransactItems: Write[], attempts?: number): Promise<void> {
  const ClientRequestToken = randomUUID();
  try {
    await withRetry(() => client().transactWrite({ TransactItems, ClientRequestToken }).promise(), attempts);
  } catch (err) {
    throw isConditionFailure(err) ? new PendingBatchConflictError(listId) : err;
  }
}

/** A read is tried again a few times, so that one that fails does not refuse a send; not for long, because somebody waits for the answer. */
const READ_ATTEMPTS = 4;

const getItem = (Key: { userId: string; configId: string }, ConsistentRead = true): Promise<any> =>
  withRetry(() => client().get({ TableName: CONFIGS_TABLE, Key, ConsistentRead }).promise(), READ_ATTEMPTS).then((r) => r.Item);

async function queryAll(params: Omit<AWS.DynamoDB.DocumentClient.QueryInput, 'TableName'>): Promise<any[]> {
  const items: any[] = [];
  let ExclusiveStartKey: any;
  do {
    const page: AWS.DynamoDB.DocumentClient.QueryOutput = await withRetry(() => client().query({ TableName: CONFIGS_TABLE, ...params, ExclusiveStartKey }).promise(), READ_ATTEMPTS);
    items.push(...(page.Items ?? []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

const readEndMarkers = (listId: string, from: string, ConsistentRead = true): Promise<EndMarker[]> =>
  queryAll({
    KeyConditionExpression: 'userId = :partition AND configId BETWEEN :from AND :to',
    ExpressionAttributeValues: { ':partition': partitionOf(listId), ':from': `${ENDED}${from}`, ':to': `${ENDED}~` },
    ConsistentRead,
  });

function encodeBits(indexes: ReadonlySet<number>): string {
  if (indexes.size === 0) return '';
  let highest = 0;
  for (const i of indexes) highest = Math.max(highest, i);
  const bits = Buffer.alloc((highest >> 3) + 1);
  for (const i of indexes) bits[i >> 3] |= 1 << (i & 7);
  return bits.toString('base64');
}
function decodeBits(text: string): (i: number) => boolean {
  const bits = Buffer.from(text ?? '', 'base64');
  return (i) => ((bits[i >> 3] ?? 0) & (1 << (i & 7))) !== 0;
}

function readPending(kind: PendingGroupEmail['kind'], listId: string, item: any, progressItem: any): PendingGroupEmail {
  const { userId, configId, heldLeadIds = [], addressKeys = '', records = [], textHash, repeatOf, progressItem: _p, ...stored } = item as StoredBatch & { userId: string; configId: string };
  const order = stored.skippedLeadIds ?? [];
  const progress: Progress | null = stored.backgroundRunId && progressItem?.runId === stored.backgroundRunId ? progressItem : null;
  const contentHash = textHash ?? (stored.subject || stored.htmlContent ? groupEmailContentHash(stored.subject, stored.htmlContent) : null);
  const heartbeat = progress?.heartbeatAt ?? stored.backgroundHeartbeatAt;
  const live = !!stored.backgroundRunId && !!heartbeat && Date.now() - new Date(heartbeat).getTime() < BACKGROUND_RUN_STALE_MS;

  const failed: string[] = [];
  const uncertain = [...(stored.uncertainLeadIds ?? [])];
  let sentKeys = '';
  let maybeKeys = '';
  if (progress) {
    const isFailed = decodeBits(progress.failedBits);
    const isUncertain = decodeBits(progress.uncertainBits);
    for (let i = 0; i < progress.nextIndex; i++) {
      // Of the last one only the start is known. While the run lives, that is simply the email going out now.
      const inFlight = i === progress.nextIndex - 1;
      if (isFailed(i)) failed.push(order[i]);
      else if (isUncertain(i) || inFlight) {
        maybeKeys += addressKeyAt(addressKeys, i);
        if (!inFlight || !live) uncertain.push(order[i]);
      } else sentKeys += addressKeyAt(addressKeys, i);
    }
  }
  const { uncertainLeadIds: _u, ...rest } = stored;
  return {
    kind,
    batch: {
      listId,
      ...rest,
      // No progress item (a stopped send, or a record from before ENG-3551): skippedLeadIds is what is left.
      skippedLeadIds: [...failed, ...order.slice(progress?.nextIndex ?? 0), ...heldLeadIds],
      ...(uncertain.length > 0 ? { uncertainSoFar: uncertain.length, uncertainLeadIds: uncertain } : {}),
      ...(progress ? { sentSoFar: (stored.sentSoFar ?? 0) + progress.sentCount, backgroundHeartbeatAt: progress.heartbeatAt, ...(live && progress.pausedUntil ? { pausedUntil: progress.pausedUntil } : {}) } : {}),
    },
    live,
    contentHash,
    memory: { records },
    ...(repeatOf ? { repeatOf } : {}),
    unrecorded: progress && contentHash && sentKeys + maybeKeys ? [{ id: recordId(contentHash, progress.runId), at: progress.heartbeatAt > stored.updatedAt ? progress.heartbeatAt : stored.updatedAt, sent: sentKeys, maybe: maybeKeys }] : [],
    key: { userId, configId },
    progress,
  };
}

/**
 * Every unfinished group email of the list: the one in the slot first, then the waiting ones (newest first), then those from before ENG-3551. Throws
 * when they cannot be read: the caller must not send. `consistent: false` is for showing it only (the page asks every 10 s, and a consistent read of a
 * large record costs double).
 */
export async function loadOpenGroupEmails(listId: string, userIds: Array<string | undefined>, o: { consistent?: boolean } = {}): Promise<OpenGroupEmails> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const ConsistentRead = o.consistent !== false || attempt > 0;
    // Old records first: one that is being moved is then seen twice (and refused), never missed.
    const senders = new Set(userIds.filter((u): u is string => !!u));
    try {
      const found = await queryAll({ IndexName: 'ConfigIdIndex', KeyConditionExpression: 'configId = :id', ExpressionAttributeValues: { ':id': legacyId(listId) }, ProjectionExpression: 'userId' });
      for (const { userId } of found) senders.add(userId);
    } catch (err) {
      if (o.consistent !== false) throw err; // a teammate's old email would be missed
      console.warn('[group-email] could not look for old records of teammates:', { listId, error: (err as Error)?.message });
    }
    const legacy = await Promise.all([...senders].map((userId) => getItem({ userId, configId: legacyId(listId) }, ConsistentRead)));
    const items = await queryAll({
      KeyConditionExpression: 'userId = :partition AND begins_with(configId, :pending)',
      ExpressionAttributeValues: { ':partition': partitionOf(listId), ':pending': PENDING },
      ConsistentRead,
    });
    const current = items.find((i) => i.configId === CURRENT_ID);
    const progress = items.find((i) => i.configId === PROGRESS_ID);
    if (current?.progressItem && progress?.runId !== current.backgroundRunId) continue; // read across a write: read again
    const waiting = items.filter((i) => i !== current && i !== progress).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    return {
      slot: current?.updatedAt ?? null,
      open: [
        ...(current && !current.idle ? [readPending('current', listId, current, progress)] : []),
        ...waiting.map((i) => readPending('waiting', listId, i, null)),
        ...legacy.flatMap((item) => (item ? [readPending('legacy', listId, item, null)] : [])),
      ],
    };
  }
  throw new Error(`The pending group email of list ${listId} kept changing while it was read.`);
}

/** The one the CRM page shows: the send that is running, else the newest with people still owed. */
export function shownPendingGroupEmail(open: PendingGroupEmail[]): PendingGroupEmail | null {
  return open.find((p) => p.live) ?? open.find((p) => p.batch.skippedLeadIds.length > 0) ?? null;
}

/** The leads an email still owes, as GET .../pending names them; none when it has ended. */
export async function stillOwed(listId: string, createdAt: string): Promise<string[]> {
  return (await loadOpenGroupEmails(listId, [])).open.find((p) => p.batch.createdAt === createdAt)?.batch.skippedLeadIds ?? [];
}

/** The email that ended last, when that was in the last 24 hours. */
export async function lastEndedGroupEmail(listId: string): Promise<EndedGroupEmail | null> {
  const markers = await readEndMarkers(listId, new Date(Date.now() - REPEAT_WINDOW_MS).toISOString(), false);
  return markers.sort((a, b) => (a.endedAt < b.endedAt ? 1 : -1))[0] ?? null;
}

/** An email from before ENG-3551 says who is still owed, not who got it. `keys`: the address keys of everyone else it can have reached. */
export function rememberOldRecipients(p: PendingGroupEmail, contentHash: string, keys: string[]): void {
  if (p.kind !== 'legacy') return;
  const people = [...new Set(keys)];
  const PER_RECORD = 30_000; // of 11 bytes: under the item limit
  p.unrecorded = Array.from({ length: Math.ceil(people.length / PER_RECORD) }, (_, n) => (
    { id: recordId(p.contentHash ?? contentHash, `before-${p.batch.createdAt}-${n}`), at: p.batch.updatedAt, sent: '', maybe: people.slice(n * PER_RECORD, (n + 1) * PER_RECORD).join('') }));
}

/** An unfinished record of this same email. One without any content cannot be told apart, so it counts as the same. */
const isSameEmail = (p: PendingGroupEmail, contentHash: string) => p.contentHash === contentHash || p.contentHash === null;

/** Address key -> how sure it is that the person got it. */
type Reached = Map<string, 'sent' | 'maybe'>;

/** What is remembered that matters to one request. */
export interface GroupEmailRecall {
  /** People for whom sending this text now would be a repeat to ask about: from every email that is unfinished or ended in the last 24 hours, or that
   * went out since an email with this text, still unfinished, was created. */
  thisText: Reached;
  /** For a resume. People the resumed email itself reached, with any text. */
  byResumed: Reached;
  /** For a resume. People who got this text from another email: those in `thisText`, but when the resumed one was started to repeat it, only what went out
   * since. */
  byOthers: Reached;
  /** The unfinished email this request resumes; null: it is a new send; undefined: what it names is not unfinished any more. */
  resumed: PendingGroupEmail | null | undefined;
  /** The email it names, when that ended in the last 24 hours. */
  ended?: EndedGroupEmail;
}

/**
 * Reads what is remembered, for one request. Read after loadOpenGroupEmails: whatever changes later moves the slot, so the claim is refused. Throws when
 * anything cannot be read. `resumeOf`: createdAt of the email to resume.
 */
export async function recallGroupEmails(listId: string, contentHash: string, open: PendingGroupEmail[], resumeOf: string | null): Promise<GroupEmailRecall> {
  const since = new Date(Date.now() - REPEAT_WINDOW_MS).toISOString();
  const resumed = resumeOf === null ? null : open.find((p) => p.batch.createdAt === resumeOf);

  const unfinishedSince = open.filter((p) => p === resumed || isSameEmail(p, contentHash)).map((p) => p.batch.createdAt).reduce((a, b) => (b < a ? b : a), '~');
  const markers = await readEndMarkers(listId, unfinishedSince < since ? unfinishedSince : since);

  const loaded = new Map<string, Promise<SentRecord>>();
  const read = (id: string): Promise<SentRecord> => {
    if (!loaded.has(id)) {
      loaded.set(id, getItem({ userId: partitionOf(listId), configId: id }).then((item) => {
        if (!item) throw new Error(`sent record ${id} is missing`);
        return item as SentRecord;
      }));
    }
    return loaded.get(id)!;
  };
  const recordsOf = async (ids: string[], unrecorded: SentRecord[]): Promise<SentRecord[]> => [
    ...(await Promise.all(ids.filter((id) => !unrecorded.some((r) => r.id === id)).map(read))),
    ...unrecorded,
  ];
  const add = (to: Reached, r: SentRecord) => {
    for (const key of splitKeys(r.sent)) to.set(key, 'sent');
    for (const key of splitKeys(r.maybe)) if (!to.has(key)) to.set(key, 'maybe');
  };

  const recall: GroupEmailRecall = { thisText: new Map(), byResumed: new Map(), byOthers: new Map(), resumed, ended: markers.find((m) => m.createdAt === resumeOf) };
  const sameTextSince = open.filter((p) => isSameEmail(p, contentHash)).map((p) => p.batch.createdAt).reduce((a, b) => (b < a ? b : a), '~');
  const owners = [
    ...open.map((p) => ({ p, recent: true, ids: p.memory.records, unrecorded: p.unrecorded })),
    ...markers.map((m) => ({ p: null, recent: m.endedAt >= since, ids: m.records ?? [], unrecorded: [] })),
  ];
  for (const owner of owners) {
    const own = !!resumed && owner.p === resumed;
    if (own) for (const r of await recordsOf(owner.ids, owner.unrecorded)) add(recall.byResumed, r);
    for (const r of await recordsOf(owner.ids.filter((id) => isRecordOf(id, contentHash)), owner.unrecorded.filter((r) => isRecordOf(r.id, contentHash)))) {
      const counts = owner.recent || r.at > sameTextSince;
      if (counts) add(recall.thisText, r);
      if (resumed && !own && (r.at > resumed.batch.createdAt || (counts && resumed.repeatOf !== contentHash))) add(recall.byOthers, r);
    }
  }
  return recall;
}

export type GroupEmailPlan =
  | {
      kind: 'already_sent';
      /** 'ended': the email to resume has finished or was dismissed. 'not_waiting': it is unfinished, but owes nobody in this request. 'everyone': all of
       * them got it, or may have. */
      why: 'ended' | 'not_waiting' | 'everyone';
      alreadySentCount: number;
      /** How many may have got it: of the email that is named, else of the people in this request. Undefined: it ended too long ago to know. */
      uncertainCount: number | undefined;
    }
  | { kind: 'repeat'; alreadySentCount: number; uncertainCount: number; notYetSentCount: number }
  | {
      kind: 'send';
      /** One lead per person. */
      leadIds: string[];
      /** Still owed this email, but not named by this request. */
      heldLeadIds: string[];
      /** Unfinished emails this one goes on with: one from here on. */
      continues: PendingGroupEmail[];
      /** Other unfinished emails with this text whose people all get it now: they end. */
      ends: PendingGroupEmail[];
      /** null: a new email, named when it is claimed. */
      createdAt: string | null;
      repeatOf?: string;
      sentSoFar: number;
      totalOriginal: number;
      /** Eligible leads left out: the person gets it or got it as another lead; got this text from another send; may have got it. And the leads still owed it that are not on the list any more. */
      skipped: { duplicate: number; alreadySent: number; maybeSent: number; noLongerOnList: number };
    };

/**
 * Decides who a request emails. Pure. `eligibleIds`: who may be emailed at all, in list order; `namedIds`: the request's leadIds, null for the whole
 * list; `addressKeys`: of every lead of the list that has an address; `onList`: every lead of the list.
 */
export function planGroupEmail(o: {
  eligibleIds: string[];
  namedIds: ReadonlySet<string> | null;
  addressKeys: ReadonlyMap<string, string>;
  onList: ReadonlySet<string>;
  contentHash: string;
  repeat: 'skip' | 'send' | null;
  open: PendingGroupEmail[];
  recall: GroupEmailRecall;
}): GroupEmailPlan {
  const { recall, contentHash, open } = o;
  const { resumed } = recall;
  if (resumed === undefined) return { kind: 'already_sent', why: 'ended', alreadySentCount: recall.ended?.sentSoFar ?? 0, uncertainCount: recall.ended?.uncertainLeadIds.length };
  const isNamed = (id: string) => !o.namedIds || o.namedIds.has(id);
  const keyOf = (id: string) => o.addressKeys.get(id) ?? id;
  const owedBy = (batches: PendingGroupEmail[]) => new Set(batches.flatMap((p) => p.batch.skippedLeadIds));

  const again = !resumed && o.repeat === 'send';
  const sameText = open.filter((p) => isSameEmail(p, contentHash));
  // An email whose text was changed on the way is not gone on with by a new send: some of its people got the other text.
  const onlyThisText = (p: PendingGroupEmail) => [...p.memory.records, ...p.unrecorded.map((r) => r.id)].every((id) => isRecordOf(id, contentHash));
  const continues = resumed ? [resumed] : again ? [] : sameText.filter(onlyThisText);
  const owed = owedBy(continues);
  if (resumed && ![...owed].some(isNamed)) return { kind: 'already_sent', why: 'not_waiting', alreadySentCount: resumed.batch.sentSoFar, uncertainCount: resumed.batch.uncertainSoFar ?? 0 };

  // The people this request is about, each with the leads that stand for them. The first one that may be emailed is the one used.
  const people = new Map<string, string[]>();
  for (const id of o.eligibleIds) if (!resumed || owed.has(id)) people.set(keyOf(id), [...(people.get(keyOf(id)) ?? []), id]);

  const leadIds: string[] = [];
  const skipped = { duplicate: 0, alreadySent: 0, maybeSent: 0, noLongerOnList: [...owed].filter((id) => isNamed(id) && !o.onList.has(id)).length };
  for (const [key, ids] of people) {
    skipped.duplicate += ids.length - 1;
    const own = resumed ? recall.byResumed.get(key) : undefined;
    const got = own ?? (resumed ? recall.byOthers.get(key) : again ? undefined : recall.thisText.get(key));
    if (!got) leadIds.push(ids[0]);
    else if (got === 'maybe') skipped.maybeSent++;
    else if (own) skipped.duplicate++;
    else skipped.alreadySent++;
  }

  if (!resumed && !again) {
    const nobodyNew = leadIds.length === 0 && people.size > 0;
    if (o.repeat === 'skip' && nobodyNew) return { kind: 'already_sent', why: 'everyone', alreadySentCount: skipped.alreadySent, uncertainCount: skipped.maybeSent };
    if (o.repeat !== 'skip' && (skipped.alreadySent > 0 || skipped.maybeSent > 0)) {
      return { kind: 'repeat', alreadySentCount: skipped.alreadySent, uncertainCount: skipped.maybeSent, notYetSentCount: leadIds.length };
    }
  }

  const getsIt = new Set(leadIds.map(keyOf));
  const isLeft = (id: string) => o.addressKeys.has(id) && !getsIt.has(keyOf(id));
  const owedPeople = new Set([...owed].map(keyOf));
  return {
    kind: 'send',
    leadIds,
    heldLeadIds: [...owed].filter((id) => !isNamed(id) && isLeft(id)),
    continues,
    ends: sameText.filter((p) => !continues.includes(p) && !p.batch.skippedLeadIds.some(isLeft)),
    createdAt: (resumed ?? continues[0])?.batch.createdAt ?? null,
    repeatOf: again ? contentHash : (resumed ?? continues[0])?.repeatOf,
    sentSoFar: continues.reduce((n, p) => n + (p.batch.sentSoFar ?? 0), 0),
    totalOriginal: continues.reduce((n, p) => n + (p.batch.totalOriginal ?? 0), 0) + leadIds.filter((id) => !owedPeople.has(keyOf(id))).length,
    skipped,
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
  /** It goes on with an email that an outage stopped. */
  afterOutage: boolean;
}

const strictlyAfter = (previous?: string | null): string => {
  // updatedAt is the condition of the next write, and the clock has millisecond steps: every write must move it.
  const now = new Date().toISOString();
  if (!previous || now > previous) return now;
  const bumped = new Date(new Date(previous).getTime() + 1);
  return Number.isNaN(bumped.getTime()) ? now : bumped.toISOString();
};

const itemBytes = (item: Record<string, any>): number =>
  Object.entries(item).reduce((n, [k, v]) => n + k.length + (Array.isArray(v) ? v.reduce((m, id) => m + Buffer.byteLength(String(id)) + 1, 0) : Buffer.byteLength(String(v ?? ''))) + 4, 0);

async function saveRecord(listId: string, r: SentRecord, attempts?: number): Promise<void> {
  const Item = { userId: partitionOf(listId), configId: r.id, ...r };
  await withRetry(() => client().put({ TableName: CONFIGS_TABLE, Item }).promise(), attempts);
}

/** What `batches` hand on, once their `unrecorded` people are saved. */
const memoryOf = (batches: PendingGroupEmail[]): Required<Memory> => ({
  records: [...new Set(batches.flatMap((p) => [...p.memory.records, ...p.unrecorded.map((r) => r.id)]))],
});

function endMarker(listId: string, b: Pick<GroupEmailPendingBatch, 'createdAt' | 'subject' | 'sentSoFar' | 'totalOriginal' | 'uncertainLeadIds'>, memory: Memory, endedAt: string): EndMarker {
  return {
    userId: partitionOf(listId), configId: `${ENDED}${endedAt}:${b.createdAt}`, createdAt: b.createdAt, endedAt, subject: b.subject ?? '',
    sentSoFar: b.sentSoFar ?? 0, totalOriginal: b.totalOriginal ?? 0, uncertainLeadIds: b.uncertainLeadIds ?? [], ...memory,
  };
}

const unchanged = (p: PendingGroupEmail) => ({ ConditionExpression: 'updatedAt = :u', ExpressionAttributeValues: { ':u': p.batch.updatedAt } });
/** The run read as dead has not moved since. */
const progressUnchanged = (p: Progress) => ({ ConditionExpression: 'runId = :r AND nextIndex = :n', ExpressionAttributeValues: { ':r': p.runId, ':n': p.nextIndex } });

/** The waiting emails that end now, so that they do not pile up: over 30 days old, and beyond the newest 5 (those that only had failures go first). */
function tooManyWaiting(waiting: PendingGroupEmail[]): PendingGroupEmail[] {
  const oldest = new Date(Date.now() - WAITING_MAX_AGE_MS).toISOString();
  const rank = (p: PendingGroupEmail) => `${p.batch.stopReason ? 1 : 0}${p.batch.createdAt}`;
  const kept = waiting.filter((p) => p.kind === 'current' || p.batch.updatedAt >= oldest).sort((a, b) => (rank(a) < rank(b) ? 1 : -1)).slice(0, WAITING_MAX);
  return waiting.filter((p) => !kept.includes(p));
}

/**
 * Takes the list for one send, before its first email. Refused (PendingBatchConflictError) when anything it was decided on has changed, so of two
 * requests only one gets it, and a run that was presumed dead cannot send another email once it is taken over.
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
  opened: OpenGroupEmails;
}): Promise<GroupEmailClaim> {
  const { listId, plan } = o;
  const { slot, open } = o.opened;
  const { continues } = plan;
  const runId = randomUUID();
  const partition = partitionOf(listId);
  const updatedAt = strictlyAfter(slot);
  const memory = memoryOf(continues);
  const uncertainLeadIds = continues.flatMap((p) => p.batch.uncertainLeadIds ?? []);
  let item: GroupEmailClaim['item'] = {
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
    ...(uncertainLeadIds.length > 0 ? { uncertainLeadIds } : {}),
    sentSoFar: plan.sentSoFar,
    totalOriginal: plan.totalOriginal,
    createdAt: plan.createdAt ?? updatedAt,
    updatedAt,
    ...(plan.repeatOf ? { repeatOf: plan.repeatOf } : {}),
    records: memory.records,
    backgroundRunId: runId,
    backgroundHeartbeatAt: updatedAt,
    progressItem: true,
  };
  if (itemBytes(item) > MAX_ITEM_BYTES) {
    // Who got it matters more than the email itself, which whoever sends it has.
    const { htmlContent: _h, textContent: _t, unsubscribeFooterHtml: _u, ...people } = item;
    item = { ...people, contentNotKept: true, textHash: o.contentHash };
    if (itemBytes(item) > MAX_ITEM_BYTES) throw new GroupEmailTooLargeError(plan.leadIds.length);
  }

  // The email in the slot goes on as this one, ends, or is set aside: never just overwritten.
  const current = open.find((p) => p.kind === 'current');
  const others = open.filter((p) => !continues.includes(p) && !plan.ends.includes(p) && p.kind !== 'legacy');
  const nobodyOwed = others.filter((p) => p.batch.skippedLeadIds.length === 0);
  const waiting = others.filter((p) => !nobodyOwed.includes(p));
  const ends = [...plan.ends, ...nobodyOwed, ...tooManyWaiting(waiting)];
  const setAside = current && !continues.includes(current) && !ends.includes(current) ? current : null;

  // Whoever is only known from a dead run or an old record is written down before that is replaced.
  for (const p of [...continues, ...ends, ...(setAside ? [setAside] : [])]) for (const r of p.unrecorded) await saveRecord(listId, r, 5);

  const progress: Progress = { runId, nextIndex: 0, sentCount: 0, failedBits: '', uncertainBits: '', heartbeatAt: new Date().toISOString() };
  await transact(listId, [
    put(item, slot ? { ConditionExpression: 'updatedAt = :u', ExpressionAttributeValues: { ':u': slot } } : { ConditionExpression: 'attribute_not_exists(configId)' }),
    put({ userId: partition, configId: PROGRESS_ID, ...progress }, current?.progress ? progressUnchanged(current.progress) : {}),
    ...[...continues, ...ends].filter((p) => p !== current).map((p) => remove(p.key, unchanged(p))),
    ...ends.map((p) => put(endMarker(listId, p.batch, memoryOf([p]), updatedAt))),
    ...(setAside ? [put(waitingItem(setAside, partition, updatedAt))] : []),
  ], 5);
  return { listId, runId, contentHash: o.contentHash, leadIds: plan.leadIds, heldLeadIds: plan.heldLeadIds, item, afterOutage: continues.some((p) => p.batch.stopReason === 'provider_unreachable') };
}

function waitingItem(p: PendingGroupEmail, partition: string, updatedAt: string) {
  const { listId: _l, uncertainSoFar: _u, backgroundRunId: _r, backgroundHeartbeatAt: _h, ...batch } = p.batch;
  return { ...batch, ...memoryOf([p]), ...(p.repeatOf ? { repeatOf: p.repeatOf } : {}), ...(batch.contentNotKept ? { textHash: p.contentHash } : {}), userId: partition, configId: waitingId(batch.createdAt), updatedAt };
}

export interface GroupEmailRunState {
  /** Leads before this index were attempted (or are being, for the last one). */
  nextIndex: number;
  sentCount: number;
  /** Indexes that were certainly not sent. */
  failed: ReadonlySet<number>;
  /** Indexes that may have been sent. */
  uncertain: ReadonlySet<number>;
}

/** Counts the leads before `nextIndex` as attempted. Called BEFORE the send, so a crash never leads to a second email. False: this run lost the list. */
export async function markGroupEmailAttempted(claim: GroupEmailClaim, p: GroupEmailRunState & { pausedUntil?: string }): Promise<boolean> {
  try {
    await withRetry(() => client().update({
      TableName: CONFIGS_TABLE,
      Key: { userId: claim.item.userId, configId: PROGRESS_ID },
      UpdateExpression: 'SET nextIndex = :n, sentCount = :s, failedBits = :f, uncertainBits = :m, heartbeatAt = :h, pausedUntil = :p',
      ConditionExpression: 'runId = :r AND nextIndex <= :n', // a delayed copy of an earlier write must not move it back
      ExpressionAttributeValues: { ':n': p.nextIndex, ':s': p.sentCount, ':f': encodeBits(p.failed), ':m': encodeBits(p.uncertain), ':h': new Date().toISOString(), ':p': p.pausedUntil ?? '', ':r': claim.runId },
    }).promise());
    return true;
  } catch (err) {
    if (isConditionFailure(err)) return false;
    throw err;
  }
}

const idleSlot = (partition: string, updatedAt: string) => ({ userId: partition, configId: CURRENT_ID, idle: true, updatedAt });

/**
 * Ends a run: first saves who was emailed, then keeps the email with `owedLeadIds`, or ends it when nobody is owed. If that cannot be saved, the record
 * stays as a dead run's, which still knows who was emailed, and the next send or dismissal saves it. Never throws.
 */
export async function finishGroupEmail(claim: GroupEmailClaim, r: GroupEmailRunState & { owedLeadIds: string[]; stopReason?: string }): Promise<void> {
  const { listId, item, runId } = claim;
  const ownRun = (attribute: 'backgroundRunId' | 'runId') => ({ ConditionExpression: `${attribute} = :r`, ExpressionAttributeValues: { ':r': runId } });
  try {
    const now = strictlyAfter(item.updatedAt);
    const record: SentRecord = { id: recordId(claim.contentHash, runId), at: now, sent: '', maybe: '' };
    for (let i = 0; i < r.nextIndex; i++) if (!r.failed.has(i)) record[r.uncertain.has(i) ? 'maybe' : 'sent'] += addressKeyAt(item.addressKeys!, i);
    const reachedAnybody = !!(record.sent || record.maybe);
    if (reachedAnybody) await saveRecord(listId, record);

    const { heldLeadIds: _held, addressKeys: _keys, backgroundRunId: _r, backgroundHeartbeatAt: _h, progressItem: _p, ...kept } = item;
    const uncertainLeadIds = [...(item.uncertainLeadIds ?? []), ...[...r.uncertain].map((i) => claim.leadIds[i])];
    const batch = {
      ...kept,
      skippedLeadIds: r.owedLeadIds,
      sentSoFar: item.sentSoFar + r.sentCount,
      ...(uncertainLeadIds.length > 0 ? { uncertainLeadIds } : {}),
      records: [...(item.records ?? []), ...(reachedAnybody ? [record.id] : [])],
      updatedAt: now,
      ...(r.stopReason ? { stopReason: r.stopReason } : {}),
    };
    await transact(listId, [
      ...(r.owedLeadIds.length > 0
        ? [put(batch, ownRun('backgroundRunId'))]
        : [put(idleSlot(item.userId, batch.updatedAt), ownRun('backgroundRunId')), put(endMarker(listId, batch, { records: batch.records }, now))]),
      remove({ userId: item.userId, configId: PROGRESS_ID }, ownRun('runId')),
    ]);
  } catch (err) {
    console.error('[group-email] could not save the end of a send; its record stays until the next one:', { listId, runId, error: (err as Error)?.message });
    return;
  }
  await forgetEndedLongAgo(listId);
}

/** Ends an unfinished email without sending the rest. Who already got it stays remembered. PendingBatchConflictError: it was resumed meanwhile. */
export async function dismissPendingGroupEmail(listId: string, p: PendingGroupEmail): Promise<void> {
  for (const r of p.unrecorded) await saveRecord(listId, r, 5);
  const now = strictlyAfter(p.batch.updatedAt);
  await transact(listId, [
    p.kind === 'current' ? put(idleSlot(p.key.userId, now), unchanged(p)) : remove(p.key, unchanged(p)),
    ...(p.progress ? [remove({ userId: p.key.userId, configId: PROGRESS_ID }, progressUnchanged(p.progress))] : []),
    put(endMarker(listId, p.batch, memoryOf([p]), now)),
  ], 5);
  await forgetEndedLongAgo(listId);
}

/** Deletes emails that ended over 24 hours ago, with their records, unless an older email is still unfinished: a resume of that one needs them. */
async function forgetEndedLongAgo(listId: string): Promise<void> {
  try {
    const old: EndMarker[] = (await client().query({
      TableName: CONFIGS_TABLE,
      KeyConditionExpression: 'userId = :partition AND configId BETWEEN :from AND :to',
      ExpressionAttributeValues: { ':partition': partitionOf(listId), ':from': ENDED, ':to': `${ENDED}${new Date(Date.now() - REPEAT_WINDOW_MS - 60 * 60 * 1000).toISOString()}` }, // an hour's margin for a request reading them now
      Limit: 10,
    }).promise()).Items as EndMarker[] ?? [];
    if (old.length === 0) return;
    const { open } = await loadOpenGroupEmails(listId, []);
    for (const m of old) {
      if (open.some((p) => p.batch.createdAt < m.endedAt)) continue;
      for (const configId of [m.configId, ...(m.records ?? [])]) await client().delete({ TableName: CONFIGS_TABLE, Key: { userId: m.userId, configId } }).promise();
    }
  } catch (err) {
    console.warn('[group-email] could not delete what is no longer needed:', { listId, error: (err as Error)?.message });
  }
}

/** Everything about a deleted list. A send still running stops at its next progress write. */
export async function deleteGroupEmailRecords(listId: string): Promise<void> {
  const keys: Array<{ userId: string; configId: string }> = [
    ...(await queryAll({ KeyConditionExpression: 'userId = :partition', ExpressionAttributeValues: { ':partition': partitionOf(listId) }, ProjectionExpression: 'userId, configId' })),
    ...(await queryAll({ IndexName: 'ConfigIdIndex', KeyConditionExpression: 'configId = :id', ExpressionAttributeValues: { ':id': legacyId(listId) }, ProjectionExpression: 'userId, configId' })),
  ];
  for (const { userId, configId } of keys) await withRetry(() => client().delete({ TableName: CONFIGS_TABLE, Key: { userId, configId } }).promise(), 5);
}
