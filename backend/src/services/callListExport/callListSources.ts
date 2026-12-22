/**
 * Call list export: the readers and writers it uses, behind one interface (CallListDeps) so the service is tested without a database.
 *
 * Tables read (none written but the history row and the files):
 *  - AW-SequenceEnrollments: by sequence (`sequenceId-status-index`) and by owner (`userId-nextSendAt-index`; `nextSendAt` is kept on exit), paged to the end.
 *    `listEnrollmentsForSequence` in dripSequenceDb reads one page only (1 MB), so it is not used here. Claim rows (`claim#...`) share the table: dropped.
 *  - AW-SentMessages (sentMessageShadow.ts): HASH `orgId` (the org id, or `USER#<userId>` for a user with no org). Email rows only, few attributes.
 *  - AW-SmartleadPushRuns: the export history, one row per export under `call-list-export#<userId>` (the outreach store's precedent), and one deletion
 *    booking per export under `call-list-export-expiry#<YYYY-MM-DD>` (the day its files are due to be deleted). Neither carries the attributes that table's
 *    indexes are keyed on (listId, ownerId, kind, createdAt, active, leaseUntil), so they stay out of them.
 *
 * Retention: the files hold names, emails and phone numbers, so they are deleted EXPORT_RETENTION_DAYS (90) after the export. The booking, with the exact
 * keys of the files, is written before any file; sweepExpiredCallListExports (a server job, every 6 hours) deletes those keys (no bucket listing), then the
 * history row, then the booking. A booking that fails is retried on each pass for 30 days, and logged at error level (tag EXPIRY_FAILED / EXPIRY_OVERDUE)
 * so it is seen. No bucket lifecycle rule is needed (or changed).
 *
 * Note: a signed download link expires after an hour, but the bucket also serves an object by its plain URL (a platform-wide setting), so a link with its
 * query string removed keeps working while the file exists. The 90-day deletion is the real bound on how long a file can be fetched.
 *
 * One export at a time per caller: a claim in AW-Settings (`call-list-export-claim#<userId>`) with a 15-minute lease, taken over once it has lapsed.
 */
import AWS from 'aws-sdk';
import crypto from 'crypto';
import { dripSequenceDb } from '../dripSequenceDb';
import { crmDb, userDb } from '../db';
import { canDestructiveCrmList } from '../crmAccessControl';
import { activeStopsOf } from '../outreachStop';
import { uploadFileToS3WithPath, generatePresignedUrl, sanitizeS3Filename } from '../../utils/s3Utils';
import { settingsService } from '../settingsService';
import { decideStorageAccess } from '../storageAccessPolicy';
import { SMARTLEAD_PUSH_RUNS_TABLE } from '../smartleadPushRunDb';
import { leadAddressVerdicts } from '../contactGuard';
import { EXPORT_RETENTION_DAYS } from './callListModel';

const TABLE_PREFIX = process.env.NODE_ENV === 'development' ? 'Dev-' : '';
const ENROLLMENTS_TABLE = `${TABLE_PREFIX}AW-SequenceEnrollments`;
const sentMessagesTable = () => process.env.SENT_MESSAGES_TABLE || `${TABLE_PREFIX}AW-SentMessages`;
const DOWNLOAD_LINK_SECONDS = 3600;
/** A booking stays this long past its day, so a failed deletion is retried on later passes. */
const EXPIRY_RETRY_DAYS = 30;

export interface Page<T> { items: T[]; next?: unknown }

export interface CallListHistoryEntry {
  exportId: string;
  exportedAt: string;
  exportedBy: string;
  /** When the files are deleted. */
  expiresAt?: string;
  source: { type: 'sequences'; sequenceIds: string[]; names: string[] } | { type: 'lists'; listIds: string[]; names: string[] };
  callListCount: number;
  doNotContactCount: number;
  files: Array<{ kind: 'call_list' | 'do_not_contact'; key: string; filename: string; rows: number }>;
}

export interface ExpiryBooking { userId: string; exportId: string; exportedAt: string; folder: string; expiresAt: string; keys: string[] }

