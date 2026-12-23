jest.mock('axios', () => ({ request: jest.fn() }));
jest.mock('../services/googleAdsService', () => ({ googleAdsService: { getAccountCredentials: jest.fn().mockResolvedValue({ accessToken: 'token', loginCustomerId: '999' }) } }));
jest.mock('../services/emmaLinkedInAdsCredentials', () => ({ getLinkedInAdsCredentials: jest.fn().mockResolvedValue({ accessToken: 'token', accountId: '123' }) }));
jest.mock('../services/emmaMetaAdsCredentials', () => ({ getSelectedMetaAdsCredentials: jest.fn().mockResolvedValue({ accessToken: 'token', accountId: '123' }) }));
jest.mock('../services/linkedInAdsService', () => ({ boundedReadCalls: jest.fn().mockReturnValue({}) }));
jest.mock('../utils/secretsManager', () => ({ getGoogleAdsCredentials: jest.fn().mockResolvedValue({ developerToken: 'dev' }) }));
jest.mock('../config/integrations', () => ({ INTEGRATION_CONFIG: { linkedinAds: { apiVersion: '202603' } } }));
jest.mock('../services/stackadapt/stackadaptConnection', () => ({ resolveStackAdapt: jest.fn() }));
jest.mock('../services/stackadapt/stackadaptReporting', () => ({ runStackAdaptAction: jest.fn() }));
import axios from 'axios';
import { readAccount } from '../services/paidAdsDashboard/providers';
import { resolveStackAdapt } from '../services/stackadapt/stackadaptConnection';
import { runStackAdaptAction } from '../services/stackadapt/stackadaptReporting';
import { googleAdsService } from '../services/googleAdsService';
import { getSelectedMetaAdsCredentials } from '../services/emmaMetaAdsCredentials';
const now = new Date('2026-12-17T02:00:00Z');
const account = (channel: string): any => ({ userId: 'owner', platform: { google: 'google_ads', linkedin: 'linkedin_ads', meta: 'meta', stackadapt: 'stackadapt' }[channel], account_id: channel === 'stackadapt' ? 'stackadapt-owner' : '123', config: { customer_id: '123', account_type: 'ad_account', login_customer_id: '999', timezone: 'America/Los_Angeles', currency: 'USD', advertiser_id: 'adv' } });
const report = (channel: any, a = account(channel)) => readAccount(channel, a, 'viewer', 7, now);
beforeEach(() => {
  jest.clearAllMocks();
  (axios.request as jest.Mock).mockImplementation(async (req: any) => {
    if (req.url.includes('googleads')) {
      if (req.data.query.includes('FROM customer')) return { data: { results: [{ customer: { id: '123', currencyCode: 'USD', timeZone: 'America/Los_Angeles' } }] } };
      const entity = req.data.query.includes('FROM campaign') ? { campaign: { id: 'c', name: 'C' } } : { adGroupAd: { ad: { id: 'a', name: 'A' } } };
      return { data: { results: [{ ...entity, metrics: { costMicros: '10000000', impressions: 100, clicks: 10, conversions: 2, conversionsValue: 30 } }] } };
    }
    if (req.url.includes('facebook')) return { data: req.url.endsWith('/insights') ? { data: [{ campaign_id: 'c', ad_id: 'a', spend: '10', impressions: '100', clicks: '10', actions: [{ action_type: 'purchase', value: '2' }] }] } : { id: 'act_123', currency: 'USD', timezone_name: 'America/Los_Angeles' } };
    return { data: req.url.endsWith('/adAnalytics') ? { elements: [{ pivotValues: [req.params.pivot === 'CAMPAIGN' ? 'urn:li:sponsoredCampaign:1' : 'urn:li:sponsoredCreative:2'], costInLocalCurrency: '10', impressions: 100, clicks: 10, externalWebsiteConversions: 2 }], paging: { start: 0, count: 1000, total: 1 } } : { id: 123, currency: 'EUR' } };
  });
  (resolveStackAdapt as jest.Mock).mockResolvedValue({ ok: true, token: 'token', ownerUserId: 'owner', accountId: 'stackadapt-owner' });
  (runStackAdaptAction as jest.Mock).mockImplementation(async (_token, args) => args.action === 'list_advertisers' ? { advertisers: [{ id: 'adv', name: 'A' }], next_cursor: null } : { rows: [{ id: args.action, spend: 10, impressions: 100, clicks: 10, conversions: 2 }] });
});
test.each(['google', 'meta', 'linkedin', 'stackadapt'])('%s fixed reads, dates, units, separated report', async channel => {
  const result = await report(channel);
  expect(result.status).toBe('complete'); expect(result.totals).toMatchObject({ spend: 10, ctr: .1, conversions: 2, cpa: 5 });
  expect(result.startDate).toBe(channel === 'linkedin' ? '2026-12-10' : '2026-12-09');
  expect(result.endDate).toBe(channel === 'linkedin' ? '2026-12-16' : '2026-12-15');
  expect(result.currency).toBe(channel === 'linkedin' ? 'EUR' : 'USD');
  for (const [req] of (axios.request as jest.Mock).mock.calls) {
    expect(req.timeout).toBeGreaterThan(0); expect(req.maxRedirects).toBe(0);
    expect(req.method).toBe(channel === 'google' ? 'POST' : 'GET');
    expect(req.url).not.toMatch(/mutate|delete|update/);
  }
});
test('Google linked manager + fixed GAQL excludes client queries', async () => {
  await report('google');
  const calls = (axios.request as jest.Mock).mock.calls.map(([r]) => r);
  expect(calls).toHaveLength(3);
  expect(calls.every(r => r.headers['login-customer-id'] === '999')).toBe(true);
  expect(calls[1].data.query).toContain('FROM campaign'); expect(calls[2].data.query).toContain('FROM ad_group_ad');
  expect(calls[1].data.query).toContain("BETWEEN '2026-12-09' AND '2026-12-15'");
});
test('Meta account-scoped campaign/ad reads with cursors only, never follows next URL', async () => {
  let pages = 0;
  const original = (axios.request as jest.Mock).getMockImplementation()!;
  (axios.request as jest.Mock).mockImplementation(async r => {
    const result = await original(r);
    if (r.url.endsWith('/insights') && pages++ === 0) result.data.paging = { next: 'https://evil.test/token', cursors: { after: 'cursor' } };
    return result;
  });
  await report('meta');
  expect((axios.request as jest.Mock).mock.calls.every(([r]) => r.url.startsWith('https://graph.facebook.com/v25.0/act_123'))).toBe(true);
  expect((axios.request as jest.Mock).mock.calls.some(([r]) => r.params?.after === 'cursor')).toBe(true);
});
test.each(['google','meta','linkedin'])('%s bounded pagination marks partial', async channel => {
  const original = (axios.request as jest.Mock).getMockImplementation()!;
  (axios.request as jest.Mock).mockImplementation(async r => {
    const result = await original(r);
    if (r.data?.query?.includes('FROM customer') || r.url.endsWith('/act_123') || /\/adAccounts\/123$/.test(r.url)) return result;
    if (channel === 'google') result.data.nextPageToken = 'cursor';
    if (channel === 'meta') result.data.paging = { next: 'https://ignored', cursors: { after: 'cursor' } };
    if (channel === 'linkedin') result.data.paging = { start: r.params.start, count: 1000, total: 10000 };
    return result;
  });
  expect((await report(channel)).status).toBe('partial');
  expect((axios.request as jest.Mock).mock.calls.length).toBeLessThanOrEqual(11);
});
test.each(['google','meta','linkedin'])('%s malformed per-element response is partial, never a complete empty report', async channel => {
  const original = (axios.request as jest.Mock).getMockImplementation()!;
  (axios.request as jest.Mock).mockImplementation(async r => {
    const result = await original(r);
    if (result.data.results && !r.data.query.includes('FROM customer')) result.data.results = [null];
    if (result.data.data) result.data.data = [null];
    if (result.data.elements) result.data.elements = [null];
    return result;
  });
  expect((await report(channel)).status).toBe('partial');
});
test.each(['google', 'meta', 'linkedin', 'stackadapt'].flatMap(channel =>
  ['campaign', 'creative'].map(level => [channel, level])))('%s retains valid %s rows around malformed and duplicate rows', async (channel, level) => {
  const mix = (rows: any[]) => {
    const first = rows[0], last = JSON.parse(JSON.stringify(first));
    if (channel === 'google') {
      if (last.campaign) last.campaign.id = 'last'; else last.adGroupAd.ad.id = 'last';
    } else if (channel === 'meta') { last.campaign_id = 'last'; last.ad_id = 'last'; }
    else if (channel === 'linkedin') last.pivotValues = [`urn:li:sponsored${level === 'campaign' ? 'Campaign' : 'Creative'}:999`];
    else last.id = 'last';
    return [first, null, {}, [], first, last];
  };
  const original = (axios.request as jest.Mock).getMockImplementation()!;
  (axios.request as jest.Mock).mockImplementation(async req => {
    const result = await original(req);
    const selected = channel === 'google' ? req.data?.query.includes(`FROM ${level === 'campaign' ? 'campaign' : 'ad_group_ad'} WHERE`)
      : channel === 'meta' ? req.params?.level === (level === 'campaign' ? 'campaign' : 'ad')
      : req.params?.pivot === (level === 'campaign' ? 'CAMPAIGN' : 'CREATIVE');
    if (selected) {
      const key = channel === 'google' ? 'results' : channel === 'meta' ? 'data' : 'elements';
      result.data[key] = mix(result.data[key]);
      if (channel === 'linkedin') result.data.paging.total = result.data[key].length;
    }
    return result;
  });
  const originalStack = (runStackAdaptAction as jest.Mock).getMockImplementation()!;
  (runStackAdaptAction as jest.Mock).mockImplementation(async (...args) => {
    const result = await originalStack(...args);
    if (args[1].action === `${level}_stats`) result.rows = mix(result.rows);
    return result;
  });
  const result = await report(channel);
  const section = level === 'campaign' ? result.campaigns : result.creatives;
  expect(section.rows).toHaveLength(2);
  expect(section).toMatchObject({ status: 'partial', error: 'invalid_response' });
  expect(result.status).toBe('partial');
  expect(result.totals.spend).toBe(level === 'campaign' ? 20 : 10);
  expect((level === 'campaign' ? result.creatives : result.campaigns).status).toBe('complete');
});
test.each(['campaign_stats', 'creative_stats'])('StackAdapt real %s boundary preserves valid rows beside malformed nodes', async action => {
  const realStack = jest.requireActual('../services/stackadapt/stackadaptReporting');
  const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const query = JSON.parse(init!.body as string).query;
    const isCampaign = query.includes('campaignDelivery');
    const root = isCampaign ? 'campaignDelivery' : 'adDelivery';
    const entity = isCampaign ? 'campaign' : 'ad';
    const good = (id: string) => ({ [entity]: { id }, metrics: { cost: 10, impressions: 100, clicks: 10, conversions: 2 } });
    const nodes = (isCampaign ? 'campaign_stats' : 'creative_stats') === action
      ? [good('first'), null, [], { [entity]: { id: {} } }, good('last')] : [good('only')];
    return { ok: true, status: 200, json: async () => ({ data: { [root]: { records: { nodes, pageInfo: { hasNextPage: false } } } } }) } as Response;
  });
  const original = (runStackAdaptAction as jest.Mock).getMockImplementation()!;
  (runStackAdaptAction as jest.Mock).mockImplementation((token, args, options) => args.action === 'list_advertisers'
    ? original(token, args, options) : realStack.runStackAdaptAction(token, args, options));
  try {
    const result = await report('stackadapt');
    const section = action === 'campaign_stats' ? result.campaigns : result.creatives;
    expect(section.rows.map(row => row.id)).toEqual(['first', 'last']);
    expect(section.status).toBe('partial');
    expect(result.status).toBe('partial');
    expect(result.totals.spend).toBe(action === 'campaign_stats' ? 20 : 10);
  } finally { fetchMock.mockRestore(); }
});
test('creative error preserves campaign results and is partial', async () => {
  const original = (axios.request as jest.Mock).getMockImplementation()!;
  (axios.request as jest.Mock).mockImplementation(r => r.data?.query?.includes('FROM ad_group_ad') ? Promise.reject(new Error('secret')) : original(r));
  const result = await report('google');
  expect(result.status).toBe('partial'); expect(result.totals.spend).toBe(10);
  expect(JSON.stringify(result)).not.toContain('secret');
});
test('StackAdapt no connection -> no requests; ambiguous advertiser -> no stats', async () => {
  (resolveStackAdapt as jest.Mock).mockResolvedValueOnce({ ok: false, reason: 'not_connected' });
  await expect(report('stackadapt')).rejects.toMatchObject({ code: 'not_connected' });
  expect(runStackAdaptAction).not.toHaveBeenCalled();
  (runStackAdaptAction as jest.Mock).mockResolvedValue({ advertisers: [{ id: 'a' }, { id: 'b' }], next_cursor: null });
  const a = account('stackadapt'); delete a.config.advertiser_id;
  await expect(report('stackadapt', a)).rejects.toMatchObject({ code: 'ambiguous' });
  expect((runStackAdaptAction as jest.Mock).mock.calls.every(c => c[1].action === 'list_advertisers')).toBe(true);
});
test('StackAdapt action allowlist and exact advertiser, no tool dispatch', async () => {
  await report('stackadapt');
  expect((runStackAdaptAction as jest.Mock).mock.calls.map(c => c[1].action)).toEqual(['list_advertisers', 'campaign_stats', 'creative_stats']);
  expect((runStackAdaptAction as jest.Mock).mock.calls[1][1]).toMatchObject({ advertiser_id: 'adv', start_date: '2026-12-09', end_date: '2026-12-15' });
});
test('forged stored provider id rejected before credential/network boundary', async () => {
  const a = account('google'); a.config.customer_id = '123/query';
  await expect(report('google', a)).rejects.toMatchObject({ code: 'invalid_response' });
  expect(googleAdsService.getAccountCredentials).not.toHaveBeenCalled(); expect(axios.request).not.toHaveBeenCalled();
});
test('credential failure localized to reauthorization', async () => {
  (getSelectedMetaAdsCredentials as jest.Mock).mockRejectedValueOnce(new Error('secret'));
  await expect(report('meta')).rejects.toMatchObject({ code: 'reauthorization_required' });
  expect(axios.request).not.toHaveBeenCalled();
});
test.each(['google','meta','linkedin'])('%s metadata mismatch never reads metrics', async channel => {
  (axios.request as jest.Mock).mockResolvedValue({ data: { results: [{ customer: { id: 'other' } }], id: 'other' } });
  await expect(report(channel)).rejects.toMatchObject({ code: 'invalid_response' });
  expect(axios.request).toHaveBeenCalledTimes(1);
});
test('StackAdapt unknown currency/timezone does not invent a report', async () => {
  const a = account('stackadapt'); delete a.config.timezone;
  await expect(report('stackadapt', a)).rejects.toMatchObject({ code: 'metadata_missing' });
  expect(runStackAdaptAction).toHaveBeenCalledTimes(1);
});
test('StackAdapt incomplete advertiser page fails closed', async () => {
  (runStackAdaptAction as jest.Mock).mockResolvedValue({ advertisers: [{ id: 'adv' }], next_cursor: null, truncated: true });
  await expect(report('stackadapt')).rejects.toMatchObject({ code: 'ambiguous' });
});
test('Google oversized fixed-size page retains bounded partial data', async () => {
  const original = (axios.request as jest.Mock).getMockImplementation()!;
  (axios.request as jest.Mock).mockImplementation(async r => {
    const result = await original(r);
    if (r.data?.query?.includes('FROM campaign')) result.data.results = Array.from({ length: 1001 }, (_, n) => ({ campaign: { id: String(n) }, metrics: { costMicros: 1000000 } }));
    return result;
  });
  const result = await report('google');
  expect(result.status).toBe('partial'); expect(result.totals.spend).toBe(1000);
});
test('Google malformed empty body never masquerades as complete no delivery', async () => {
  const original = (axios.request as jest.Mock).getMockImplementation()!;
  (axios.request as jest.Mock).mockImplementation(r => r.data?.query?.includes('FROM campaign') ? { data: {} } : original(r));
  expect((await report('google')).status).toBe('partial');
});
test('hung reporting request aborts at account deadline and never leaks error', async () => {
  jest.useFakeTimers();
  try {
    (axios.request as jest.Mock).mockImplementation(r => new Promise((_resolve, reject) => {
      r.signal.addEventListener('abort', () => reject(Object.assign(new Error('raw secret'), { code: 'ERR_CANCELED' })));
    }));
    const pending = expect(report('google')).rejects.toMatchObject({ code: 'timeout' });
    await jest.advanceTimersByTimeAsync(30001);
    await pending;
    expect(axios.request).toHaveBeenCalledTimes(1);
  } finally { jest.useRealTimers(); }
});
test('LinkedIn stored sponsoredAccount URN remains exact for credential selection', async () => {
  const { getLinkedInAdsCredentials } = await import('../services/emmaLinkedInAdsCredentials');
  (getLinkedInAdsCredentials as jest.Mock).mockResolvedValueOnce({ accessToken: 'token', accountId: 'urn:li:sponsoredAccount:123' });
  const a = account('linkedin'); a.account_id = 'urn:li:sponsoredAccount:123';
  expect((await report('linkedin', a)).status).toBe('complete');
  expect(getLinkedInAdsCredentials).toHaveBeenCalledWith('owner', 'urn:li:sponsoredAccount:123', expect.anything(), a);
  expect((axios.request as jest.Mock).mock.calls[1][0].params.accounts).toBe('List(urn:li:sponsoredAccount:123)');
});
test.each(['123', 'urn:li:sponsoredAccount:123'])('LinkedIn final URL encodes the account URN exactly once: %s', async storedId => {
  const { getLinkedInAdsCredentials } = await import('../services/emmaLinkedInAdsCredentials');
  (getLinkedInAdsCredentials as jest.Mock).mockResolvedValueOnce({ accessToken: 'token', accountId: storedId });
  const a = account('linkedin'); a.account_id = storedId;
  await report('linkedin', a);
  // Axios's real serializer, without invoking an adapter or opening a socket.
  const realAxios = jest.requireActual('axios');
  const requests = (axios.request as jest.Mock).mock.calls.map(([r]) => r).filter(r => r.url.endsWith('/adAnalytics'));
  expect(requests).toHaveLength(2);
  for (const req of requests) {
    const url = realAxios.getUri(req);
    expect(url).toContain('accounts=List(urn%3Ali%3AsponsoredAccount%3A123)');
    expect(url).not.toContain('%253A');
    expect(new URL(url).searchParams.get('accounts')).toBe('List(urn:li:sponsoredAccount:123)');
    expect(url).toContain('dateRange=(start:(year:2026,month:12,day:10),end:(year:2026,month:12,day:16))');
  }
});
test('StackAdapt empty resolved token is not_connected without requests', async () => {
  (resolveStackAdapt as jest.Mock).mockResolvedValue({ ok: true, token: '', ownerUserId: 'owner', accountId: 'stackadapt-owner' });
  await expect(report('stackadapt')).rejects.toMatchObject({ code: 'not_connected' });
  expect(runStackAdaptAction).not.toHaveBeenCalled(); expect(axios.request).not.toHaveBeenCalled();
});

