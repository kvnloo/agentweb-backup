/**
 * Call list export: the readers and writers it uses, behind one interface (CallListDeps) so the service is tested without a database.
 *
 * Tables read (none written but the history row and the files):
 *  - AW-SequenceEnrollments: by sequence (`sequenceId-status-index`) and by owner (`userId-nextSendAt-index`; `nextSendAt` is kept on exit), paged to the end.
 *    `listEnrollmentsForSequence` in dripSequenceDb reads one page only (1 MB), so it is not used here. Claim rows (`claim#...`) share the table: dropped.
 *  - AW-SentMessages (sentMessageShadow.ts): HASH `orgId` (the org id, or `USER#<userId>` for a user with no org). Email rows only, few attributes.
 *  - AW-SmartleadPushRuns: the export history, one row per export under `call-list-export#<userId>` (the outreach store's precedent). The row carries none of
 *    the attributes that table's indexes are keyed on (listId, ownerId, kind, createdAt, active, leaseUntil), so it stays out of them; it expires after a year.
 */
import AWS from 'aws-sdk';
import crypto from 'crypto';
import { dripSequenceDb } from '../dripSequenceDb';
import { crmDb, userDb } from '../db';
import { canDestructiveCrmList } from '../crmAccessControl';
import { activeStopsOf } from '../outreachStop';
import { uploadFileToS3WithPath, generatePresignedUrl } from '../../utils/s3Utils';
import { decideStorageAccess } from '../storageAccessPolicy';
import { SMARTLEAD_PUSH_RUNS_TABLE } from '../smartleadPushRunDb';

const TABLE_PREFIX = process.env.NODE_ENV === 'development' ? 'Dev-' : '';
const ENROLLMENTS_TABLE = `${TABLE_PREFIX}AW-SequenceEnrollments`;
const sentMessagesTable = () => process.env.SENT_MESSAGES_TABLE || `${TABLE_PREFIX}AW-SentMessages`;
const HISTORY_TTL_DAYS = 365;
const DOWNLOAD_LINK_SECONDS = 3600;

export interface Page<T> { items: T[]; next?: unknown }

export interface CallListHistoryEntry {
  exportId: string;
  exportedAt: string;
  exportedBy: string;
  source: { type: 'sequence'; sequenceId: string; name: string } | { type: 'lists'; listIds: string[]; names: string[] };
  callListCount: number;
  doNotContactCount: number;
  files: Array<{ kind: 'call_list' | 'do_not_contact'; key: string; filename: string; rows: number }>;
}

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
  /** Writes a private file; returns its key, or null when it could not be written. */
  upload(content: Buffer, filename: string, folder: string): Promise<string | null>;
  /** A short-lived download link for the caller's own key, or null when the storage policy refuses it. */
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
          pk: historyPk(entry.exportedBy), sk: `${entry.exportedAt}#${entry.exportId}`,
          exportId: entry.exportId, exportedAt: entry.exportedAt, exportedBy: entry.exportedBy, source: entry.source,
          callListCount: entry.callListCount, doNotContactCount: entry.doNotContactCount, files: entry.files,
          ttl: Math.floor(Date.now() / 1000) + HISTORY_TTL_DAYS * 86400,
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
