/**
 * Call list export, the database readers: enrollments are paged and claim rows dropped, the sent-email ledger is read by partition with email rows only,
 * and the history row lives under the caller's own key with none of the attributes the shared table's indexes are keyed on.
 */
jest.mock('../services/db', () => ({ crmDb: {}, userDb: {} }));
jest.mock('../services/dripSequenceDb', () => ({ dripSequenceDb: {} }));
jest.mock('../services/crmAccessControl', () => ({ canDestructiveCrmList: jest.fn() }));
jest.mock('../services/outreachStop', () => ({ activeStopsOf: jest.fn() }));
jest.mock('../services/storageAccessPolicy', () => ({ decideStorageAccess: jest.fn() }));
jest.mock('../utils/s3Utils', () => ({ uploadFileToS3WithPath: jest.fn(), generatePresignedUrl: jest.fn(() => 'https://signed'), sanitizeS3Filename: (f: string) => f.replace(/[^a-zA-Z0-9.-]/g, '_') }));
const mockSettings = { setSettingIfAbsent: jest.fn(), getSettingConsistent: jest.fn(), setSettingIfValueMatches: jest.fn(), deleteSettingIfValueMatches: jest.fn() };
jest.mock('../services/settingsService', () => ({ settingsService: mockSettings }));
jest.mock('../services/smartleadPushRunDb', () => ({ SMARTLEAD_PUSH_RUNS_TABLE: 'AW-SmartleadPushRuns' }));
jest.mock('../services/contactGuard', () => ({ leadAddressVerdicts: jest.fn() }));

import { defaultCallListDeps, setCallListDbClient, sweepExpiredCallListExports, type ExpirySweepDeps } from '../services/callListExport/callListSources';
import { leadAddressVerdicts } from '../services/contactGuard';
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
    exportId: 'x', exportedAt: '2026-12-21T00:00:00.000Z', exportedBy: 'u1', expiresAt: '2027-03-21T00:00:00.000Z', source: { type: 'lists', listIds: ['L1'], names: ['A'] },
    callListCount: 1, doNotContactCount: 0, files: [{ kind: 'call_list', key: 'users/u1/exports/call-lists/x/a.csv', filename: 'a.csv', rows: 1 }],
  });
  const item = put.mock.calls[0][0].Item;
  expect(item.pk).toBe('call-list-export#u1');
  expect(item.sk).toBe('2026-12-21T00:00:00.000Z#x');
  expect(item.ttl).toBe(Date.parse('2027-03-21T00:00:00.000Z') / 1000); // gone with its files, 90 days on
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

it('the do-not-contact check is contactGuard.leadAddressVerdicts, as asked', async () => {
  const answer = new Map([['a@x.io', { blocked: true, optedOut: true, unsure: false, trust: 'unvalidated' }]]);
  (leadAddressVerdicts as jest.Mock).mockResolvedValueOnce(answer);
  expect(await defaultCallListDeps().addressVerdicts(['u1', 'u2'], ['a@x.io'])).toBe(answer);
  expect(leadAddressVerdicts).toHaveBeenCalledWith(['u1', 'u2'], ['a@x.io']);
});

it('expiry booking: under the day it is due, naming the folder and the history row, with none of the indexed attributes', async () => {
  put.mockResolvedValue({});
  const keys = ['users/u1/exports/call-lists/17-ab/a_call_list.csv'];
  await defaultCallListDeps().scheduleExpiry({ userId: 'u1', exportId: '17-ab', exportedAt: '2026-12-21T10:00:00.000Z', folder: 'users/u1/exports/call-lists/17-ab', expiresAt: '2027-03-21T10:00:00.000Z', keys });
  const item = put.mock.calls[0][0].Item;
  expect(item).toMatchObject({ pk: 'call-list-export-expiry#2027-03-21', sk: 'u1#17-ab', folder: 'users/u1/exports/call-lists/17-ab', keys, historySk: '2026-12-21T10:00:00.000Z#17-ab' });
  expect(item.ttl).toBeGreaterThan(Date.parse('2027-03-21T10:00:00.000Z') / 1000); // kept a while past its day, so a failed deletion is retried
  for (const indexed of ['listId', 'ownerId', 'kind', 'createdAt', 'active', 'leaseUntil']) expect(item).not.toHaveProperty(indexed);
});

