/**
 * ENG-3940: campaigns and asset groups that Google never accepts are refused before the preview, so nobody approves them
 * for nothing. Google's own answers (validateOnly, 2026-12-28) are what each list below comes from.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { executeGoogleToolkitWrite, type GoogleToolkitWriteDeps } from '../mcp/googleToolkitWrites';
import { zomaErrorNextStep } from '../mcp/zomaNextStep';

const C = 'customers/1234567890';
const OWN = `${C}/campaignBudgets/1`;
const SHARED = `${C}/campaignBudgets/2`;
const PMAX = `${C}/campaigns/88`;
const [LOGO, SQUARE, LANDSCAPE] = [1, 2, 3].map((n) => `${C}/assets/${n}`);

const state: Record<string, unknown> = {
  [OWN]: { resourceName: OWN, name: 'Own', amountMicros: 20_000_000, explicitlyShared: false, referenceCount: 0 },
  [SHARED]: { resourceName: SHARED, name: 'Shared', amountMicros: 20_000_000, explicitlyShared: true, referenceCount: 1 },
  [PMAX]: { resourceName: PMAX, name: 'PMax', status: 'PAUSED', budget: OWN, channelType: 'PERFORMANCE_MAX' },
  [LOGO]: { resourceName: LOGO, type: 'IMAGE', name: 'logo' },
};
const dispatch = jest.fn();
const deps = {
  assertReady: async () => undefined,
  read: async (_u: string, _c: string, kind: string, name: string) => (kind === 'campaign_brand' ? { businessName: 'Acme', logoAssets: [LOGO] } : state[name] ?? null),
  dispatch,
  spendCeilingPolicy: () => null,
  secret: () => 'test-secret',
  now: () => 1_800_000_000_000,
  consumedTokens: new Map(),
} as unknown as GoogleToolkitWriteDeps;

const preview = (args: Record<string, unknown>): Promise<any> => executeGoogleToolkitWrite('u1', { customer_id: '1234567890', action: 'CREATE', ...args }, 'USD', deps);
const campaign = (type: 'SEARCH' | 'PERFORMANCE_MAX', budget: string, strategy: string, target?: number) => preview({
  entity_type: 'CAMPAIGN', name: 'New', type, budget_resource_name: budget, bidding_strategy: strategy, bidding_strategy_target: target, location_target_ids: [2840],
  ...(type === 'PERFORMANCE_MAX' ? { brand_business_name: 'Acme', brand_logo_asset_resource_name: LOGO } : {}),
});
const assetGroup = (over: Record<string, unknown> = {}) => preview({
  entity_type: 'ASSET_GROUP', name: 'Group', campaign_resource_name: PMAX, final_url: 'https://example.com',
  headlines: ['One', 'Two', 'Three'], long_headlines: ['A long headline'], descriptions: ['First description', 'Second description'],
  square_image_assets: [SQUARE], landscape_image_assets: [LANDSCAPE], logo_assets: [], ...over,
});

afterEach(() => { expect(dispatch).not.toHaveBeenCalled(); });

describe('ENG-3940: refused before the preview', () => {
  it.each([['TARGET_SPEND', undefined], ['MANUAL_CPC', undefined], ['TARGET_IMPRESSION_SHARE', 0.5]])('Performance Max with %s', async (strategy, target) => {
    await expect(campaign('PERFORMANCE_MAX', OWN, strategy, target)).rejects
      .toThrow(`Performance Max does not take ${strategy}. Use MAXIMIZE_CONVERSIONS or MAXIMIZE_CONVERSION_VALUE. Nothing was sent.`);
  });

  it.each([['MAXIMIZE_CONVERSIONS', undefined], ['MAXIMIZE_CONVERSION_VALUE', undefined], ['TARGET_CPA', 20], ['TARGET_ROAS', 3]])('Performance Max with %s on a shared budget', async (strategy, target) => {
    await expect(campaign('PERFORMANCE_MAX', SHARED, strategy, target)).rejects
      .toThrow('This budget is shared, and Performance Max needs its own. Create one with BUDGET CREATE without explicitly_shared. Nothing was sent.');
  });

  it.each(['MAXIMIZE_CONVERSIONS', 'MAXIMIZE_CONVERSION_VALUE'])('Search with %s and no target on a shared budget', async (strategy) => {
    await expect(campaign('SEARCH', SHARED, strategy)).rejects
      .toThrow(`This budget is shared, and Google does not allow ${strategy} without a target on a shared budget. Set bidding_strategy_target or use a budget of its own. Nothing was sent.`);
  });

  it.each([['square_image_assets', SQUARE], ['landscape_image_assets', LANDSCAPE], ['logo_assets', LOGO]])('an asset group with the same asset twice in %s', async (field, asset) => {
    const message = `${field} contains the same asset twice. Nothing was sent.`;
    await expect(assetGroup({ [field]: [asset, asset] })).rejects.toThrow(message);
    expect(zomaErrorNextStep(message)).toContain('Fix what the error above names');
  });
});

describe('ENG-3940: what Google accepts still gets its preview', () => {
  it.each([
    ['SEARCH', OWN, 'MAXIMIZE_CONVERSIONS', undefined], ['SEARCH', OWN, 'TARGET_SPEND', undefined], ['SEARCH', OWN, 'MANUAL_CPC', undefined],
    ['SEARCH', SHARED, 'MAXIMIZE_CONVERSIONS', 20], ['SEARCH', SHARED, 'MAXIMIZE_CONVERSION_VALUE', 3], ['SEARCH', SHARED, 'TARGET_SPEND', undefined],
    ['SEARCH', SHARED, 'MANUAL_CPC', undefined], ['SEARCH', SHARED, 'TARGET_IMPRESSION_SHARE', 0.5], ['SEARCH', SHARED, 'TARGET_CPA', 20],
    ['PERFORMANCE_MAX', OWN, 'MAXIMIZE_CONVERSIONS', undefined], ['PERFORMANCE_MAX', OWN, 'MAXIMIZE_CONVERSION_VALUE', undefined], ['PERFORMANCE_MAX', OWN, 'TARGET_ROAS', 3],
  ] as const)('%s on %s with %s (target %s)', async (type, budget, strategy, target) => {
    expect((await campaign(type, budget, strategy, target)).status).toBe('PREVIEW');
  });

  it('an asset group that uses one image in two different lists', async () => {
    expect((await assetGroup({ landscape_image_assets: [SQUARE] })).status).toBe('PREVIEW');
  });
});
