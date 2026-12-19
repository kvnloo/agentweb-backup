/**
 * ENG-3192 item 1 — the weekly Zoma email reports X Ads numbers (spend, impressions, clicks and
 * conversions per day over both weeks) instead of "connected, not in this email yet".
 * Mock-only: no X, Secrets Manager, Dynamo or mail.
 */
jest.mock('../services/connectedAccountsDb', () => ({
  createAccount: jest.fn().mockResolvedValue({}),
  getAccountsByUserId: jest.fn().mockResolvedValue([]),
  getAccountsByUserIdIncludingOrgShared: jest.fn().mockResolvedValue([]),
}));
jest.mock('../services/journeyMilestones', () => ({ zomaMilestone: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn(), getUserByIdConsistent: jest.fn(), updateUser: jest.fn() } }));
jest.mock('../services/stripeService', () => ({ stripeService: {} }));
const mockRequest = jest.fn();
const mockListAll = jest.fn();
jest.mock('../services/xAdsClient', () => ({
  ...jest.requireActual('../services/xAdsClient'),
  xAdsRequest: (...a: any[]) => mockRequest(...a),
  xAdsListAll: (...a: any[]) => mockListAll(...a),
}));
const mockAppCredentials = jest.fn();
jest.mock('../utils/secretsManager', () => ({
  ...jest.requireActual('../utils/secretsManager'),
  getXAdsCredentials: (...a: any[]) => mockAppCredentials(...a),
}));
const mockDecrypt = jest.fn();
jest.mock('../utils/crypto', () => ({
  ...jest.requireActual('../utils/crypto'),
  decryptPassword: (...a: any[]) => mockDecrypt(...a),
}));

import { adsWindows, defaultZomaWeeklyReportDeps, weeklyReportEmail, xAdsDailyRows, xAdsTopCampaigns } from '../mcp/zomaWeeklyReport';
import { XAdsApiError } from '../services/xAdsClient';
import type { McpUserUsage } from '../services/mcpUsageEventsService';

const accounts = jest.requireMock('../services/connectedAccountsDb');
// Report week 2026-11-16..22, the week before 2026-11-09..15.
const WIN = adsWindows(Date.UTC(2026, 10, 23, 16, 0, 0));
const RANGE = { start: '2026-11-16T16:00:00.000Z', end: '2026-11-23T16:00:00.000Z' };
const usage: McpUserUsage = { start: RANGE.start, end: RANGE.end, toolCalls: 9, writes: { total: 0, confirmed: 0, mismatch: 0, unconfirmed: 0 }, recentWrites: [] } as any;
const NO_ACCOUNT = 'No ad account is connected to Zoma yet';

const xAccount = (id: string, extra: any = {}) => ({
  platform: 'x_ads', account_id: id, account_name: `X ${id}`, userId: 'u1',
  config: { ad_account_id: id, access_token: `enc-token-${id}`, access_token_secret: `enc-secret-${id}`, currency: 'usd', ...extra },
});
/** One entity's stats row, as X returns it. */
const entity = (id: string, metrics: any) => ({ id, id_data: [{ segment: null, metrics }] });
const days = (n: number, value: number | null) => Array.from({ length: n }, () => value);
/** An account answer for a window of `n` days: `spendMicro` per day, 100 impressions, 2 clicks, 1 purchase. */
const accountBody = (id: string, n: number, spendMicro: number) => ({
  data: [entity(id, {
    billed_charge_local_micro: days(n, spendMicro), impressions: days(n, 100), clicks: days(n, 2),
    conversion_purchases: { metric: days(n, 1), order_quantity: days(n, 9) },
    conversion_site_visits: { metric: days(n, 50) },
  })],
});
const read = (opts: { final?: boolean } = {}) => defaultZomaWeeklyReportDeps.getAdsWeeks('u1', WIN, { final: false, ...opts });
const statsCalls = (entityName: string) => mockRequest.mock.calls.map((c) => c[0]).filter((o) => o.query?.entity === entityName);