test('five-page ceiling holds even with unique rows and ever-changing cursors', async () => {
  const original = (axios.request as jest.Mock).getMockImplementation()!;
  let n = 0;
  (axios.request as jest.Mock).mockImplementation(async r => {
    const result = await original(r);
    if (!r.data.query.includes('FROM customer')) {
      n++;
      const row = result.data.results[0];
      if (row.campaign) row.campaign.id = String(n);
      else row.adGroupAd.ad.id = String(n);
      result.data.nextPageToken = `page-${n}`;
    }
    return result;
  });
  const result = await report('google');
  expect(result.status).toBe('partial');
  expect(axios.request).toHaveBeenCalledTimes(11);
  expect(result.totals.spend).toBe(50);
});
// ENG-3414 review fix: an account read never outlives what is left of the request budget.
test.each([[8000, 8001], [60000, 30001]])('a hung read with %s ms of budget left aborts after %s ms', async (budget, wait) => {
  jest.useFakeTimers();
  try {
    (axios.request as jest.Mock).mockImplementation(r => new Promise((_resolve, reject) => {
      r.signal.addEventListener('abort', () => reject(Object.assign(new Error('raw secret'), { code: 'ERR_CANCELED' })));
    }));
    const pending = expect(readAccount('google', account('google'), 'viewer', 7, now, budget)).rejects.toMatchObject({ code: 'timeout' });
    await jest.advanceTimersByTimeAsync(wait);
    await pending;
  } finally { jest.useRealTimers(); }
});
