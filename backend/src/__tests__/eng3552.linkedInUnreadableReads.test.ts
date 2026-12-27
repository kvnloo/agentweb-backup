/**
 * ENG-3552: a LinkedIn answer without a list is a failed read in linkedin_ads_read and in the weekly
 * report, never "nothing there". Mock-only: no LinkedIn, Dynamo or mail.
 */
jest.mock('../services/connectedAccountsDb', () => ({
  createAccount: jest.fn(), getAccountsByUserId: jest.fn().mockResolvedValue([]), getAccountsByUserIdIncludingOrgShared: jest.fn(),
}));
jest.mock('../services/journeyMilestones', () => ({ zomaMilestone: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn(), getUserByIdConsistent: jest.fn(), updateUser: jest.fn() } }));
jest.mock('../services/stripeService', () => ({ stripeService: {} }));
jest.mock('../services/linkedInAdsCredentials', () => ({
  ...jest.requireActual('../services/linkedInAdsCredentials'),
  getFreshLinkedInAdsToken: jest.fn().mockResolvedValue({ accessToken: 'fresh', fresh: false }),
}));
const mockAnalytics = jest.fn();
const mockListCampaigns = jest.fn();
jest.mock('../services/linkedInAdsService', () => ({
  ...jest.requireActual('../services/linkedInAdsService'),
  getAdAnalytics: (...a: any[]) => mockAnalytics(...a),
  listCampaigns: (...a: any[]) => mockListCampaigns(...a),
}));

import { executeLinkedInAdsRead } from '../mcp/linkedInAdsToolkitManifest';
import { resolveTargetingCriteria } from '../services/linkedInAdsService';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { adsWindows, defaultZomaWeeklyReportDeps } from '../mcp/zomaWeeklyReport';

const accounts = jest.requireMock('../services/connectedAccountsDb');

const READS: Array<[string, string, Record<string, unknown>]> = [
  ['listAdAccounts', 'list ad accounts', { action: 'LIST_ACCOUNTS' }],
  ['listCampaignGroups', 'list campaign groups', { action: 'LIST_CAMPAIGN_GROUPS' }],
  ['listCampaigns', 'list campaigns', { action: 'LIST_CAMPAIGNS' }],
  ['listCreatives', 'list creatives', { action: 'LIST_CREATIVES', campaign_id: '11' }],
  ['listTargetingFacets', 'list targeting facets', { action: 'LIST_TARGETING_FACETS' }],
  ['searchTargetingEntities', 'search targeting entities', { action: 'SEARCH_TARGETING_ENTITIES', facet_urn: 'urn:li:adTargetingFacet:locations' }],
  ['getAdAnalytics', 'fetch analytics', { action: 'GET_ANALYTICS', pivot: 'CAMPAIGN', start_date: '2026-12-01', end_date: '2026-12-07' }],
  // ENG-3905
  ['getAudienceCount', 'estimate the audience', { action: 'ESTIMATE_AUDIENCE', targeting_include: [{ facet_urn: 'urn:li:adTargetingFacet:locations', values: ['urn:li:geo:103644278'] }] }],
];
const UNREADABLE: Array<[string, unknown]> = [
  ['{}', {}],
  ['a null list', { elements: null }],
  ['an object instead of a list', { elements: { id: 1 } }],
  ['an empty body', ''],
  ['no body', undefined],
  ['an HTML page', '<html></html>'],
  ['a longer list with an unreadable page', { elements: [{ id: 5001 }], unreadable: true }],
];

const read = (method: string, args: any, data: unknown) =>
  executeLinkedInAdsRead(args, { accountId: '5001', accessToken: 'tok', currency: 'USD', freshToken: false } as any,
    { resolveTargetingCriteria, [method]: jest.fn().mockResolvedValue({ success: true, status: 200, data }), getCampaign: jest.fn().mockResolvedValue({ success: true, status: 200, data: { id: 11 } }) } as any);

describe('ENG-3552 linkedin_ads_read', () => {
  describe.each(READS)('%s', (method, what, args) => {
    it.each(UNREADABLE)('%s is an error, not an empty result', async (_label, data) => {
      const failure: any = await read(method, args, data).catch((e) => e);
      expect(failure).toBeInstanceOf(MetaToolkitRefusal);
      expect(failure.message).toBe(`LinkedIn could not ${what}: no details`);
    });

    it('a real empty list is still an empty result', async () => {
      expect(await read(method, args, { elements: [] })).toMatchObject(method === 'getAudienceCount' ? { success: true, audience: { elements: [] } } : { success: true, data: [] });
    });
  });
});

describe('ENG-3552 weekly report', () => {
  const WIN = adsWindows(Date.UTC(2026, 10, 23, 16, 0, 0));
  const week = (final: boolean) => defaultZomaWeeklyReportDeps.getAdsWeeks('u1', WIN, { final });
  const day = { year: 2026, month: 11, day: 22 };
  const row = { dateRange: { start: day, end: day }, costInLocalCurrency: '8', impressions: 100, clicks: 2 };

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockAnalytics.mockReset();
    mockListCampaigns.mockReset().mockResolvedValue({ success: true, data: { elements: [] } });
    accounts.getAccountsByUserIdIncludingOrgShared.mockResolvedValue([{
      platform: 'linkedin_ads', account_id: '9', account_name: 'LI', userId: 'u1',
      config: { account_type: 'ad_account', currency: 'usd', access_token: 'tok', refresh_token: 'r', token_expires_at: Date.now() + 86_400_000 },
    }]);
  });

  it.each(UNREADABLE.slice(0, 6))('%s is retried, then reported as unreadable, never as no delivery', async (_label, data) => {
    mockAnalytics.mockResolvedValue({ success: true, data });
    await expect(week(false)).rejects.toThrow('the answer has no list');
    expect(await week(true)).toEqual([{ platform: 'linkedin_ads', status: 'unreadable' }]);
  });

  it('a real empty list is still no delivery', async () => {
    mockAnalytics.mockResolvedValue({ success: true, data: { elements: [] } });
    expect(await week(false)).toEqual([{ platform: 'linkedin_ads', status: 'no_delivery' }]);
  });

  it('an unreadable campaign ranking still sends the LinkedIn numbers', async () => {
    mockAnalytics.mockImplementation(async (_t: string, _id: string, pivot: string) => ({ success: true, data: pivot === 'CAMPAIGN' ? {} : { elements: [row] } }));
    expect((await week(false))[0]).toMatchObject({ status: 'delivered', ads: { spend: 8, topCampaigns: [] } });
  });
});
