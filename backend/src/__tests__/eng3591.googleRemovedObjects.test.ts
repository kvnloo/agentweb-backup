/**
 * ENG-3591: Google Ads still returns a removed campaign, ad group, ad, keyword, asset group or budget when it is read
 * by resource name, but refuses every change to it. google_ads_write must say so before anyone approves a preview.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { executeGoogleToolkitWrite, type GoogleToolkitWriteDeps } from '../mcp/googleToolkitWrites';

const CID = '1234567890';
const at = (path: string) => `customers/${CID}/${path}`;
const BUDGET = at('campaignBudgets/55');
const CAMPAIGN = at('campaigns/77');
const PMAX = at('campaigns/88');
const AD_GROUP = at('adGroups/66');
const KEYWORD = at('adGroupCriteria/66~501');
const AD = at('adGroupAds/66~701');
const ASSET_GROUP = at('assetGroups/301');

function setup(removed?: string) {
  const objects: Record<string, any> = {
    [BUDGET]: { name: 'Daily', amountMicros: 20_000_000, explicitlyShared: false, referenceCount: 0, status: 'ENABLED' },
    [CAMPAIGN]: { name: 'Search', status: 'PAUSED', budget: BUDGET, channelType: 'SEARCH' },
    [PMAX]: { name: 'PMax', status: 'PAUSED', budget: BUDGET, channelType: 'PERFORMANCE_MAX' },
    [AD_GROUP]: { name: 'Shoes', status: 'PAUSED', campaign: CAMPAIGN },
    [KEYWORD]: { text: 'red shoes', matchType: 'EXACT', status: 'PAUSED', negative: false, adGroup: AD_GROUP },
    [AD]: { status: 'PAUSED', type: 'RESPONSIVE_SEARCH_AD', adGroup: AD_GROUP },
    [ASSET_GROUP]: { name: 'AG', status: 'PAUSED', campaign: PMAX },
  };
  if (removed) objects[removed].status = 'REMOVED';
  const deps: GoogleToolkitWriteDeps = {
    assertReady: async () => undefined,
    read: async (_u, _c, kind, rn) => {
      if (kind === 'ad_group_keywords' || kind === 'campaign_negative_keywords') return [];
      if (kind === 'campaign_brand') return { businessName: 'Acme', logoAssets: [at('assets/1')] };
      return objects[rn] ? { resourceName: rn, ...objects[rn] } : null;
    },
    dispatch: jest.fn(),
    spendCeilingPolicy: () => ({ maxDailyBudget: 500_000_000 }),
    secret: () => 's',
    now: () => Date.parse('2026-12-23T15:00:00Z'),
    consumedTokens: { consume: jest.fn() } as any,
    shadowClassify: () => undefined,
    youtubeRulesOn: () => false,
  };
  return deps;
}

const enable = { action: 'UPDATE', status: 'ENABLED' };
const keywords = [{ text: 'blue shoes', matchType: 'EXACT' }];
const rsa = { headlines: ['One', 'Two', 'Three'], descriptions: ['First text', 'Second text'], final_url: 'https://shop.com' };
const assetGroup = {
  name: 'New', final_url: 'https://shop.com', headlines: ['One', 'Two', 'Three'], long_headlines: ['Long one'], descriptions: ['First text', 'Second text'],
  square_image_assets: [at('assets/2')], landscape_image_assets: [at('assets/3')],
};

/** what, the removed object, the call, and how the refusal names it */
const CASES: Array<[string, string, Record<string, unknown>, string]> = [
  ['enable a removed campaign', CAMPAIGN, { entity_type: 'CAMPAIGN', ...enable, campaign_resource_name: CAMPAIGN }, 'campaign'],
  ['pause a removed campaign', CAMPAIGN, { entity_type: 'CAMPAIGN', action: 'UPDATE', status: 'PAUSED', campaign_resource_name: CAMPAIGN }, 'campaign'],
  ['rename a removed campaign', CAMPAIGN, { entity_type: 'CAMPAIGN', action: 'UPDATE', name: 'New', campaign_resource_name: CAMPAIGN }, 'campaign'],
  ['change the bid of a removed ad group', AD_GROUP, { entity_type: 'AD_GROUP', action: 'UPDATE', cpc_bid: 2, ad_group_resource_name: AD_GROUP }, 'ad group'],
  ['edit a removed ad', AD, { entity_type: 'AD', action: 'UPDATE', ad_resource_name: AD, headlines: rsa.headlines }, 'ad'],
  ['enable a removed keyword', KEYWORD, { entity_type: 'KEYWORD', ...enable, criterion_resource_name: KEYWORD }, 'keyword'],
  ['enable a removed asset group', ASSET_GROUP, { entity_type: 'ASSET_GROUP', ...enable, asset_group_resource_name: ASSET_GROUP }, 'asset group'],
  ['change a removed budget', BUDGET, { entity_type: 'BUDGET', action: 'UPDATE', budget_resource_name: BUDGET, amount: 25 }, 'budget'],
  ['create a campaign on a removed budget', BUDGET, { entity_type: 'CAMPAIGN', action: 'CREATE', name: 'New', type: 'SEARCH', budget_resource_name: BUDGET, bidding_strategy: 'MAXIMIZE_CONVERSIONS' }, 'budget'],
  ['create an ad group in a removed campaign', CAMPAIGN, { entity_type: 'AD_GROUP', action: 'CREATE', name: 'New', type: 'SEARCH_STANDARD', campaign_resource_name: CAMPAIGN }, 'campaign'],
  ['exclude keywords in a removed campaign', CAMPAIGN, { entity_type: 'KEYWORD', action: 'ADD_NEGATIVE', campaign_resource_name: CAMPAIGN, keywords }, 'campaign'],
  ['add keywords to a removed ad group', AD_GROUP, { entity_type: 'KEYWORD', action: 'ADD', ad_group_resource_name: AD_GROUP, keywords }, 'ad group'],
  ['create an ad in a removed ad group', AD_GROUP, { entity_type: 'AD', action: 'CREATE', ad_group_resource_name: AD_GROUP, ...rsa }, 'ad group'],
  ['create an asset group in a removed campaign', PMAX, { entity_type: 'ASSET_GROUP', action: 'CREATE', campaign_resource_name: PMAX, ...assetGroup }, 'campaign'],
  ['enable an ad in a removed ad group', AD_GROUP, { entity_type: 'AD', ...enable, ad_resource_name: AD }, 'ad'],
  ['enable a keyword in a removed campaign', CAMPAIGN, { entity_type: 'KEYWORD', ...enable, criterion_resource_name: KEYWORD }, 'keyword'],
];

const run = (args: Record<string, unknown>, removed?: string) => {
  const deps = setup(removed);
  return { deps, result: executeGoogleToolkitWrite('u1', { customer_id: CID, ...args }, 'USD', deps) };
};

describe('ENG-3591 google_ads_write and objects removed in Google Ads', () => {
  it.each(CASES)('refuses to %s, before a preview', async (_what, removed, args, noun) => {
    const { deps, result } = run(args, removed);
    await expect(result).rejects.toThrow(`This ${noun} (or the campaign or ad group it belongs to) is removed in Google Ads and cannot be changed. Nothing was sent.`);
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  it.each(CASES)('still previews the same call when nothing is removed (%s)', async (_what, _removed, args) => {
    await expect(run(args).result).resolves.toMatchObject({ status: 'PREVIEW', preview_token: expect.any(String) });
  });
});
