/**
 * ENG-3972: in a Google, YouTube, X or LinkedIn change, null for a setting the tool has is the same as leaving the setting out.
 * Each case goes through the tool's gateway and the real write code up to the preview; only the platform is fake.
 */
process.env.ZOMA_YOUTUBE_ADS_ENABLED = 'true';
process.env.ZOMA_GOOGLE_ENABLED = 'true';
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn(), updateAccountTokens: jest.fn() }));
jest.mock('../mcp/googleAdsLogin', () => ({ assertGoogleLoginAlive: jest.fn().mockResolvedValue(undefined) }));

import { handleGoogleToolkitCall } from '../mcp/googleToolkitGateway';
import { executeGoogleToolkitWrite } from '../mcp/googleToolkitWrites';
import { handleLinkedInAdsToolkitCall } from '../mcp/linkedInAdsToolkitGateway';
import { executeLinkedInAdsWrite } from '../mcp/linkedInAdsToolkitWrites';
import { handleXAdsToolkitCall } from '../mcp/xAdsToolkitGateway';
import { executeXAdsWrite } from '../mcp/xAdsToolkitWrites';
import { handleYouTubeAdsToolkitCall } from '../mcp/youtubeAdsToolkitGateway';
import { validateYouTubeWriteShape } from '../mcp/youtubeAdsWriteValidation';

const NOW = Date.parse('2026-12-29T00:00:00Z');
const CID = '1234567890';
const CAMPAIGN = `customers/${CID}/campaigns/77`;
const guard = () => ({ assertReady: jest.fn().mockResolvedValue(undefined), secret: () => 's', now: () => NOW, consumedTokens: new Map() });
const gateway = (platform: string, id: string, config: Record<string, unknown>) => ({
  listAccounts: jest.fn().mockResolvedValue([{ platform, account_id: id, account_name: 'Acme', config: { account_type: platform, currency: 'USD', access_token: 't', ...config } }]),
  now: () => NOW,
  meter: jest.fn().mockResolvedValue(true),
  recordWrite: jest.fn().mockResolvedValue(true),
  accessError: (message: string) => new Error(message),
});
const caller = { userId: 'u1', authMethod: 'oauth' as const };

const google = (args: any): Promise<any> => handleGoogleToolkitCall(caller, { toolName: 'call_google_ads_api', args: { customer_id: CID, ...args } }, {
  ...gateway('google_ads', CID, { customer_id: CID, refresh_token: 'r' }),
  executeWrite: (u: string, a: any, currency: string) => executeGoogleToolkitWrite(u, a, currency, {
    ...guard(), spendCeilingPolicy: () => null, dispatch: jest.fn(),
    read: jest.fn(async (_u: string, _c: string, kind: string, resourceName: string) => (kind.endsWith('keywords') ? [] : kind === 'budget'
      ? { resourceName, name: 'Daily', amountMicros: 20_000_000, explicitlyShared: false, referenceCount: 0 }
      : { resourceName, name: 'Brand', status: 'PAUSED', channelType: 'SEARCH', budget: `customers/${CID}/campaignBudgets/55` })),
  } as any),
} as any);

const youtube = (args: any): Promise<any> => handleYouTubeAdsToolkitCall(caller, { toolName: 'youtube_ads_write', args: { customer_id: CID, ...args } }, {
  ...gateway('google_ads', CID, { customer_id: CID, refresh_token: 'r' }),
  executeWrite: async (_u: string, a: any, currency: unknown) => validateYouTubeWriteShape(a, currency),
} as any);

const x = (args: any): Promise<any> => handleXAdsToolkitCall(caller, { toolName: 'x_ads_write', args }, {
  ...gateway('x_ads', 'acc1', { ad_account_id: 'acc1', access_token_secret: 'ts' }),
  decrypt: (v: string) => v,
  getAppCredentials: async () => ({ consumerKey: 'ck', consumerSecret: 'cs' }),
  executeWrite: (u: string, a: any, session: any, currency: string) => executeXAdsWrite(u, a, session, currency, {
    ...guard(), spendCeilingPolicy: () => null, listAll: jest.fn().mockResolvedValue([{ id: 'fi1', entity_status: 'ACTIVE', currency: 'USD', funded_amount_local_micro: 1 }]),
    request: jest.fn(async ({ path }: any) => ({ data: { id: path.split('/').pop(), name: 'Launch', entity_status: 'ACTIVE', currency: 'USD', campaign_id: 'c1', daily_budget_amount_local_micro: 5_000_000 } })),
  } as any),
} as any);

const linkedin = (args: any): Promise<any> => handleLinkedInAdsToolkitCall(caller, { toolName: 'linkedin_ads_write', args }, {
  ...gateway('linkedin_ads', '5001', { account_type: 'ad_account', scopes: ['rw_ads'], refresh_token: 'r', token_expires_at: NOW + 1e9 }),
  writesEnabled: () => true,
  throttle: { check: () => ({ allowed: true, resetInMs: 0 }) },
  getToken: async () => ({ accessToken: 'token-0123456789', fresh: false }),
  executeWrite: (u: string, a: any, session: any) => executeLinkedInAdsWrite(u, a, session, {
    ...guard(), spendCeiling: () => null, writesEnabled: () => true,
    api: {
      getCampaignGroup: async () => ({ success: true, status: 200, data: { id: 70417, name: 'Launch', status: 'DRAFT' } }),
      getCampaign: async () => ({ success: true, status: 200, data: { id: 81123, name: 'Search', status: 'DRAFT', runSchedule: { start: NOW, end: NOW + 9e9 } } }),
    },
  } as any),
} as any);