describe('expiry sweep', () => {
  const NOW = Date.parse('2027-03-21T12:00:00.000Z');
  const booking = (over: Record<string, any> = {}) => ({
    pk: 'call-list-export-expiry#2027-03-21', sk: 'u1#17-ab', userId: 'u1', exportId: '17-ab', folder: 'users/u1/exports/call-lists/17-ab',
    historySk: '2026-12-21T10:00:00.000Z#17-ab', expiresAt: '2027-03-21T10:00:00.000Z',
    keys: ['users/u1/exports/call-lists/17-ab/a_call_list.csv', 'users/u1/exports/call-lists/17-ab/a_do_not_contact.csv'], ...over,
  });
  const sweepDeps = (bookings: Record<string, any[]>, over: Partial<ExpirySweepDeps> = {}) => {
    const deleted: string[] = [];
    const removed: Array<[string, string]> = [];
    const deps: ExpirySweepDeps = {
      queryBookings: async (pk) => ({ items: bookings[pk] ?? [] }),
      deleteKey: async (key) => { deleted.push(key); },
      deleteItem: async (pk, sk) => { removed.push([pk, sk]); },
      now: () => NOW,
      ...over,
    };
    return { deps, deleted, removed };
  };

  it('deletes exactly the booked files of a due export (no bucket listing), then its history row, then the booking', async () => {
    const t = sweepDeps({ 'call-list-export-expiry#2027-03-21': [booking()] });
    expect(await sweepExpiredCallListExports(t.deps)).toEqual({ exports: 1, files: 2, failed: 0 });
    expect(t.deleted).toEqual(['users/u1/exports/call-lists/17-ab/a_call_list.csv', 'users/u1/exports/call-lists/17-ab/a_do_not_contact.csv']);
    expect(t.removed).toEqual([['call-list-export#u1', '2026-12-21T10:00:00.000Z#17-ab'], ['call-list-export-expiry#2027-03-21', 'u1#17-ab']]);
  });
  it('picks up bookings missed on earlier days (a failed pass is retried), and says loudly that they are overdue', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const t = sweepDeps({ 'call-list-export-expiry#2027-03-02': [booking({ pk: 'call-list-export-expiry#2027-03-02', expiresAt: '2027-03-02T10:00:00.000Z' })] });
    expect((await sweepExpiredCallListExports(t.deps)).exports).toBe(1);
    expect(err.mock.calls.some((c) => String(c[0]).includes('[callListExport][EXPIRY_OVERDUE]'))).toBe(true);
    err.mockRestore();
  });
  it('leaves an export due later today alone', async () => {
    const t = sweepDeps({ 'call-list-export-expiry#2027-03-21': [booking({ expiresAt: '2027-03-21T18:00:00.000Z' })] });
    expect(await sweepExpiredCallListExports(t.deps)).toEqual({ exports: 0, files: 0, failed: 0 });
    expect(t.deleted).toHaveLength(0);
  });
  it.each([
    [{ folder: 'users/u1' }], [{ folder: 'users/u1/files' }], [{ folder: 'users/u2/exports/call-lists/17-ab' }], [{ folder: 'users/u1/exports/call-lists/../files' }], [{ folder: '' }],
    [{ keys: ['users/u1/files/secret.csv'] }], [{ keys: ['users/u1/exports/call-lists/17-ab/../../files/x'] }], [{ keys: ['users/u1/exports/call-lists/17-abc/x.csv'] }],
    [{ keys: [] }], [{ keys: undefined }], [{ keys: [42] }],
  ])('never deletes outside the export\'s own call-list folder (%j), and logs it at error level', async (over) => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const t = sweepDeps({ 'call-list-export-expiry#2027-03-21': [booking(over)] });
    expect((await sweepExpiredCallListExports(t.deps)).failed).toBe(1);
    expect(t.deleted).toHaveLength(0);
    expect(err.mock.calls.some((c) => String(c[0]).includes('[callListExport][EXPIRY_FAILED]'))).toBe(true);
    err.mockRestore();
  });
  it('a deletion that fails keeps the booking (retried on the next pass) and does not stop the others', async () => {
    const other = booking({ sk: 'u1#18-cd', exportId: '18-cd', folder: 'users/u1/exports/call-lists/18-cd', historySk: 'h2',
      keys: ['users/u1/exports/call-lists/18-cd/a.csv', 'users/u1/exports/call-lists/18-cd/b.csv'] });
    let first = true;
    const t = sweepDeps({ 'call-list-export-expiry#2027-03-21': [booking(), other] }, {
      deleteKey: async () => { if (first) { first = false; throw new Error('SlowDown'); } },
    });
    expect(await sweepExpiredCallListExports(t.deps)).toEqual({ exports: 1, files: 2, failed: 1 });
    expect(t.removed.map((r) => r[1])).toEqual(['h2', 'u1#18-cd']);
  });
});