export interface CallListDeps {
  getSequence(sequenceId: string): Promise<any | null>;
  listSequences(userId: string): Promise<any[]>;
  pageSequenceEnrollments(sequenceId: string, start?: unknown): Promise<Page<any>>;
  pageOwnerEnrollments(userId: string, start?: unknown): Promise<Page<any>>;
  getLeadList(listId: string): Promise<any | null>;
  canEditList(userId: string, list: any): Promise<boolean>;
  pageListLeads(listId: string, start?: unknown): Promise<Page<any>>;
  batchGetLeads(listId: string, leadIds: string[]): Promise<any[]>;
  getUserOrgId(userId: string): Promise<string | undefined>;
  pageSentMessages(partition: string, start?: unknown): Promise<Page<any>>;
  /** Reply stops in force, by lower-cased address. Throws when it cannot be read. */
  activeStops(ownerIds: string[], emails: string[]): Promise<Map<string, { at?: string; kind: string }>>;
  /** The account-wide do-not-contact check (contactGuard.leadAddressVerdicts), by lower-cased address; the first id is the caller. Throws when it cannot finish. */
  addressVerdicts(userIds: string[], emails: string[]): Promise<Map<string, { blocked: boolean; optedOut: boolean; unsure: boolean }>>;
  /** Books the deletion of an export's files on its expiry day (writing it again replaces it). Throws when it cannot be written (then nothing is exported). */
  scheduleExpiry(booking: ExpiryBooking): Promise<void>;
  /** The key a file of this name gets in this folder (the storage's own naming rule). */
  fileKey(folder: string, filename: string): string;
  /** Claims the caller's one export slot; returns its release, or null when an export of theirs is already running. Throws when it cannot tell. */
  claimExport(userId: string): Promise<(() => Promise<void>) | null>;
  /** Writes a private file; returns its key, or null when it could not be written. */
  upload(content: Buffer, filename: string, folder: string): Promise<string | null>;
  /** A signed download link (1 hour) for the caller's own key, or null when the storage policy refuses it. The plain URL also works while the file exists (see the header). */
  downloadLink(callerId: string, key: string, filename: string): Promise<string | null>;
  saveHistory(entry: CallListHistoryEntry): Promise<void>;
  listHistory(userId: string): Promise<CallListHistoryEntry[]>;
  now(): number;
  randomId(): string;
}

let client: AWS.DynamoDB.DocumentClient | undefined;
const db = () => (client ??= new AWS.DynamoDB.DocumentClient());
/** Tests only. */
export function setCallListDbClient(c: AWS.DynamoDB.DocumentClient | undefined): void { client = c; }

const withoutClaims = (items: any[] | undefined) => (items ?? []).filter((r) => !String(r?.enrollmentId ?? '').startsWith('claim#'));
const historyPk = (userId: string) => `call-list-export#${userId}`;
const historySk = (exportedAt: string, exportId: string) => `${exportedAt}#${exportId}`;
const expiryPk = (day: string) => `call-list-export-expiry#${day}`;
const epochSeconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);
/** The only folders the sweep will ever empty: one export's own folder in one user's call-list exports. */
const EXPORT_FOLDER = /^users\/[^/]+\/exports\/call-lists\/[0-9]+-[0-9a-f]+$/;
/** An export holds the caller's one slot at most this long (an export ends well within the request time limit). */
const CLAIM_LEASE_MS = 15 * 60 * 1000;
const CLAIM_DESCRIPTION = 'Call list export in progress (one at a time per user)';
const claimName = (userId: string) => `call-list-export-claim#${userId}`;
/** A due booking still not done after this long is logged as overdue at error level. */
const OVERDUE_MS = 2 * 86_400_000;