const YOUTUBE_CREATE = {
  entity_type: 'CAMPAIGN', action: 'CREATE', name: 'Launch', amount: 25, bidding_strategy: 'MAXIMIZE_CLICKS', contains_eu_political_advertising: false,
  location_target_ids: [2840], language_ids: [1000], final_url: 'https://shop.example.com/', business_name: 'Shop', logo_asset_resource_name: `customers/${CID}/assets/77`,
  video_ids: ['dQw4w9WgXcQ'], headlines: ['Shop now'], long_headlines: ['Shop the sale now'], descriptions: ['Free delivery'],
};
const LINKEDIN_RENAME = { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_id: '81123', name: 'New' };
const GOOGLE_RENAME = { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: CAMPAIGN, name: 'New' };

type Call = (args: any) => Promise<any>;
const cases: Array<[string, Call, Record<string, any>, Record<string, null>]> = [
  ['Google rename, status', google, GOOGLE_RENAME, { status: null, target_search_network: null, headlines: null, confirm: null, preview_token: null }],
  ['Google negative keyword, the other parent', google, { entity_type: 'KEYWORD', action: 'ADD_NEGATIVE', campaign_resource_name: CAMPAIGN, keywords: [{ text: 'free', matchType: 'BROAD' }] }, { ad_group_resource_name: null }],
  ['Google campaign without a bid target', google, { entity_type: 'CAMPAIGN', action: 'CREATE', name: 'New', type: 'SEARCH', budget_resource_name: `customers/${CID}/campaignBudgets/55`, bidding_strategy: 'MAXIMIZE_CONVERSIONS', location_target_ids: [2840] }, { bidding_strategy_target: null, bidding_strategy_resource_name: null, brand_business_name: null }],
  ['YouTube campaign, target CPA and audience', youtube, YOUTUBE_CREATE, { target_cpa: null, age_ranges: null, genders: null, status: null }],
  ['X campaign, budgets and dates', x, { entity_type: 'CAMPAIGN', action: 'CREATE', name: 'New', funding_instrument_id: 'fi1' }, { daily_budget: null, total_budget: null, start_time: null, end_time: null, account_id: null }],
  ['X line item edit, bid', x, { entity_type: 'LINE_ITEM', action: 'UPDATE', line_item_id: 'l1', name: 'New' }, { bid_amount: null, daily_budget: null }],
  ['LinkedIn rename, settings of other changes', linkedin, LINKEDIN_RENAME, { post_urn: null, daily_budget: null, start_time: null, account_id: null }],
  ['LinkedIn new group without an end', linkedin, { entity_type: 'CAMPAIGN_GROUP', action: 'CREATE', name: 'New', start_time: '2027-01-05T09:00:00Z' }, { end_time: null, total_budget: null }],
];

describe('ENG-3972 null in a change', () => {
  it.each(cases)('%s: null gives the same as leaving it out', async (_name, call, args, nulls) => {
    const without = await call(args);
    expect(without.preview_token ?? without.kind).toBeTruthy();
    expect(await call({ ...args, ...nulls })).toEqual(without);
  });

  it('a preview made with null can be confirmed without it: both have the same token', async () => {
    expect((await linkedin({ ...LINKEDIN_RENAME, post_urn: null })).preview_token).toBe((await linkedin(LINKEDIN_RENAME)).preview_token);
  });

  it.each<[string, Call, Record<string, any>, Record<string, null>]>([
    ['Google', google, { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: CAMPAIGN }, { name: null, status: null }],
    ['YouTube', youtube, { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: CAMPAIGN }, { status: null, amount: null }],
    ['X', x, { entity_type: 'LINE_ITEM', action: 'UPDATE', line_item_id: 'l1' }, { name: null, bid_amount: null }],
    ['LinkedIn', linkedin, { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_id: '81123' }, { name: null, daily_budget: null }],
  ])('%s: an edit with only null is refused as an empty one', async (_name, call, args, nulls) => {
    const empty = await call(args).catch((e) => e);
    expect(empty.message).toMatch(/requires status|status must be ENABLED|needs name/);
    expect(await call({ ...args, ...nulls }).catch((e) => e)).toEqual(empty);
  });

  it('a name the tool does not have is still named, also with null', async () => {
    await expect(google({ ...GOOGLE_RENAME, budegt: null })).rejects.toThrow(/Not allowed: budegt/);
    await expect(google({ ...GOOGLE_RENAME, mode: null })).rejects.toThrow(/Not allowed: mode/); // a setting of the reporting tool
    await expect(youtube({ ...YOUTUBE_CREATE, date_range: null })).rejects.toThrow(/Not allowed: date_range/); // of the read tool
    await expect(youtube({ ...YOUTUBE_CREATE, budegt: null })).rejects.toThrow(/Not allowed: budegt/);
    await expect(linkedin({ ...LINKEDIN_RENAME, budegt: null })).rejects.toThrow(/does not accept: budegt/);
  });

  it('LinkedIn: end_time null in an edit is still refused, because it can mean "remove the end date"', async () => {
    await expect(linkedin({ ...LINKEDIN_RENAME, start_time: '2027-01-05T09:00:00Z', end_time: null })).rejects.toThrow(/end_time must be an ISO 8601/);
  });

  it('a Google campaign with null locations says in the preview that it can serve in every country', async () => {
    const r = await google({ entity_type: 'CAMPAIGN', action: 'CREATE', name: 'New', type: 'SEARCH', budget_resource_name: `customers/${CID}/campaignBudgets/55`, bidding_strategy: 'MAXIMIZE_CONVERSIONS', location_target_ids: null });
    expect(r.preview).toContain('can serve in every country');
  });
});
