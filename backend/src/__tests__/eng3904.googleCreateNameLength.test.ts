/**
 * ENG-3904: Google refuses a budget, campaign or ad group name over 255 characters and an asset group name over 128.
 * google_ads_write must refuse it before anyone approves a preview, for a new object as for a rename.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { executeGoogleToolkitWrite, type GoogleToolkitWriteDeps } from '../mcp/googleToolkitWrites';

const CID = '1234567890';
const at = (path: string) => `customers/${CID}/${path}`;
const BUDGET = at('campaignBudgets/55');
const CAMPAIGN = at('campaigns/77');
const PMAX = at('campaigns/88');

const OBJECTS: Record<string, any> = {
  [BUDGET]: { name: 'Daily', amountMicros: 20_000_000, explicitlyShared: false, referenceCount: 0, status: 'ENABLED' },
  [CAMPAIGN]: { name: 'Search', status: 'PAUSED', budget: BUDGET, channelType: 'SEARCH' },
  [PMAX]: { name: 'PMax', status: 'PAUSED', budget: BUDGET, channelType: 'PERFORMANCE_MAX' },
};

const run = (args: Record<string, unknown>) => {
  const deps: GoogleToolkitWriteDeps = {
    assertReady: async () => undefined,
    read: jest.fn(async (_u, _c, kind, rn) => {
      if (kind === 'campaign_brand') return { businessName: 'Acme', logoAssets: [at('assets/1')] };
      return OBJECTS[rn] ? { resourceName: rn, ...OBJECTS[rn] } : null;
    }) as any,
    dispatch: jest.fn(),
    spendCeilingPolicy: () => ({ maxDailyBudget: 500_000_000 }),
    secret: () => 's',
    now: () => Date.parse('2026-12-27T15:00:00Z'),
    consumedTokens: { consume: jest.fn() } as any,
    shadowClassify: () => undefined,
    youtubeRulesOn: () => false,
  };
  return { deps, result: executeGoogleToolkitWrite('u1', { customer_id: CID, action: 'CREATE', ...args }, 'USD', deps) };
};

/** entity_type, the longest name Google takes, the rest of the call */
const CASES: Array<[string, number, Record<string, unknown>]> = [
  ['BUDGET', 255, { amount: 25 }],
  ['CAMPAIGN', 255, { type: 'SEARCH', budget_resource_name: BUDGET, bidding_strategy: 'MAXIMIZE_CONVERSIONS' }],
  ['AD_GROUP', 255, { type: 'SEARCH_STANDARD', campaign_resource_name: CAMPAIGN }],
  ['ASSET_GROUP', 128, {
    campaign_resource_name: PMAX, final_url: 'https://shop.com', headlines: ['One', 'Two', 'Three'], long_headlines: ['Long one'],
    descriptions: ['First text', 'Second text'], square_image_assets: [at('assets/2')], landscape_image_assets: [at('assets/3')],
  }],
];

describe('ENG-3904 google_ads_write CREATE and the length of the name', () => {
  it.each(CASES)('%s: refuses a name over %i characters before anything is read or sent', async (entity_type, max, rest) => {
    const { deps, result } = run({ entity_type, name: 'n'.repeat(max + 1), ...rest });
    await expect(result).rejects.toThrow(`name must be a non-empty string of at most ${max} characters.`);
    expect(deps.read).not.toHaveBeenCalled();
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  it.each(CASES)('%s: still previews a name of exactly %i characters', async (entity_type, max, rest) => {
    await expect(run({ entity_type, name: 'n'.repeat(max), ...rest }).result).resolves.toMatchObject({ status: 'PREVIEW', preview_token: expect.any(String) });
  });

  it.each(CASES)('%s: a trailing space counts, because it is sent too', async (entity_type, max, rest) => {
    await expect(run({ entity_type, name: `${'n'.repeat(max)} `, ...rest }).result).rejects.toThrow(`at most ${max} characters`);
  });

  it.each(CASES)('%s: an empty name keeps its own sentence', async (entity_type, _max, rest) => {
    await expect(run({ entity_type, name: ' ', ...rest }).result).rejects.toThrow(`${entity_type} CREATE requires name.`);
  });

  it('an asset group name in double-width letters counts each letter once', async () => {
    const [, max, rest] = CASES[3];
    await expect(run({ entity_type: 'ASSET_GROUP', name: '\u5e83'.repeat(max), ...rest }).result).resolves.toMatchObject({ status: 'PREVIEW' });
  });
});
