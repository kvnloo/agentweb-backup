jest.mock('../services/settingsService', () => ({ settingsService: { getSettingConsistent: jest.fn() } }));
import { settingsService } from '../services/settingsService';
jest.mock('../services/db', () => ({ userDb: { getUserByIdConsistent: jest.fn() }, orgDb: { getOrgById: jest.fn() } }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsWithOwnerIncludingOrgShared: jest.fn(), getAccountWithOwnerConsistent: jest.fn() }));
jest.mock('../services/paidAdsDashboard/providers', () => ({ readAccount: jest.fn() }));
import { userDb, orgDb } from '../services/db';
import * as connections from '../services/connectedAccountsDb';
import { readAccount } from '../services/paidAdsDashboard/providers';
import { dashboardAccess, dashboardReport } from '../services/paidAdsDashboard/service';
const viewer = 'viewer';
let user: any, org: any, account: any, source: any;
let revision = 0;
const request = () => ({ user: { userId: viewer } } as any);
const query = { range: '7', channel: 'google' };
beforeEach(() => {
  jest.resetAllMocks();
  jest.useFakeTimers({ now: new Date('2026-12-17T12:00:00Z') });
  (settingsService.getSettingConsistent as jest.Mock).mockResolvedValue({ settingValue: JSON.stringify([{ name: 'Pilot', allowedPages: ['/paid-social'] }]) });
  user = { subscriptionType: 'Pilot', userId: viewer, orgId: 'synthetic', orgRole: 'owner', allowedPages: ['/paid-social'] };
  org = { orgId: 'synthetic', ownerUserId: viewer, paidAdsDashboardEnabled: true };
  source = { subscriptionType: 'Pilot', userId: 'owner', orgId: 'synthetic' };
  account = { platform: 'google_ads', account_id: '123', userId: 'owner', sharedWithOrg: true,
    updated_at: String(++revision), config: { customer_id: '123', currency: 'USD', timezone: 'America/Los_Angeles' } };
  (userDb.getUserByIdConsistent as jest.Mock).mockImplementation(async id => id === viewer ? user : source);
  (orgDb.getOrgById as jest.Mock).mockImplementation(async () => org);
  (connections.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockImplementation(async () => [account]);
  (connections.getAccountWithOwnerConsistent as jest.Mock).mockImplementation(async () => ({ account, owner: account.userId === viewer ? user : source }));
  (readAccount as jest.Mock).mockResolvedValue({ status: 'complete', accountId: '123', currency: 'USD', timezone: 'America/Los_Angeles', startDate: '2026-12-10', endDate: '2026-12-16', asOf: '2026-12-17T12:00:00Z', campaigns: [], creatives: [], totals: {} });
});
afterEach(() => jest.useRealTimers());
test('fresh flag and membership govern both endpoints, including warm cache', async () => {
  expect(await dashboardAccess(request())).toEqual({ allowed: true });
  await dashboardReport(request(), query);
  org.paidAdsDashboardEnabled = false;
  expect(await dashboardAccess(request())).toEqual({ allowed: false });
  await expect(dashboardReport(request(), query)).rejects.toMatchObject({ code: 'forbidden' });
  expect(readAccount).toHaveBeenCalledTimes(1);
  expect(orgDb.getOrgById).toHaveBeenCalledWith('synthetic', undefined, true);
});
test.each([undefined, false, 'true', 1])('dark unless boolean true: %s', async flag => {
  org.paidAdsDashboardEnabled = flag;
  expect(await dashboardAccess(request())).toEqual({ allowed: false });
  expect(connections.getAccountsWithOwnerIncludingOrgShared).not.toHaveBeenCalled();
});
test.each(['member', 'invalid'])('global admin has no role bypass: %s', async role => {
  user.orgRole = role; org.ownerUserId = 'different'; user.isAdmin = true;
  expect(await dashboardAccess(request())).toEqual({ allowed: false });
});
test.each(['owner', 'admin'])('org %s allowed', async role => {
  user.orgRole = role; org.ownerUserId = 'different';
  expect(await dashboardAccess(request())).toEqual({ allowed: true });
});
test('missing membership and page access deny', async () => {
  user.allowedPages = [];
  expect(await dashboardAccess(request())).toEqual({ allowed: false });
  user.allowedPages = ['*']; user.orgId = undefined;
  expect(await dashboardAccess(request())).toEqual({ allowed: false });
});
test('production is xCures only, dev synthetic uses the same flag', async () => {
  const env = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    expect(await dashboardAccess(request())).toEqual({ allowed: false });
    user.orgId = org.orgId = '3583d005-434b-449f-901d-1b250452d19d';
    expect(await dashboardAccess(request())).toEqual({ allowed: true });
  } finally { process.env.NODE_ENV = env; }
});
test.each(['isSelfCall', 'isOutsideAgentCall', 'restrictionProfile', 'delegateInfo'])('portal only: %s', async key => {
  await expect(dashboardAccess({ ...request(), [key]: true })).rejects.toMatchObject({ code: 'forbidden' });
});
test('unauthenticated is rejected', async () => {
  await expect(dashboardAccess({} as any)).rejects.toMatchObject({ code: 'unauthenticated' });
});
test.each([{ range: '1', channel: 'google' }, { ...query, account: 'other' }, { ...query, orgId: 'other' }, { ...query, range: ['7'] }, { ...query, channel: 'google&x=1' }, {}])('reject forged query %j', async q => {
  await expect(dashboardReport(request(), q)).rejects.toMatchObject({ code: 'invalid_query' });
  expect(readAccount).not.toHaveBeenCalled();
});
test.each(['unshare', 'cross-org', 'disconnect'])('revocation invalidates warm cache: %s', async kind => {
  await dashboardReport(request(), query);
  if (kind === 'unshare') account.sharedWithOrg = false;
  if (kind === 'cross-org') source.orgId = 'other';
  if (kind === 'disconnect') (connections.getAccountWithOwnerConsistent as jest.Mock).mockResolvedValue(null);
  expect((await dashboardReport(request(), query)).accounts).toEqual([]);
  expect(readAccount).toHaveBeenCalledTimes(1);
});
test('success cached, revised connection and viewer are partitioned', async () => {
  await dashboardReport(request(), query); await dashboardReport(request(), query);
  expect(readAccount).toHaveBeenCalledTimes(1);
  account.updated_at += 'new'; await dashboardReport(request(), query);
  expect(readAccount).toHaveBeenCalledTimes(2);
});
test('partial failures stay local and never cached', async () => {
  (readAccount as jest.Mock).mockRejectedValue(new Error('secret-provider-payload'));
  const result = await dashboardReport(request(), query);
  expect(result.status).toBe('partial');
  expect(JSON.stringify(result)).not.toContain('secret-provider-payload');
  await dashboardReport(request(), query);
  expect(readAccount).toHaveBeenCalledTimes(2);
});
test('channels are independent', async () => {
  expect((await dashboardReport(request(), { ...query, channel: 'meta' })).status).toBe('not_connected');
  expect(readAccount).not.toHaveBeenCalled();
});
test.each(['missing', 'unshared', 'cross-org'])('discovered connection %s at first reload leaves surviving reports partial', async kind => {
  const lost = { ...account, account_id: '456' };
  (connections.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([lost, account]);
  (connections.getAccountWithOwnerConsistent as jest.Mock).mockImplementation(async id => id === '123'
    ? { account, owner: source }
    : kind === 'missing' ? null : { account: { ...lost, sharedWithOrg: kind !== 'unshared' }, owner: { ...source, orgId: kind === 'cross-org' ? 'other' : source.orgId } });
  const result = await dashboardReport(request(), query);
  expect(result.accounts).toEqual([expect.objectContaining({ accountId: '123', status: 'complete' })]);
  expect(result.status).toBe('partial');
  expect(readAccount).toHaveBeenCalledTimes(1);
});
test('losing every discovered connection is partial, distinct from empty discovery', async () => {
  (connections.getAccountWithOwnerConsistent as jest.Mock).mockResolvedValue(null);
  expect(await dashboardReport(request(), query)).toMatchObject({ status: 'partial', accounts: [] });
  (connections.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([]);
  expect(await dashboardReport(request(), query)).toMatchObject({ status: 'not_connected', accounts: [] });
  expect(readAccount).not.toHaveBeenCalled();
});

test('effective tier page denial and malformed settings fail closed even with stored wildcard', async () => {
  user.allowedPages = ['*'];
  (settingsService.getSettingConsistent as jest.Mock).mockResolvedValue({ settingValue: JSON.stringify([{ name: 'Pilot', allowedPages: ['/seo'] }]) });
  expect(await dashboardAccess(request())).toEqual({ allowed: false });
  (settingsService.getSettingConsistent as jest.Mock).mockResolvedValue({ settingValue: '{broken' });
  expect(await dashboardAccess(request())).toEqual({ allowed: false });
});
test('deactivated viewer denied', async () => {
  user.isActive = false;
  expect(await dashboardAccess(request())).toEqual({ allowed: false });
});
test('revocation during provider work suppresses that account', async () => {
  (readAccount as jest.Mock).mockImplementation(async () => {
    account.sharedWithOrg = false;
    return { status: 'complete', accountId: '123', timezone: 'UTC', startDate: '2026-12-10', endDate: '2026-12-16' };
  });
  expect((await dashboardReport(request(), query)).accounts).toEqual([]);
});
test('multiple StackAdapt connections fail closed without selecting first', async () => {
  account.platform = 'stackadapt';
  (connections.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([account, { ...account, account_id: 'other' }]);
  (connections.getAccountWithOwnerConsistent as jest.Mock).mockImplementation(async id => ({ account: { ...account, account_id: id }, owner: source }));
  const result = await dashboardReport(request(), { ...query, channel: 'stackadapt' });
  expect(result.status).toBe('partial'); expect(result.accounts[0].error).toBe('ambiguous');
  expect(readAccount).not.toHaveBeenCalled();
});
test('one account error preserves another account and currency', async () => {
  (connections.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([account, { ...account, account_id: '456' }]);
  (connections.getAccountWithOwnerConsistent as jest.Mock).mockImplementation(async id => ({ account: { ...account, account_id: id }, owner: source }));
  (readAccount as jest.Mock).mockRejectedValueOnce(new Error('secret')).mockResolvedValueOnce({ status: 'complete', accountId: '456', currency: 'EUR', timezone: 'UTC' });
  const result = await dashboardReport(request(), query);
  expect(result.status).toBe('partial');
  expect(result.accounts).toEqual([expect.objectContaining({ accountId: '123', status: 'error' }), expect.objectContaining({ accountId: '456', currency: 'EUR', status: 'complete' })]);
});
test('viewer and org switches never reuse another principal cache', async () => {
  await dashboardReport(request(), query);
  const oldUser = user;
  user = { ...user, userId: 'next' }; org.ownerUserId = 'next';
  (userDb.getUserByIdConsistent as jest.Mock).mockImplementation(async id => id === 'next' ? user : id === viewer ? oldUser : source);
  await dashboardReport({ user: { userId: 'next' } } as any, query);
  expect(readAccount).toHaveBeenCalledTimes(2);
  user.orgId = org.orgId = source.orgId = 'next-org';
  await dashboardReport({ user: { userId: 'next' } } as any, query);
  expect(readAccount).toHaveBeenCalledTimes(3);
});
test('own private account allowed; stale sharing discovery is never enough', async () => {
  account.userId = viewer; account.sharedWithOrg = false;
  expect((await dashboardReport(request(), query)).accounts).toHaveLength(1);
  account.userId = 'owner';
  expect((await dashboardReport(request(), query)).accounts).toHaveLength(0);
});
test('cache expires at fifteen minutes and local midnight', async () => {
  jest.useFakeTimers({ now: new Date('2026-12-17T07:55:00Z') });
  try {
    (readAccount as jest.Mock).mockResolvedValue({ status: 'complete', accountId: '123', timezone: 'America/Los_Angeles', startDate: '2026-12-09', endDate: '2026-12-15' });
    await dashboardReport(request(), query); await dashboardReport(request(), query);
    expect(readAccount).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(6 * 60000);
    await dashboardReport(request(), query);
    expect(readAccount).toHaveBeenCalledTimes(2);
    (readAccount as jest.Mock).mockResolvedValue({ status: 'complete', accountId: '123', timezone: 'America/Los_Angeles', startDate: '2026-12-10', endDate: '2026-12-16' });
    await dashboardReport(request(), query);
    await jest.advanceTimersByTimeAsync(15 * 60000);
    await dashboardReport(request(), query);
    expect(readAccount).toHaveBeenCalledTimes(4);
  } finally { jest.useRealTimers(); }
});
test('an earlier cached account is suppressed if revoked while a later account loads', async () => {
  await dashboardReport(request(), query);
  const second = { ...account, account_id: '456' };
  (connections.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([account, second]);
  (connections.getAccountWithOwnerConsistent as jest.Mock).mockImplementation(async id => ({ account: id === '123' ? account : second, owner: source }));
  (readAccount as jest.Mock).mockImplementation(async () => {
    account.sharedWithOrg = false;
    return { status: 'complete', accountId: '456', timezone: 'UTC' };
  });
  const result = await dashboardReport(request(), query);
  expect(result.accounts.map((a: any) => a.accountId)).toEqual(['456']);
  expect(result.status).toBe('partial');
});
test.each(['revision', 'config', 'reconnect'])('final connection %s change suppresses an earlier cached report', async kind => {
  await dashboardReport(request(), query);
  const second = { ...account, account_id: '456' };
  (connections.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockImplementation(async () => [account, second]);
  (connections.getAccountWithOwnerConsistent as jest.Mock).mockImplementation(async id => ({ account: id === '123' ? account : second, owner: source }));
  (readAccount as jest.Mock).mockImplementation(async (_channel, selected) => {
    if (selected.account_id === '456') {
      // Mutate in place as well: comparison must retain a digest, not a live reference.
      if (kind === 'revision') account.updated_at += '-revised';
      if (kind === 'config') account.config.login_customer_id = '999';
      if (kind === 'reconnect') account.config.access_token = 'replacement-fixture-token';
    }
    return { status: 'complete', accountId: selected.account_id, timezone: 'UTC', startDate: '2026-12-10', endDate: '2026-12-16' };
  });
  const result = await dashboardReport(request(), query);
  expect(result.accounts.map((a: any) => a.accountId)).toEqual(['456']);
  expect(result.status).toBe('partial');
  expect(readAccount).toHaveBeenCalledTimes(2);
  await dashboardReport(request(), query);
  expect((readAccount as jest.Mock).mock.calls.some(([, selected], i) => i > 1 && selected.account_id === '123')).toBe(true);
});
test('normal token refresh during a fresh report still delivers the result', async () => {
  const result = (readAccount as jest.Mock).getMockImplementation()!;
  (readAccount as jest.Mock).mockImplementation(async (...args) => {
    account = { ...account, updated_at: account.updated_at + '-refresh', config: {
      ...account.config, access_token: 'refreshed-fixture-token', refresh_token: 'rotated-fixture-token', token_expires_at: Date.now() + 3600000,
    } };
    return result(...args);
  });
  const response = await dashboardReport(request(), query);
  expect(response.status).toBe('complete');
  expect(response.accounts).toHaveLength(1);
});
test('StackAdapt absent usable token returns channel not_connected', async () => {
  const { DashboardError } = await import('../services/paidAdsDashboard/metrics');
  account.platform = 'stackadapt';
  (readAccount as jest.Mock).mockRejectedValue(new DashboardError('not_connected'));
  const result = await dashboardReport(request(), { ...query, channel: 'stackadapt' });
  expect(result.status).toBe('not_connected'); expect(result.accounts).toEqual([]);
});

test('process cache is bounded to 200 complete account reports', async () => {
  (userDb.getUserByIdConsistent as jest.Mock).mockImplementation(async id => id === user.userId ? user : source);
  for (let n = 0; n < 201; n++) {
    user.userId = org.ownerUserId = `viewer-${n}`;
    await dashboardReport({ user: { userId: user.userId } } as any, query);
  }
  expect(readAccount).toHaveBeenCalledTimes(201);
  user.userId = org.ownerUserId = 'viewer-0';
  await dashboardReport({ user: { userId: user.userId } } as any, query);
  expect(readAccount).toHaveBeenCalledTimes(202);
});
// ENG-3414 review fixes: one request budget, access checked at start and end only, bounded discovery.
const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...account, account_id: `${1000 + i}`, config: { ...account.config, customer_id: `${1000 + i}` } }));
const wire = (list: any[]) => {
  (connections.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue(list);
  (connections.getAccountWithOwnerConsistent as jest.Mock).mockImplementation(async (id: string) => ({ account: list.find(a => a.account_id === id) ?? { ...account, account_id: id }, owner: source }));
};
test('request budget: accounts that cannot start in time come back as timeout and the report is partial', async () => {
  wire(many(3));
  (readAccount as jest.Mock).mockImplementationOnce(async () => {
    jest.setSystemTime(Date.now() + 46_000);
    return { status: 'complete', accountId: '1000', currency: 'USD', timezone: 'UTC', startDate: '2026-12-10', endDate: '2026-12-16' };
  });
  const result = await dashboardReport(request(), query);
  expect(readAccount).toHaveBeenCalledTimes(1);
  expect((readAccount as jest.Mock).mock.calls[0][5]).toBe(45_000);
  expect(result.status).toBe('partial');
  expect(result.accounts.map((a: any) => a.error ?? a.status)).toEqual(['complete', 'timeout', 'timeout']);
});
test('a later account gets only what is left of the budget', async () => {
  wire(many(2));
  (readAccount as jest.Mock).mockImplementation(async (_c: any, a: any) => {
    jest.setSystemTime(Date.now() + 10_000);
    return { status: 'complete', accountId: a.account_id, currency: 'USD', timezone: 'UTC', startDate: '2026-12-10', endDate: '2026-12-16' };
  });
  await dashboardReport(request(), query);
  expect((readAccount as jest.Mock).mock.calls.map(c => c[5])).toEqual([45_000, 35_000]);
});
test('access is re-read at the start and end of a report, not once per account', async () => {
  wire(many(3));
  await dashboardReport(request(), query);
  expect(orgDb.getOrgById).toHaveBeenCalledTimes(2);
});
test('removal during reporting is still caught by the final access check', async () => {
  wire(many(2));
  (readAccount as jest.Mock).mockImplementationOnce(async () => { org.paidAdsDashboardEnabled = false; return { status: 'complete', accountId: '1000', currency: 'USD', timezone: 'UTC', startDate: '2026-12-10', endDate: '2026-12-16' }; });
  await expect(dashboardReport(request(), query)).rejects.toMatchObject({ code: 'forbidden' });
});
test('discovery stops after one connection past the cap and the report says truncated', async () => {
  wire(many(200));
  const result = await dashboardReport(request(), query);
  expect(result.truncated).toBe(true);
  expect(result.accounts).toHaveLength(20);
  expect((connections.getAccountWithOwnerConsistent as jest.Mock).mock.calls.length).toBeLessThan(100);
});