export function defaultCallListDeps(): CallListDeps {
  return {
    getSequence: (id) => dripSequenceDb.getSequence(id),
    listSequences: (userId) => dripSequenceDb.listSequences(userId),
    async pageSequenceEnrollments(sequenceId, start) {
      const page: any = await db().query({
        TableName: ENROLLMENTS_TABLE, IndexName: 'sequenceId-status-index',
        KeyConditionExpression: 'sequenceId = :sid', ExpressionAttributeValues: { ':sid': sequenceId },
        ...(start ? { ExclusiveStartKey: start as any } : {}),
      }).promise();
      return { items: withoutClaims(page.Items).filter((r) => r.sequenceId === sequenceId), next: page.LastEvaluatedKey };
    },
    async pageOwnerEnrollments(userId, start) {
      const page: any = await db().query({
        TableName: ENROLLMENTS_TABLE, IndexName: 'userId-nextSendAt-index',
        KeyConditionExpression: 'userId = :uid', ExpressionAttributeValues: { ':uid': userId },
        ...(start ? { ExclusiveStartKey: start as any } : {}),
      }).promise();
      return { items: withoutClaims(page.Items).filter((r) => r.userId === userId), next: page.LastEvaluatedKey };
    },
    getLeadList: (listId) => crmDb.getLeadListById(listId),
    canEditList: (userId, list) => canDestructiveCrmList(userId, list),
    async pageListLeads(listId, start) {
      const page = await crmDb.getLeadsByListId(listId, 200, start);
      return { items: page.items, next: page.lastEvaluatedKey ?? undefined };
    },
    batchGetLeads: (listId, ids) => crmDb.batchGetLeads(listId, ids),
    async getUserOrgId(userId) {
      const user: any = await userDb.getUserById(userId);
      return typeof user?.orgId === 'string' && user.orgId ? user.orgId : undefined;
    },
    async pageSentMessages(partition, start) {
      const page: any = await db().query({
        TableName: sentMessagesTable(),
        KeyConditionExpression: '#o = :p', FilterExpression: '#c = :email',
        ProjectionExpression: '#r, #s, #i, #u, #c',
        ExpressionAttributeNames: { '#o': 'orgId', '#c': 'channel', '#r': 'recipients', '#s': 'sentAt', '#i': 'providerId', '#u': 'userId' },
        ExpressionAttributeValues: { ':p': partition, ':email': 'email' },
        ...(start ? { ExclusiveStartKey: start as any } : {}),
      }).promise();
      return { items: page.Items ?? [], next: page.LastEvaluatedKey };
    },
    async activeStops(ownerIds, emails) {
      const rows = await activeStopsOf(ownerIds, emails);
      const out = new Map<string, { at?: string; kind: string }>();
      for (const [address, row] of rows) out.set(address, { at: row.at, kind: row.kind });
      return out;
    },
    addressVerdicts: (userIds, emails) => leadAddressVerdicts(userIds, emails),
    async scheduleExpiry(b) {
      await db().put({
        TableName: SMARTLEAD_PUSH_RUNS_TABLE,
        Item: {
          pk: expiryPk(b.expiresAt.slice(0, 10)), sk: `${b.userId}#${b.exportId}`,
          userId: b.userId, exportId: b.exportId, folder: b.folder, keys: b.keys, historySk: historySk(b.exportedAt, b.exportId), expiresAt: b.expiresAt,
          ttl: epochSeconds(b.expiresAt) + EXPIRY_RETRY_DAYS * 86400,
        },
      }).promise();
    },
    fileKey: (folder, filename) => `${folder.replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/')}/${sanitizeS3Filename(filename)}`,
    async claimExport(userId) {
      const name = claimName(userId);
      const token = crypto.randomBytes(12).toString('hex');
      const value = `${token}|${Date.now() + CLAIM_LEASE_MS}`;
      const ttl = Math.floor((Date.now() + CLAIM_LEASE_MS) / 1000) + 3600;
      if (!(await settingsService.setSettingIfAbsent(name, value, CLAIM_DESCRIPTION, userId, ttl))) {
        // A claim is there. Take it over only once its lease has lapsed (TTL deletion lags by hours): a crashed export must not lock the caller out.
        const held = await settingsService.getSettingConsistent(name);
        const until = Number(String(held?.settingValue ?? '').split('|')[1]);
        if (held && Number.isFinite(until) && until > Date.now()) return null;
        try {
          if (held) await settingsService.setSettingIfValueMatches(name, value, String(held.settingValue), CLAIM_DESCRIPTION, userId, ttl);
          else if (!(await settingsService.setSettingIfAbsent(name, value, CLAIM_DESCRIPTION, userId, ttl))) return null;
        } catch (err: any) {
          if (err?.code === 'ConditionalCheckFailedException') return null; // another request took it first
          throw err;
        }
      }
      return () => settingsService.deleteSettingIfValueMatches(name, value).catch((err: any) => {
        if (err?.code !== 'ConditionalCheckFailedException') throw err; // already lapsed and taken over: nothing of ours to release
      });
    },
    async upload(content, filename, folder) {
      const result = await uploadFileToS3WithPath(content, filename, 'text/csv; charset=utf-8', folder);
      return result.success && result.key ? result.key : null;
    },
    async downloadLink(callerId, key, filename) {
      const decision = await decideStorageAccess({ userId: callerId, isRealAdmin: false }, key, 'read');
      if (!decision.allow) return null;
      const safeName = filename.replace(/[^A-Za-z0-9._-]/g, '_');
      return generatePresignedUrl(key, undefined, DOWNLOAD_LINK_SECONDS, `attachment; filename="${safeName}"`);
    },
    async saveHistory(entry) {
      await db().put({
        TableName: SMARTLEAD_PUSH_RUNS_TABLE,
        Item: {
          pk: historyPk(entry.exportedBy), sk: historySk(entry.exportedAt, entry.exportId),
          exportId: entry.exportId, exportedAt: entry.exportedAt, exportedBy: entry.exportedBy, source: entry.source,
          callListCount: entry.callListCount, doNotContactCount: entry.doNotContactCount, files: entry.files,
          ...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
          // The sweep deletes the row with the files; the TTL is the backstop.
          ttl: entry.expiresAt ? epochSeconds(entry.expiresAt) : Math.floor(Date.now() / 1000) + EXPORT_RETENTION_DAYS * 86400,
        },
      }).promise();
    },
    async listHistory(userId) {
      const out: CallListHistoryEntry[] = [];
      let start: any;
      let pages = 0;
      const nowS = Math.floor(Date.now() / 1000);
      do {
        const page: any = await db().query({
          TableName: SMARTLEAD_PUSH_RUNS_TABLE, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': historyPk(userId) },
          ScanIndexForward: false, Limit: 100, ...(start ? { ExclusiveStartKey: start } : {}),
        }).promise();
        for (const item of page.Items ?? []) {
          if (typeof item.ttl === 'number' && item.ttl <= nowS) continue; // TTL deletion lags
          if (item.exportedBy !== userId) continue;
          out.push(item as CallListHistoryEntry);
        }
        start = page.LastEvaluatedKey;
        pages++;
      } while (start && pages < 3);
      return out;
    },
    now: () => Date.now(),
    randomId: () => crypto.randomBytes(16).toString('hex'),
  };
}

