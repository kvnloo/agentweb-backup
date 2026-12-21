/**
 * Call list export, the database readers: enrollments are paged and claim rows dropped, the sent-email ledger is read by partition with email rows only,
 * and the history row lives under the caller's own key with none of the attributes the shared table's indexes are keyed on.
 */
jest.mock('../services/db', () => ({ crmDb: {}, userDb: {} }));
jest.mock('../services/dripSequenceDb', () => ({ dripSequenceDb: {} }));
jest.mock('../services/crmAccessControl', () => ({ canDestructiveCrmList: jest.fn() }));
jest.mock('../services/outreachStop', () => ({ activeStopsOf: jest.fn() }));
jest.mock('../services/storageAccessPolicy', () => ({ decideStorageAccess: jest.fn() }));
jest.mock('../utils/s3Utils', () => ({ uploadFileToS3WithPath: jest.fn(), generatePresignedUrl: jest.fn(() => 'https://signed') }));
jest.mock('../services/smartleadPushRunDb', () => ({ SMARTLEAD_PUSH_RUNS_TABLE: 'AW-SmartleadPushRuns' }));

import { defaultCallListDeps, setCallListDbClient } from '../services/callListExport/callListSources';
import { decideStorageAccess } from '../services/storageAccessPolicy';
import { generatePresignedUrl } from '../utils/s3Utils';

const query = jest.fn();
const put = jest.fn();
setCallListDbClient({ query: (p: any) => ({ promise: () => query(p) }), put: (p: any) => ({ promise: () => put(p) }) } as any);

beforeEach(() => { query.mockReset(); put.mockReset(); });

it('owner enrollments: by owner index, claim rows and other owners dropped, next page key returned', async () => {
  query.mockResolvedValue({ Items: [{ enrollmentId: 'e1', userId: 'u1' }, { enrollmentId: 'claim#x', userId: 'u1' }, { enrollmentId: 'e2', userId: 'u2' }], LastEvaluatedKey: { k: 1 } });
  const page = await defaultCallListDeps().pageOwnerEnrollments('u1', { k: 0 });
  expect(query.mock.calls[0][0]).toMatchObject({ IndexName: 'userId-nextSendAt-index', ExpressionAttributeValues: { ':uid': 'u1' }, ExclusiveStartKey: { k: 0 } });
  expect(page).toEqual({ items: [{ enrollmentId: 'e1', userId: 'u1' }], next: { k: 1 } });
});

it('sequence enrollments: by sequence index', async () => {
  query.mockResolvedValue({ Items: [{ enrollmentId: 'e1', sequenceId: 's1' }, { enrollmentId: 'e9', sequenceId: 'other' }] });
  const page = await defaultCallListDeps().pageSequenceEnrollments('s1');
  expect(query.mock.calls[0][0]).toMatchObject({ IndexName: 'sequenceId-status-index', ExpressionAttributeValues: { ':sid': 's1' } });
  expect(page.items).toHaveLength(1);
});

it('ledger: one partition, email rows only, few attributes', async () => {
  query.mockResolvedValue({ Items: [] });
  await defaultCallListDeps().pageSentMessages('org-1');
  expect(query.mock.calls[0][0]).toMatchObject({
    KeyConditionExpression: '#o = :p', FilterExpression: '#c = :email', ExpressionAttributeValues: { ':p': 'org-1', ':email': 'email' },
  });
});

it('history row: the caller\'s own pk, a TTL, and none of the indexed attributes', async () => {
  put.mockResolvedValue({});
  await defaultCallListDeps().saveHistory({
    exportId: 'x', exportedAt: '2026-12-21T00:00:00.000Z', exportedBy: 'u1', source: { type: 'lists', listIds: ['L1'], names: ['A'] },
    callListCount: 1, doNotContactCount: 0, files: [{ kind: 'call_list', key: 'users/u1/exports/call-lists/x/a.csv', filename: 'a.csv', rows: 1 }],
  });
  const item = put.mock.calls[0][0].Item;
  expect(item.pk).toBe('call-list-export#u1');
  expect(item.sk).toBe('2026-12-21T00:00:00.000Z#x');
  expect(typeof item.ttl).toBe('number');
  for (const indexed of ['listId', 'ownerId', 'kind', 'createdAt', 'active', 'leaseUntil']) expect(item).not.toHaveProperty(indexed);
});

it('history read: only rows of the caller, expired rows skipped', async () => {
  query.mockResolvedValue({ Items: [
    { exportId: 'a', exportedBy: 'u1', ttl: Math.floor(Date.now() / 1000) + 100 },
    { exportId: 'b', exportedBy: 'u1', ttl: 1 },
    { exportId: 'c', exportedBy: 'someone-else' },
  ] });
  const rows = await defaultCallListDeps().listHistory('u1');
  expect(query.mock.calls[0][0]).toMatchObject({ ExpressionAttributeValues: { ':pk': 'call-list-export#u1' }, ScanIndexForward: false });
  expect(rows.map((r) => r.exportId)).toEqual(['a']);
});

it('download link: asks the storage policy first, signs as an attachment only when allowed', async () => {
  (decideStorageAccess as jest.Mock).mockResolvedValueOnce({ allow: false, reason: 'not_owner', shape: 'users/*/other' });
  expect(await defaultCallListDeps().downloadLink('u2', 'users/u1/exports/call-lists/x/a.csv', 'a.csv')).toBeNull();
  (decideStorageAccess as jest.Mock).mockResolvedValueOnce({ allow: true });
  expect(await defaultCallListDeps().downloadLink('u1', 'users/u1/exports/call-lists/x/a.csv', 'Ünï "x".csv')).toBe('https://signed');
  expect(generatePresignedUrl).toHaveBeenCalledWith('users/u1/exports/call-lists/x/a.csv', undefined, 3600, 'attachment; filename="_n___x_.csv"');
});