beforeEach(() => {
  accounts.getAccountsByUserIdIncludingOrgShared.mockReset();
  mockRequest.mockReset();
  mockListAll.mockReset().mockResolvedValue([]);
  mockAppCredentials.mockReset().mockResolvedValue({ consumerKey: 'ck', consumerSecret: 'cs' });
  mockDecrypt.mockReset().mockImplementation((v: string) => ({ password: `plain:${v}`, userId: 'u1' }));
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('xAdsDailyRows', () => {
  it('maps each window series to its dates; spend is micros; null days are zero; site visits are not conversions', () => {
    const rows = xAdsDailyRows([{
      start: '2026-11-21', end: '2026-11-23',
      body: { data: [entity('abc', {
        billed_charge_local_micro: [1_500_000, null], impressions: [200, null], clicks: [4, null],
        conversion_purchases: { metric: [1, null] }, conversion_sign_ups: { metric: [2, null] },
        conversion_downloads: { metric: null }, conversion_custom: { metric: [3, 1] }, conversion_site_visits: { metric: [40, 40] },
      })] },
    }]);
    expect(rows).toEqual([
      { date: '2026-11-21', spend: 1.5, impressions: 200, clicks: 4, conversions: 6 },
      { date: '2026-11-22', spend: 0, impressions: 0, clicks: 0, conversions: 1 },
    ]);
  });

  it('a malformed body or entity yields no rows instead of throwing', () => {
    expect(xAdsDailyRows([{ start: '2026-11-21', end: '2026-11-23', body: { data: 'nope' } }, { start: '2026-11-21', end: '2026-11-22', body: { data: [{ id: 'abc' }, null, { id: 'x', id_data: 'bad' }] } }, { start: '2026-11-21', end: '2026-11-22', body: null }])).toEqual([]);
  });
});

describe('xAdsTopCampaigns', () => {
  const camp = (id: string, micro: number | null, purchases = 0) => entity(id, { billed_charge_local_micro: [micro], conversion_purchases: { metric: [purchases] } });

  it('adds the windows per campaign, ranks by spend, top three, with resolved names', () => {
    const top = xAdsTopCampaigns(
      [{ data: [camp('c1', 5_000_000, 1), camp('c2', 20_000_000), camp('c3', null), camp('c4', 9_000_000)] }, { data: [camp('c2', 5_000_000, 2), camp('c5', 1_000_000)] }],
      [{ id: 'c1', name: 'Retarget' }, { id: 'c2', name: ' Launch ' }, { id: 'c5', name: 'Brand' }],
    );
    expect(top).toEqual([
      { name: 'Launch', spend: 25, conversions: 2 },
      { name: 'Campaign c4', spend: 9, conversions: 0 },
      { name: 'Retarget', spend: 5, conversions: 1 },
    ]);
  });
});

describe('getAdsWeeks: X Ads', () => {
  it('reads both weeks in windows X accepts, with the decrypted token pair, and totals the report week', async () => {
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc')]);
    // 14 days in 6-day windows: 6 + 6 + 2.
    mockRequest.mockImplementation(async (o: any) => {
      const n = (Date.parse(o.query.end_time) - Date.parse(o.query.start_time)) / 86_400_000;
      return accountBody('abc', n, 2_000_000);
    });
    const [week] = await read();
    const account = statsCalls('ACCOUNT');
    expect(account.map((o) => [o.query.start_time, o.query.end_time])).toEqual([['2026-11-09', '2026-11-15'], ['2026-11-15', '2026-11-21'], ['2026-11-21', '2026-11-23']]);
    expect(account[0]).toMatchObject({
      path: '/stats/accounts/abc',
      credentials: { consumerKey: 'ck', consumerSecret: 'cs', token: 'plain:enc-token-abc', tokenSecret: 'plain:enc-secret-abc' },
      query: { entity_ids: ['abc'], granularity: 'DAY', placement: 'ALL_ON_TWITTER', metric_groups: ['ENGAGEMENT', 'BILLING', 'WEB_CONVERSION'] },
    });
    expect(week).toMatchObject({
      platform: 'x_ads', status: 'delivered',
      ads: { currency: 'USD', spend: 14, impressions: 700, clicks: 14, conversions: 7, conversionEvent: null, roas: null, previous: { spend: 14, impressions: 700, clicks: 14, conversions: 7 } },
    });
    expect((week as any).ads.daily).toHaveLength(7);
    expect((week as any).ads.daily[0]).toEqual({ date: '2026-11-16', spend: 2, conversions: 1 });
  });

  it('no spend and no impressions in the report week is "no delivery", and the campaign read is skipped', async () => {
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc')]);
    mockRequest.mockResolvedValue({ data: [entity('abc', { billed_charge_local_micro: null, impressions: null, clicks: null })] });
    expect(await read()).toEqual([{ platform: 'x_ads', status: 'no_delivery' }]);
    expect(mockListAll).not.toHaveBeenCalled();
  });

  it('adds the top campaigns over the report week only', async () => {
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc')]);
    mockListAll.mockResolvedValue([{ id: 'c1', name: 'Launch' }, { id: 'c2', name: 'Retarget' }]);
    mockRequest.mockImplementation(async (o: any) => {
      if (o.query.entity === 'CAMPAIGN') return { data: [entity('c1', { billed_charge_local_micro: [3_000_000], conversion_sign_ups: { metric: [1] } }), entity('c2', { billed_charge_local_micro: [1_000_000] })] };
      return accountBody('abc', (Date.parse(o.query.end_time) - Date.parse(o.query.start_time)) / 86_400_000, 2_000_000);
    });
    const [week] = await read();
    const campaign = statsCalls('CAMPAIGN');
    expect(campaign.map((o) => [o.query.start_time, o.query.end_time, o.query.granularity, o.query.entity_ids])).toEqual([
      ['2026-11-16', '2026-11-22', 'TOTAL', ['c1', 'c2']], ['2026-11-22', '2026-11-23', 'TOTAL', ['c1', 'c2']],
    ]);
    expect((week as any).ads.topCampaigns).toEqual([{ name: 'Launch', spend: 6, conversions: 2 }, { name: 'Retarget', spend: 2, conversions: 0 }]);
  });

  it('a failed campaign breakdown, or too many campaigns to rank fully, still sends the X numbers', async () => {
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc')]);
    mockRequest.mockImplementation(async (o: any) => accountBody('abc', (Date.parse(o.query.end_time) - Date.parse(o.query.start_time)) / 86_400_000, 2_000_000));
    mockListAll.mockRejectedValue(new XAdsApiError('X Ads API 503: down', 503));
    expect((await read())[0]).toMatchObject({ status: 'delivered', ads: { spend: 14, topCampaigns: [] } });

    mockListAll.mockResolvedValue(Array.from({ length: 41 }, (_, i) => ({ id: `c${i}`, name: `C ${i}` })));
    mockRequest.mockClear();
    expect((await read())[0]).toMatchObject({ status: 'delivered', ads: { spend: 14, topCampaigns: [] } });
    expect(statsCalls('CAMPAIGN')).toHaveLength(0);
  });

  it('a 401/403 is "could not read" (permanent); a 5xx or no response is retried next tick until the final one', async () => {
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc')]);
    for (const status of [401, 403]) {
      // X's own text must not decide permanence: this one says nothing about auth.
      mockRequest.mockRejectedValue(new XAdsApiError(`X Ads API ${status}: something`, status));
      expect(await read()).toEqual([{ platform: 'x_ads', status: 'unreadable' }]);
    }
    for (const status of [500, 503, 429, 0]) {
      // ...and this one mentions permission, but the status is transient.
      mockRequest.mockRejectedValue(new XAdsApiError(`X Ads API ${status}: permission service unavailable, reconnect later`, status));
      await expect(read()).rejects.toThrow(new RegExp(`X Ads stats failed: HTTP ${status}$`));
    }
    expect(await read({ final: true })).toEqual([{ platform: 'x_ads', status: 'unreadable' }]);
  });

  it('a stored token that cannot be decrypted is "could not read" and never calls X', async () => {
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc')]);
    mockDecrypt.mockImplementation(() => { throw new Error('bad ciphertext'); });
    expect(await read()).toEqual([{ platform: 'x_ads', status: 'unreadable' }]);
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('an X account flagged needs_reconnect is "could not read" without a call', async () => {
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc', { needs_reconnect: true })]);
    expect(await read()).toEqual([{ platform: 'x_ads', status: 'unreadable' }]);
    expect(mockRequest).not.toHaveBeenCalled();
  });
});

describe('the email', () => {
  it('shows an X Ads section with its numbers, and no "not in this email yet" line', () => {
    const daily = ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22'].map((date) => ({ date, spend: 2, conversions: 1 }));
    const e = weeklyReportEmail({
      usage, range: RANGE, unsubscribeUrl: 'https://api.test/u?t=abc',
      platforms: [{ platform: 'x_ads', status: 'delivered', ads: { currency: 'USD', spend: 14, impressions: 700, clicks: 14, conversions: 7, roas: null, conversionEvent: null, daily, topCampaigns: [{ name: 'Launch', spend: 6, conversions: 2 }] } }],
    });
    expect(e.text).toContain('X Ads');
    expect(e.html).toContain('X Ads');
    expect(e.text).toContain('Launch');
    expect(`${e.text}${e.html}`).not.toContain('not in this weekly email yet');
    expect(e.text).not.toContain(NO_ACCOUNT);
  });
});
