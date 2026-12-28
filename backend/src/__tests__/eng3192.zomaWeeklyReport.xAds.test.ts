/**
 * ENG-3192 item 1 — the weekly Zoma email reports X Ads numbers (spend, impressions, clicks and
 * conversions per day over both weeks) instead of "connected, not in this email yet".
 * Mock-only: no X, Secrets Manager, Dynamo or mail.
 */
jest.mock('../services/connectedAccountsDb', () => ({
  createAccount: jest.fn().mockResolvedValue({}),
  getAccountsByUserId: jest.fn().mockResolvedValue([]),
  getAccountsByUserIdIncludingOrgShared: jest.fn().mockResolvedValue([]),
  updateAccountConfig: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/journeyMilestones', () => ({ zomaMilestone: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn(), getUserByIdConsistent: jest.fn(), updateUser: jest.fn() } }));
jest.mock('../services/stripeService', () => ({ stripeService: {} }));
const mockRequest = jest.fn();
jest.mock('../services/xAdsClient', () => ({
  ...jest.requireActual('../services/xAdsClient'),
  xAdsRequest: (...a: any[]) => mockRequest(...a),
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

/** No currency: X's account list names none, so none is stored. X gives it per campaign. */
const xAccount = (id: string, extra: any = {}) => ({
  platform: 'x_ads', account_id: id, account_name: `X ${id}`, userId: 'u1',
  config: { ad_account_id: id, access_token: `enc-token-${id}`, access_token_secret: `enc-secret-${id}`, ...extra },
});
/** One entity's stats row, as X returns it. */
const entity = (id: string, metrics: any) => ({ id, id_data: [{ segment: null, metrics }] });
const days = (n: number, value: number | null) => Array.from({ length: n }, () => value);
const windowDays = (o: any) => (Date.parse(o.query.end_time) - Date.parse(o.query.start_time)) / 86_400_000;
/** One campaign's answer for a window of `n` days: `spendMicro` per day, 100 impressions, 2 clicks, 1 purchase. */
const campaignDays = (id: string, n: number, spendMicro: number) => entity(id, {
  billed_charge_local_micro: days(n, spendMicro), impressions: days(n, 100), clicks: days(n, 2),
  conversion_purchases: { metric: days(n, 1), order_quantity: days(n, 9) },
  conversion_site_visits: { metric: days(n, 50) },
});
const isCampaignList = (o: any) => String(o.path).endsWith('/campaigns');
/** A campaign with nothing in the asked placement: X answers null for every metric. */
const nothing = (id: string) => entity(id, { billed_charge_local_micro: null, impressions: null, clicks: null, conversion_purchases: null });
const PLACEMENTS = ['ALL_ON_TWITTER', 'SPOTLIGHT', 'TREND'];
/**
 * X answering for an account with these campaigns (id -> spend micros per day). Every stats call returns the ids
 * it was asked for; a campaign has numbers only in the placement it served in (ALL_ON_TWITTER unless said).
 */
const xAnswers = (campaigns: Array<{ id: string; name?: string; micro: number; placement?: string; currency?: string | null }>) => async (o: any) => {
  if (isCampaignList(o)) return { data: campaigns.map(({ id, name, currency = 'USD' }) => ({ id, name, currency })), next_cursor: null };
  return {
    data: (o.query.entity_ids as string[]).map((id) => {
      const c = campaigns.find((x) => x.id === id)!;
      return (c.placement ?? 'ALL_ON_TWITTER') === o.query.placement ? campaignDays(id, windowDays(o), c.micro) : nothing(id);
    }),
  };
};
const read = (opts: { final?: boolean } = {}) => defaultZomaWeeklyReportDeps.getAdsWeeks('u1', WIN, { final: false, ...opts });
const requests = () => mockRequest.mock.calls.map((c) => c[0]);
const statsCalls = () => requests().filter((o) => !isCampaignList(o));

beforeEach(() => {
  accounts.getAccountsByUserIdIncludingOrgShared.mockReset();
  accounts.updateAccountConfig.mockReset().mockResolvedValue(undefined);
  mockRequest.mockReset();
  mockAppCredentials.mockReset().mockResolvedValue({ consumerKey: 'ck', consumerSecret: 'cs' });
  mockDecrypt.mockReset().mockImplementation((v: string) => ({ password: `plain:${v}`, userId: 'u1' }));
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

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
  it('adds the report week per campaign across windows, ranks by spend, top three, with resolved names', () => {
    const camp = (id: string, micro: Array<number | null>, purchases: number[] = []) => entity(id, { billed_charge_local_micro: micro, conversion_purchases: { metric: purchases } });
    const top = xAdsTopCampaigns(
      [
        // 2026-11-15 is the week before: its 99 must not count.
        { start: '2026-11-15', end: '2026-11-17', body: { data: [camp('c1', [99_000_000, 5_000_000], [9, 1]), camp('c2', [null, 20_000_000]), camp('c3', [null, null]), camp('c4', [0, 9_000_000])] } },
        { start: '2026-11-17', end: '2026-11-18', body: { data: [camp('c2', [5_000_000], [2]), camp('c5', [1_000_000])] } },
      ],
      [{ id: 'c1', name: 'Retarget' }, { id: 'c2', name: ' Launch ' }, { id: 'c5', name: 'Brand' }],
      '2026-11-16', '2026-11-22',
    );
    expect(top).toEqual([
      { name: 'Launch', spend: 25, conversions: 2 },
      { name: 'Campaign c4', spend: 9, conversions: 0 },
      { name: 'Retarget', spend: 5, conversions: 1 },
    ]);
  });
});

describe('getAdsWeeks: X Ads', () => {
  it('reads every campaign per day over both weeks, in windows X accepts, and adds them into the account numbers', async () => {
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc')]);
    mockRequest.mockImplementation(xAnswers([{ id: 'c1', name: 'Launch', micro: 1_500_000 }, { id: 'c2', name: 'Retarget', micro: 500_000 }]));
    const [week] = await read();
    expect(requests()[0]).toMatchObject({
      path: '/accounts/abc/campaigns', query: { with_deleted: true },
      credentials: { consumerKey: 'ck', consumerSecret: 'cs', token: 'plain:enc-token-abc', tokenSecret: 'plain:enc-secret-abc' },
    });
    // 14 days in 6-day windows: 6 + 6 + 2. X takes one placement a request, so each window is asked three times.
    const asked = [['2026-11-09', '2026-11-15'], ['2026-11-15', '2026-11-21'], ['2026-11-21', '2026-11-23']];
    expect(statsCalls().map((o) => [o.query.start_time, o.query.end_time, o.query.placement]))
      .toEqual(asked.flatMap(([start, end]) => PLACEMENTS.map((placement) => [start, end, placement])));
    // Spend, clicks and web conversions exist on CAMPAIGN, not on ACCOUNT: the account is never the stats entity.
    for (const o of statsCalls()) {
      expect(o).toMatchObject({
        path: '/stats/accounts/abc',
        query: { entity: 'CAMPAIGN', entity_ids: ['c1', 'c2'], granularity: 'DAY', metric_groups: ['ENGAGEMENT', 'BILLING', 'WEB_CONVERSION'] },
      });
    }
    expect(week).toMatchObject({
      platform: 'x_ads', status: 'delivered',
      ads: { currency: 'USD', spend: 14, impressions: 1400, clicks: 28, conversions: 14, conversionEvent: null, roas: null, previous: { spend: 14, impressions: 1400, clicks: 28, conversions: 14 } },
    });
    expect((week as any).ads.daily).toHaveLength(7);
    expect((week as any).ads.daily[0]).toEqual({ date: '2026-11-16', spend: 2, conversions: 2 });
    expect((week as any).ads.topCampaigns).toEqual([{ name: 'Launch', spend: 10.5, conversions: 7 }, { name: 'Retarget', spend: 3.5, conversions: 7 }]);
  });

  it('an account with more than 20 campaigns is read in batches of 20, and every batch counts in the totals', async () => {
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc')]);
    const campaigns = Array.from({ length: 45 }, (_, i) => ({ id: `c${i}`, name: `C ${i}`, micro: 1_000_000 }));
    mockRequest.mockImplementation(xAnswers(campaigns));
    const [week] = await read();
    expect(statsCalls().map((o) => o.query.entity_ids.length)).toEqual([...Array(18).fill(20), ...Array(9).fill(5)]);
    expect(new Set(statsCalls().flatMap((o) => o.query.entity_ids)).size).toBe(45);
    expect(week).toMatchObject({ status: 'delivered', ads: { spend: 45 * 7, previous: { spend: 45 * 7 } } });
  });

  it('delivery in Spotlight or Trend counts: an account that served nowhere else is not told "no delivery"', async () => {
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc')]);
    mockRequest.mockImplementation(xAnswers([{ id: 'c1', name: 'Takeover', micro: 3_000_000, placement: 'SPOTLIGHT' }]));
    expect((await read())[0]).toMatchObject({ status: 'delivered', ads: { spend: 21, impressions: 700, clicks: 14, conversions: 7, topCampaigns: [{ name: 'Takeover', spend: 21, conversions: 7 }] } });

    // One campaign in two placements: the placements are added, not the larger one taken.
    mockRequest.mockReset().mockImplementation(async (o: any) =>
      isCampaignList(o) ? { data: [{ id: 'c1', name: 'Both' }] } : { data: [o.query.placement === 'SPOTLIGHT' ? nothing('c1') : campaignDays('c1', windowDays(o), 1_000_000)] });
    expect((await read())[0]).toMatchObject({ status: 'delivered', ads: { spend: 14, impressions: 1400 } });
  });

  it('accounts on one X login share its stats limit: one that does not fit is left out and counted, never half read', async () => {
    // 300 campaigns = 15 batches x 3 windows x 3 placements = 135 stats calls an account.
    const campaigns = Array.from({ length: 300 }, (_, i) => ({ id: `c${i}`, name: `C ${i}`, micro: 1_000_000 }));
    const sameLogin = { access_token: 'enc-token-shared', access_token_secret: 'enc-secret-shared' };
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc', sameLogin), xAccount('def', sameLogin)]);
    mockRequest.mockImplementation(xAnswers(campaigns));
    expect((await read())[0]).toMatchObject({ status: 'delivered', ads: { spend: 300 * 7, notIncluded: 1 } });
    expect(statsCalls()).toHaveLength(135);
    expect(statsCalls().every((o) => String(o.path).endsWith('/abc'))).toBe(true);

    // Two different X logins each have their own limit: both accounts are read in full.
    mockRequest.mockClear();
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc'), xAccount('def')]);
    const [both] = await read();
    expect(both).toMatchObject({ status: 'delivered', ads: { spend: 600 * 7 } });
    expect((both as any).ads.notIncluded).toBeUndefined();
    expect(statsCalls()).toHaveLength(270);
  });

  it('on the final tick, an account that fails on its first stats call does not use up the shared limit of the next one', async () => {
    const campaigns = Array.from({ length: 300 }, (_, i) => ({ id: `c${i}`, name: `C ${i}`, micro: 1_000_000 }));
    const sameLogin = { access_token: 'enc-token-shared', access_token_secret: 'enc-secret-shared' };
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc', sameLogin), xAccount('def', sameLogin)]);
    const answers = xAnswers(campaigns);
    mockRequest.mockImplementation(async (o: any) => {
      if (o.path === '/stats/accounts/abc') throw new XAdsApiError('X Ads API 500: down', 500);
      return answers(o);
    });
    expect((await read({ final: true }))[0]).toMatchObject({ status: 'delivered', ads: { spend: 300 * 7, notIncluded: 1 } });
    expect(statsCalls()).toHaveLength(1 + 135);
  });

  it('follows the campaign list cursor; a list that does not end fails the read instead of totalling part of the account', async () => {
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc')]);
    mockRequest.mockImplementation(async (o: any) => {
      if (isCampaignList(o)) return o.query.cursor ? { data: [{ id: 'c2', name: 'B' }] } : { data: [{ id: 'c1', name: 'A' }], next_cursor: 'p2' };
      return { data: (o.query.entity_ids as string[]).map((id) => (o.query.placement === 'TREND' ? campaignDays(id, windowDays(o), 1_000_000) : nothing(id))) };
    });
    expect((await read())[0]).toMatchObject({ status: 'delivered', ads: { spend: 14 } });
    expect(requests().filter(isCampaignList).map((o) => o.query.cursor)).toEqual([undefined, 'p2']);

    mockRequest.mockReset().mockImplementation(async (o: any) => (isCampaignList(o) ? { data: [{ id: `c${mockRequest.mock.calls.length}`, name: 'N' }], next_cursor: 'more' } : { data: [] }));
    await expect(read()).rejects.toThrow(/too many to total/);
    expect(statsCalls()).toHaveLength(0);
    expect(await read({ final: true })).toEqual([{ platform: 'x_ads', status: 'unreadable' }]);
  });

  it('no campaigns, or no spend and no impressions in the report week, is "no delivery"', async () => {
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc')]);
    mockRequest.mockResolvedValue({ data: [] });
    expect(await read()).toEqual([{ platform: 'x_ads', status: 'no_delivery' }]);
    expect(statsCalls()).toHaveLength(0);

    mockRequest.mockReset().mockImplementation(async (o: any) =>
      isCampaignList(o) ? { data: [{ id: 'c1', name: 'Launch' }] } : { data: [entity('c1', { billed_charge_local_micro: null, impressions: null, clicks: null })] });
    expect(await read()).toEqual([{ platform: 'x_ads', status: 'no_delivery' }]);
  });

  it("an X account that ran only last week counts in last week's total, and changes nothing about this week (ENG-3926)", async () => {
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('stopped'), xAccount('abc')]);
    const answer = xAnswers([{ id: 'c1', name: 'Launch', micro: 1_000_000 }]);
    mockRequest.mockImplementation(async (o: any) => {
      const body: any = await answer(o);
      if (isCampaignList(o) || !String(o.path).includes('/stopped')) return body;
      // Nothing from 2026-11-16 on.
      const metrics = body.data[0].id_data[0].metrics;
      const cut = (v: any) => (Array.isArray(v) ? v.map((x, i) => (Date.parse(o.query.start_time) + i * 86_400_000 < Date.parse(WIN.since) ? x : 0)) : v);
      return { data: [entity('c1', { ...Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, cut(v)])), conversion_purchases: null })] };
    });
    const weeks = await read();
    expect(weeks).toHaveLength(1);
    expect(weeks[0]).toMatchObject({ platform: 'x_ads', status: 'delivered', ads: { currency: 'USD', spend: 7, impressions: 700, conversions: 7, previous: { spend: 14, impressions: 1400, clicks: 28, conversions: 7 } } });
  });

  describe('the currency comes from the campaigns', () => {
    /** Each account's campaigns: [currency, spend micros a day]. A stopped account ran only last week. */
    const readAccounts = async (byAccount: Record<string, Array<[string | null, number]>>, stopped: string[] = []) => {
      accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue(Object.keys(byAccount).map((id) => xAccount(id, { currency: 'USD' })));
      mockRequest.mockImplementation(async (o: any) => {
        const id = String(o.path).split('/').find((p) => p in byAccount)!;
        const answer = await xAnswers(byAccount[id].map(([currency, micro], i) => ({ id: `${id}${i}`, name: `${id}${i}`, micro, currency })))(o);
        if (isCampaignList(o) || !stopped.includes(id) || o.query.start_time < '2026-11-15') return answer;
        return { data: (o.query.entity_ids as string[]).map(nothing) };
      });
      return (await read())[0] as any;
    };

    it.each<[string, Record<string, Array<[string | null, number]>>, any]>([
      ['same currency: added together', { a: [['USD', 1e6]], b: [['usd', 1e6]] }, { currency: 'USD', spend: 14 }],
      ['different currencies: not added, whatever is stored', { a: [['EUR', 1e6]], b: [['USD', 2e6]] }, { currency: 'EUR', spend: 7, notIncluded: 1 }],
      ['unknown and known: not added', { a: [['USD', 1e6]], b: [[null, 1e6]] }, { currency: 'USD', spend: 7, notIncluded: 1 }],
      ['two unknown: not added', { a: [[null, 1e6]], b: [[null, 1e6]] }, { spend: 7, notIncluded: 1 }],
      ['a campaign without spend does not decide it', { a: [['EUR', 1e6], ['USD', 0]] }, { currency: 'EUR', spend: 7 }],
      ['known and unknown in one account: unknown', { a: [['USD', 1e6], [null, 1e6]] }, { currency: undefined, spend: 14 }],
    ])('%s', async (_what, byAccount, ads) => {
      const week = await readAccounts(byAccount);
      expect(week.status).toBe('delivered');
      for (const [key, value] of Object.entries(ads)) expect(week.ads[key]).toEqual(value);
    });

    it('one account that spent in two currencies has no total, so it is not read', async () => {
      expect(await readAccounts({ a: [['USD', 1e6], ['EUR', 1e6]] })).toEqual({ platform: 'x_ads', status: 'unreadable' });
    });

    it("a stopped account's last week is added only in a known, equal currency", async () => {
      const previous = async (running: string | null, stopped: string | null) => (await readAccounts({ a: [[running, 1e6]], b: [[stopped, 1e6]] }, ['b'])).ads.previous.spend;
      expect(await previous('USD', 'USD')).toBeGreaterThan(7);
      expect(await previous('USD', 'EUR')).toBe(7);
      expect(await previous(null, null)).toBe(7);
    });
  });

  it('a failed stats read after the campaign list never sends partial numbers', async () => {
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc')]);
    mockRequest.mockImplementation(async (o: any) => {
      if (isCampaignList(o)) return { data: [{ id: 'c1', name: 'Launch' }] };
      if (o.query.start_time === '2026-11-15') throw new XAdsApiError('X Ads API 503: down', 503);
      return { data: [campaignDays('c1', windowDays(o), 2_000_000)] };
    });
    await expect(read()).rejects.toThrow(/X Ads stats failed: HTTP 503$/);
    expect(await read({ final: true })).toEqual([{ platform: 'x_ads', status: 'unreadable' }]);
  });

  it.each([[{}], [{ data: null }]])('an answer without a list (%j) is a failed read, not "no delivery" or a lower total', async (body) => {
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc')]);
    mockRequest.mockResolvedValue(body);
    await expect(read()).rejects.toThrow(/X Ads campaigns failed: HTTP 200$/);
    mockRequest.mockImplementation(async (o: any) => {
      if (isCampaignList(o)) return { data: [{ id: 'c1', name: 'Launch' }] };
      return o.query.placement === 'TREND' ? body : { data: [campaignDays('c1', windowDays(o), 2_000_000)] };
    });
    await expect(read()).rejects.toThrow(/X Ads stats failed: HTTP 200$/);
  });

  it('a 401/403 is "could not read" (permanent); a 5xx or no response is retried next tick until the final one', async () => {
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc')]);
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('no network in tests'));
    for (const status of [401, 403]) {
      // X's own text must not decide permanence: this one says nothing about auth.
      mockRequest.mockRejectedValue(new XAdsApiError(`X Ads API ${status}: something`, status));
      expect(await read()).toEqual([{ platform: 'x_ads', status: 'unreadable' }]);
    }
    for (const status of [500, 503, 429, 0]) {
      // ...and this one mentions permission, but the status is transient.
      mockRequest.mockRejectedValue(new XAdsApiError(`X Ads API ${status}: permission service unavailable, reconnect later`, status));
      await expect(read()).rejects.toThrow(new RegExp(`X Ads campaigns failed: HTTP ${status}$`));
    }
    expect(await read({ final: true })).toEqual([{ platform: 'x_ads', status: 'unreadable' }]);
  });

  // zoma_status offers a reconnect only for a marked connection, and the email sends the reader there.
  describe('a login X refuses', () => {
    const row = (id: string, userId: string, token = 'enc-shared') => ({ ...xAccount(id, { access_token: token }), userId });
    const x = (accountsStatus: number, appKeysStatus: number) => jest.spyOn(global, 'fetch').mockImplementation((async (url: any) => {
      const appKeys = String(url).includes('request_token');
      return { ok: false, status: appKeys ? appKeysStatus : accountsStatus, text: async () => (appKeys && appKeysStatus === 200 ? 'oauth_token=a&oauth_token_secret=b&oauth_callback_confirmed=true' : '{"data":[]}') };
    }) as any);
    const refusedRead = async (status = 401) => {
      accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([row('abc', 'owner')]);
      accounts.getAccountsByUserId.mockResolvedValue([row('abc', 'owner'), row('def', 'owner'), row('other', 'owner', 'enc-other')]);
      mockRequest.mockRejectedValue(new XAdsApiError(`X Ads API ${status}`, status));
      expect(await read({ final: true })).toEqual([{ platform: 'x_ads', status: 'unreadable' }]);
      return accounts.updateAccountConfig.mock.calls;
    };

    it("marks every ad account of that login on the owner's record, unless it was reconnected meanwhile", async () => {
      x(401, 200);
      const calls = await refusedRead();
      expect(calls.map((c: any[]) => c.slice(0, 3))).toEqual([['owner', 'x_ads', 'abc'], ['owner', 'x_ads', 'def']]);
      expect(calls[0][3]({ access_token: 'enc-shared' })).toEqual({ updates: { needs_reconnect: true }, skip: false });
      expect(calls[0][3]({ access_token: 'enc-new' })).toMatchObject({ skip: true });
    });

    it.each([
      ['X still lists the login\'s accounts', 401, 200, 200],
      ['X refuses our app keys too', 401, 401, 401],
      ['the account is only forbidden', 403, 401, 200],
      ['X is only failing', 503, 401, 200],
    ])('marks nothing when %s', async (_why, status, accountsStatus, appKeysStatus) => {
      x(accountsStatus, appKeysStatus);
      expect(await refusedRead(status)).toEqual([]);
    });

    it('still reports when the mark cannot be saved', async () => {
      x(401, 200);
      accounts.updateAccountConfig.mockRejectedValue(new Error('throttled'));
      expect(await refusedRead()).toHaveLength(2);
    });
  });

  it('a stalled X is cut off after 20 seconds, on the campaign list and on stats, and retried next tick', async () => {
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([xAccount('abc')]);
    mockRequest.mockImplementation(jest.requireActual('../services/xAdsClient').xAdsRequest);
    const cutOff = jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort(new Error('timed out')));
    // X accepts the connection and never answers: only the caller's signal can end the call.
    const stalled = (init: any) => new Promise<any>((_resolve, reject) => {
      if (init.signal?.aborted) reject(init.signal.reason);
    });
    const http = jest.spyOn(global, 'fetch').mockImplementation(((_url: string, init: any) => stalled(init)) as any);
    try {
      await expect(read()).rejects.toThrow(/X Ads campaigns failed: HTTP 0$/);
      http.mockImplementation(((url: string, init: any) =>
        url.includes('/campaigns') ? Promise.resolve({ status: 200, text: async () => JSON.stringify({ data: [{ id: 'c1', name: 'Launch' }] }) }) : stalled(init)) as any);
      await expect(read()).rejects.toThrow(/X Ads stats failed: HTTP 0$/);
      expect(cutOff.mock.calls).toEqual([[20_000], [20_000], [20_000]]);
      expect(await read({ final: true })).toEqual([{ platform: 'x_ads', status: 'unreadable' }]);
    } finally {
      http.mockRestore();
      cutOff.mockRestore();
    }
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

  // zoma_status lists X Ads only while ZOMA_X_ADS_ENABLED is on, so the email may only point there then.
  it.each([
    ['true', 'ask your agent to run zoma_status.'],
    [undefined, 'where you first connected X Ads.'],
    ['false', 'where you first connected X Ads.'],
  ])('an unreadable X Ads account, flag %s: says where it can be reconnected', (value, advice) => {
    const saved = process.env.ZOMA_X_ADS_ENABLED;
    try {
      if (value === undefined) delete process.env.ZOMA_X_ADS_ENABLED; else process.env.ZOMA_X_ADS_ENABLED = value;
      const e = weeklyReportEmail({
        usage, range: RANGE, unsubscribeUrl: 'https://api.test/u?t=abc',
        platforms: [{ platform: 'x_ads', status: 'unreadable' }],
      });
      expect(e.text).toContain('We could not read your X Ads account this week.');
      expect(e.text).toContain(advice);
      expect(e.html).toContain(advice);
      expect(`${e.text}${e.html}`.includes('zoma_status')).toBe(value === 'true');
    } finally {
      if (saved === undefined) delete process.env.ZOMA_X_ADS_ENABLED; else process.env.ZOMA_X_ADS_ENABLED = saved;
    }
  });
});