// ─── Retention: deleting expired exports ─────────────────────────────────────

export interface ExpirySweepDeps {
  queryBookings(pk: string, start?: unknown): Promise<Page<any>>;
  deleteKey(key: string): Promise<void>;
  deleteItem(pk: string, sk: string): Promise<void>;
  now(): number;
}

let s3Client: AWS.S3 | undefined;
const s3 = () => (s3Client ??= new AWS.S3({ region: process.env.AWS_REGION || 'us-west-2' }));
const bucket = () => process.env.AWS_S3_BUCKET || 'agentweb-user-files';

export function defaultExpirySweepDeps(): ExpirySweepDeps {
  return {
    async queryBookings(pk, start) {
      const page: any = await db().query({
        TableName: SMARTLEAD_PUSH_RUNS_TABLE, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk }, Limit: 100,
        ...(start ? { ExclusiveStartKey: start as any } : {}),
      }).promise();
      return { items: page.Items ?? [], next: page.LastEvaluatedKey };
    },
    async deleteKey(key) { await s3().deleteObject({ Bucket: bucket(), Key: key }).promise(); },
    async deleteItem(pk, sk) { await db().delete({ TableName: SMARTLEAD_PUSH_RUNS_TABLE, Key: { pk, sk } }).promise(); },
    now: () => Date.now(),
  };
}

/**
 * Deletes the files of every export whose day has come (looking back EXPIRY_RETRY_DAYS, so a pass that failed is retried), then its history row, then the
 * booking. Only the keys the booking holds are deleted, each checked to lie in the export's own call-list folder; a booking that fails that check is never
 * acted on. Failures and overdue bookings are logged at error level with a stable tag. Returns what it did.
 */
export async function sweepExpiredCallListExports(deps: ExpirySweepDeps = defaultExpirySweepDeps()): Promise<{ exports: number; files: number; failed: number }> {
  const result = { exports: 0, files: 0, failed: 0 };
  const now = deps.now();
  for (let back = EXPIRY_RETRY_DAYS; back >= 0; back--) {
    const day = new Date(now - back * 86_400_000).toISOString().slice(0, 10);
    const pk = expiryPk(day);
    let start: unknown;
    let pages = 0;
    do {
      const page = await deps.queryBookings(pk, start);
      for (const b of page.items) {
        try {
          if (typeof b?.expiresAt !== 'string' || Date.parse(b.expiresAt) > now) continue; // later today
          const folder = typeof b?.folder === 'string' ? b.folder : '';
          const userId = typeof b?.userId === 'string' ? b.userId : '';
          const keys: unknown[] = Array.isArray(b?.keys) ? b.keys : [];
          const overdue = now - Date.parse(b.expiresAt) > OVERDUE_MS;
          if (overdue) console.error('[callListExport][EXPIRY_OVERDUE] export files past their deletion date are still booked:', String(b?.sk ?? ''), b.expiresAt);
          if (!EXPORT_FOLDER.test(folder) || !folder.startsWith(`users/${userId}/exports/call-lists/`) || keys.length === 0
            || keys.some((k) => typeof k !== 'string' || !k.startsWith(`${folder}/`) || k.slice(folder.length + 1).includes('/'))) {
            console.error('[callListExport][EXPIRY_FAILED] booking with an unexpected folder or keys, not acted on:', String(b?.sk ?? ''));
            result.failed++;
            continue;
          }
          for (const key of keys as string[]) { await deps.deleteKey(key); result.files++; }
          if (typeof b.historySk === 'string') await deps.deleteItem(historyPk(userId), b.historySk);
          await deps.deleteItem(pk, String(b.sk));
          result.exports++;
        } catch (err) {
          result.failed++;
          console.error('[callListExport][EXPIRY_FAILED] deleting an expired export failed, retried next pass:', String(b?.sk ?? ''), (err as Error)?.name ?? 'error');
        }
      }
      start = page.next;
      pages++;
    } while (start && pages < 50);
  }
  return result;
}