describe('one export at a time per caller (claim in AW-Settings)', () => {
  beforeEach(() => { for (const f of Object.values(mockSettings)) f.mockReset(); });
  it('takes a free slot with a lease and releases only its own claim', async () => {
    mockSettings.setSettingIfAbsent.mockResolvedValue(true);
    mockSettings.deleteSettingIfValueMatches.mockResolvedValue(undefined);
    const release = await defaultCallListDeps().claimExport('u1');
    expect(release).toBeInstanceOf(Function);
    const [name, value, , by, ttl] = mockSettings.setSettingIfAbsent.mock.calls[0];
    expect(name).toBe('call-list-export-claim#u1');
    expect(by).toBe('u1');
    expect(Number(String(value).split('|')[1])).toBeGreaterThan(Date.now());
    expect(typeof ttl).toBe('number');
    await release!();
    expect(mockSettings.deleteSettingIfValueMatches).toHaveBeenCalledWith('call-list-export-claim#u1', value);
  });
  it('refuses while another export holds a live lease', async () => {
    mockSettings.setSettingIfAbsent.mockResolvedValue(false);
    mockSettings.getSettingConsistent.mockResolvedValue({ settingValue: `x|${Date.now() + 60_000}` });
    expect(await defaultCallListDeps().claimExport('u1')).toBeNull();
    expect(mockSettings.setSettingIfValueMatches).not.toHaveBeenCalled();
  });
  it('takes over a lapsed lease (a crashed export does not lock the caller out), and loses a race cleanly', async () => {
    mockSettings.setSettingIfAbsent.mockResolvedValue(false);
    mockSettings.getSettingConsistent.mockResolvedValue({ settingValue: 'old|1000' });
    mockSettings.setSettingIfValueMatches.mockResolvedValueOnce(undefined);
    expect(await defaultCallListDeps().claimExport('u1')).toBeInstanceOf(Function);
    expect(mockSettings.setSettingIfValueMatches.mock.calls[0][2]).toBe('old|1000');
    mockSettings.setSettingIfValueMatches.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'ConditionalCheckFailedException' }));
    expect(await defaultCallListDeps().claimExport('u1')).toBeNull();
  });
  it('a release after the lease was taken over is quiet', async () => {
    mockSettings.setSettingIfAbsent.mockResolvedValue(true);
    mockSettings.deleteSettingIfValueMatches.mockRejectedValue(Object.assign(new Error('x'), { code: 'ConditionalCheckFailedException' }));
    const release = await defaultCallListDeps().claimExport('u1');
    await expect(release!()).resolves.toBeUndefined();
  });
});

it('file key: the storage naming rule, under the export folder', () => {
  expect(defaultCallListDeps().fileKey('users/u1/exports/call-lists/1-ab', 'Fintech CFOs_call_list.csv')).toBe('users/u1/exports/call-lists/1-ab/Fintech_CFOs_call_list.csv');
});
