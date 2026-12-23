/**
 * google_ads_write and Demand Gen / Video campaigns. While youtube_ads_write is offered (ZOMA_YOUTUBE_ADS_ENABLED=true) the Google
 * tool never starts, edits or re-budgets such a campaign, and refuses when it cannot tell the campaign type. With the YouTube
 * switch off or in read mode, google_ads_write behaves exactly as it did before YouTube ads existed. All Google calls are mocked.
 */
const queryReporting = jest.fn();
jest.mock('../services/googleAdsService', () => ({ googleAdsService: { queryReporting: (...a: unknown[]) => queryReporting(...a) } }));

import {
  defaultGoogleToolkitWriteDeps, executeGoogleToolkitWrite, YOUTUBE_RESERVED_CAMPAIGN_TYPES, type GoogleToolkitWriteDeps,
} from '../mcp/googleToolkitWrites';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';

const NOW = Date.parse('2026-12-09T00:00:00Z');
const CID = '1234567890';
const BUDGET = `customers/${CID}/campaignBudgets/11`;
const CAMP = `customers/${CID}/campaigns/22`;
const GROUP = `customers/${CID}/adGroups/33`;
const KEYWORD = `customers/${CID}/adGroupCriteria/33~44`;
const GOAL = `customers/${CID}/campaignConversionGoals/22~PURCHASE~WEBSITE`;

function makeDeps(opts: { rulesOn: boolean; campaignType: string; budgetChannelTypes?: string[] | null; failReads?: string[] }) {
  const state: Record<string, Record<string, unknown>> = {
    [BUDGET]: { resourceName: BUDGET, name: 'Daily', amountMicros: 10_000_000, explicitlyShared: false, referenceCount: 1, status: 'ENABLED', channelTypes: opts.budgetChannelTypes },
    [CAMP]: { resourceName: CAMP, name: 'Camp', status: 'PAUSED', budget: BUDGET, channelType: opts.campaignType },
    [GROUP]: { resourceName: GROUP, name: 'Group', status: 'PAUSED', campaign: CAMP },
    [KEYWORD]: { resourceName: KEYWORD, status: 'PAUSED', adGroup: GROUP, negative: false, text: 'shoes', matchType: 'BROAD' },
    [GOAL]: { resourceName: GOAL, campaign: CAMP, name: 'Camp', category: 'PURCHASE', origin: 'WEBSITE', biddable: true },
  };
  const deps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    read: jest.fn(async (_u: string, _c: string, _k: string, rn: string) => {
      if (opts.failReads?.includes(rn)) throw new Error('read failed');
      return state[rn] ? JSON.parse(JSON.stringify(state[rn])) : null;
    }),
    dispatch: jest.fn(async () => ({ success: true, message: 'ok' })),
    resolveImageUrl: jest.fn(),
    spendCeilingPolicy: () => null,
    secret: () => 'test-secret',
    now: () => NOW,
    consumedTokens: new Map(),
    youtubeRulesOn: () => opts.rulesOn,
  };
  return deps as GoogleToolkitWriteDeps;
}

const budgetUpdate = { customer_id: CID, entity_type: 'BUDGET', action: 'UPDATE', budget_resource_name: BUDGET, amount: 12 };
const groupCreate = { customer_id: CID, entity_type: 'AD_GROUP', action: 'CREATE', name: 'New group', campaign_resource_name: CAMP, type: 'SEARCH_STANDARD' };
const enableCampaign = { customer_id: CID, entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: CAMP, status: 'ENABLED' };
const pauseCampaign = { ...enableCampaign, status: 'PAUSED' };
const enableGroup = { customer_id: CID, entity_type: 'AD_GROUP', action: 'UPDATE', ad_group_resource_name: GROUP, status: 'ENABLED' };
const enableKeyword = { customer_id: CID, entity_type: 'KEYWORD', action: 'UPDATE', criterion_resource_name: KEYWORD, status: 'ENABLED' };
const pauseKeyword = { ...enableKeyword, status: 'PAUSED' };

const preview = (d: GoogleToolkitWriteDeps, args: Record<string, unknown>) => executeGoogleToolkitWrite('u1', args, 'USD', d) as Promise<{ status: string }>;

describe('google_ads_write and Demand Gen / Video campaigns, YouTube switch on', () => {
  it.each([
    ['BUDGET UPDATE', budgetUpdate, { budgetChannelTypes: ['DEMAND_GEN'] }],
    ['AD_GROUP CREATE', groupCreate, {}],
    ['CAMPAIGN enable', enableCampaign, {}],
    ['AD_GROUP enable', enableGroup, {}],
    ['KEYWORD enable', enableKeyword, {}],
  ])('refuses %s on a Demand Gen campaign and sends nothing', async (_label, args, extra) => {
    const d = makeDeps({ rulesOn: true, campaignType: 'DEMAND_GEN', ...extra });
    await expect(preview(d, args)).rejects.toThrow(/Demand Gen \(YouTube\) campaign.*youtube_ads_write/);
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it('refuses to change a classic Video campaign and says the API cannot', async () => {
    const d = makeDeps({ rulesOn: true, campaignType: 'VIDEO' });
    await expect(preview(d, enableCampaign)).rejects.toThrow(/classic Video campaign/);
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it('still changes Search campaigns', async () => {
    const d = makeDeps({ rulesOn: true, campaignType: 'SEARCH', budgetChannelTypes: ['SEARCH'] });
    expect((await preview(d, enableCampaign)).status).toBe('PREVIEW');
    expect((await preview(d, budgetUpdate)).status).toBe('PREVIEW');
    expect((await preview(d, groupCreate)).status).toBe('PREVIEW');
  });

  it('fails closed when the campaign type of an ad group or keyword cannot be read', async () => {
    const campaignUnreadable = makeDeps({ rulesOn: true, campaignType: 'DEMAND_GEN', failReads: [CAMP] });
    await expect(preview(campaignUnreadable, enableGroup)).rejects.toThrow(/Could not check which kind of campaign/);
    const groupUnreadable = makeDeps({ rulesOn: true, campaignType: 'DEMAND_GEN', failReads: [GROUP] });
    await expect(preview(groupUnreadable, enableKeyword)).rejects.toThrow(/Could not check which kind of campaign/);
    for (const d of [campaignUnreadable, groupUnreadable]) expect(d.dispatch).not.toHaveBeenCalled();
  });

  it('fails closed when the campaigns using a budget cannot be read', async () => {
    const d = makeDeps({ rulesOn: true, campaignType: 'SEARCH', budgetChannelTypes: null });
    await expect(preview(d, budgetUpdate)).rejects.toThrow(/Could not check which campaigns use this budget/);
  });

  it('keeps a plain pause open, whatever the campaign type or lookup state', async () => {
    const demandGen = makeDeps({ rulesOn: true, campaignType: 'DEMAND_GEN' });
    expect((await preview(demandGen, pauseCampaign)).status).toBe('PREVIEW');
    const unreadable = makeDeps({ rulesOn: true, campaignType: 'DEMAND_GEN', failReads: [CAMP, GROUP] });
    expect((await preview(unreadable, pauseKeyword)).status).toBe('PREVIEW');
  });
});

describe('google_ads_write with the YouTube switch off or in read mode behaves as before', () => {
  it.each([
    ['BUDGET UPDATE', budgetUpdate, { budgetChannelTypes: ['DEMAND_GEN'] }],
    ['AD_GROUP CREATE', groupCreate, {}],
    ['CAMPAIGN enable', enableCampaign, {}],
    ['AD_GROUP enable', enableGroup, {}],
    ['KEYWORD enable', enableKeyword, {}],
  ])('does not refuse %s on a Demand Gen campaign', async (_label, args, extra) => {
    const d = makeDeps({ rulesOn: false, campaignType: 'DEMAND_GEN', ...extra });
    expect((await preview(d, args)).status).toBe('PREVIEW');
  });

  // Verified once against origin/main's googleToolkitWrites.ts: same reads, same previews.
  it.each([
    ['BUDGET UPDATE', budgetUpdate, [BUDGET]],
    ['AD_GROUP CREATE', groupCreate, [CAMP]],
    ['CAMPAIGN enable', enableCampaign, [CAMP, BUDGET]],
    ['CAMPAIGN pause', pauseCampaign, [CAMP]],
    ['AD_GROUP enable', enableGroup, [GROUP, CAMP, BUDGET]],
    ['KEYWORD enable', enableKeyword, [KEYWORD, GROUP, CAMP, BUDGET]],
    ['KEYWORD pause', pauseKeyword, [KEYWORD]],
  ])('%s reads only what it read before YouTube ads existed', async (_label, args, reads) => {
    const d = makeDeps({ rulesOn: false, campaignType: 'DEMAND_GEN', budgetChannelTypes: null });
    await preview(d, args);
    expect((d.read as jest.Mock).mock.calls.map((c) => c[3])).toEqual(reads);
  });
});

describe('the default reader and the budget channel types', () => {
  const ENV_KEYS = ['ZOMA_GOOGLE_ENABLED', 'ZOMA_YOUTUBE_ADS_ENABLED'] as const;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    queryReporting.mockReset();
  });
  afterEach(() => {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  const budgetRow = { campaignBudget: { resourceName: BUDGET, name: 'Daily', amountMicros: '10000000', referenceCount: 2, status: 'ENABLED' } };
  const typeRows = (...types: string[]) => types.map((t) => ({ campaign: { advertisingChannelType: t } }));
  function script(rows: unknown[]) {
    queryReporting.mockImplementation(async (_u: string, _c: string, gaql: string) => (gaql.includes('FROM campaign_budget') ? [budgetRow] : rows));
  }

  it('off or read: one query only, the same as before YouTube ads', async () => {
    for (const value of [undefined, 'read']) {
      process.env.ZOMA_GOOGLE_ENABLED = 'true';
      if (value) process.env.ZOMA_YOUTUBE_ADS_ENABLED = value; else delete process.env.ZOMA_YOUTUBE_ADS_ENABLED;
      queryReporting.mockReset();
      script(typeRows('DEMAND_GEN'));
      const budget = await defaultGoogleToolkitWriteDeps.read('u1', CID, 'budget', BUDGET);
      expect(queryReporting).toHaveBeenCalledTimes(1);
      expect(budget).not.toHaveProperty('channelTypes');
    }
  });

  it('on: reads the campaign types, sorted and without duplicates whatever order Google answers in', async () => {
    process.env.ZOMA_GOOGLE_ENABLED = 'true';
    process.env.ZOMA_YOUTUBE_ADS_ENABLED = 'true';
    script(typeRows('SEARCH', 'PERFORMANCE_MAX', 'SEARCH'));
    const a = await defaultGoogleToolkitWriteDeps.read('u1', CID, 'budget', BUDGET);
    script(typeRows('PERFORMANCE_MAX', 'SEARCH'));
    const b = await defaultGoogleToolkitWriteDeps.read('u1', CID, 'budget', BUDGET);
    expect(a.channelTypes).toEqual(['PERFORMANCE_MAX', 'SEARCH']);
    expect(b.channelTypes).toEqual(a.channelTypes);
  });

  it('on: a failed campaign-type query is null, which the write path refuses', async () => {
    process.env.ZOMA_GOOGLE_ENABLED = 'true';
    process.env.ZOMA_YOUTUBE_ADS_ENABLED = 'true';
    queryReporting.mockImplementation(async (_u: string, _c: string, gaql: string) => {
      if (gaql.includes('FROM campaign_budget')) return [budgetRow];
      throw new Error('boom');
    });
    expect((await defaultGoogleToolkitWriteDeps.read('u1', CID, 'budget', BUDGET)).channelTypes).toBeNull();
  });
});

describe('the reserved campaign types', () => {
  it('match the read service list, so the two cannot drift', async () => {
    jest.resetModules();
    jest.doMock('../services/googleAdsService', () => ({ googleAdsService: {} }));
    const { YOUTUBE_CAMPAIGN_TYPES } = await import('../services/youtubeAdsReadService');
    expect([...YOUTUBE_RESERVED_CAMPAIGN_TYPES].sort()).toEqual([...YOUTUBE_CAMPAIGN_TYPES].sort());
  });

  it('a refusal is a MetaToolkitRefusal, which the gateway reports as a tool-level refusal', async () => {
    const d = makeDeps({ rulesOn: true, campaignType: 'DEMAND_GEN' });
    await expect(preview(d, enableCampaign)).rejects.toBeInstanceOf(MetaToolkitRefusal);
  });
});

describe('without an injected gate, production follows ZOMA_YOUTUBE_ADS_ENABLED', () => {
  const keys = ['ZOMA_GOOGLE_ENABLED', 'ZOMA_YOUTUBE_ADS_ENABLED'] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  const depsWithoutGate = () => {
    const d = makeDeps({ rulesOn: false, campaignType: 'DEMAND_GEN' });
    delete (d as { youtubeRulesOn?: unknown }).youtubeRulesOn; // what production passes
    return d;
  };

  it('"true" with Google on refuses enabling a Demand Gen campaign', async () => {
    process.env.ZOMA_GOOGLE_ENABLED = 'true';
    process.env.ZOMA_YOUTUBE_ADS_ENABLED = 'true';
    const d = depsWithoutGate();
    await expect(preview(d, enableCampaign)).rejects.toThrow(/Demand Gen \(YouTube\) campaign/);
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it.each(['read', undefined])('%s: enabling a Demand Gen campaign previews as it did before YouTube ads', async (value) => {
    process.env.ZOMA_GOOGLE_ENABLED = 'true';
    if (value === undefined) delete process.env.ZOMA_YOUTUBE_ADS_ENABLED;
    else process.env.ZOMA_YOUTUBE_ADS_ENABLED = value;
    expect((await preview(depsWithoutGate(), enableCampaign)).status).toBe('PREVIEW');
  });
});

describe('CAMPAIGN_CONVERSION_GOAL UPDATE changes bidding, so it follows the same campaign-type rule', () => {
  const goalUpdate = { customer_id: CID, entity_type: 'CAMPAIGN_CONVERSION_GOAL', action: 'UPDATE', resource_name: GOAL, biddable: false };

  it.each([['DEMAND_GEN', /Demand Gen \(YouTube\) campaign/], ['VIDEO', /classic Video campaign/]])('switch on: refused for a %s campaign before any preview', async (type, message) => {
    const d = makeDeps({ rulesOn: true, campaignType: type });
    await expect(preview(d, goalUpdate)).rejects.toThrow(message);
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it('switch on: a goal whose campaign type cannot be read is refused, not previewed', async () => {
    const d = makeDeps({ rulesOn: true, campaignType: 'SEARCH', failReads: [CAMP] });
    await expect(preview(d, goalUpdate)).rejects.toThrow(/Could not check which kind of campaign/);
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it('switch on: a Search campaign goal still previews', async () => {
    expect((await preview(makeDeps({ rulesOn: true, campaignType: 'SEARCH' }), goalUpdate)).status).toBe('PREVIEW');
  });

  it('switch off: no campaign type is read for the goal and a Demand Gen goal previews as it did before YouTube ads', async () => {
    const d = makeDeps({ rulesOn: false, campaignType: 'DEMAND_GEN' });
    expect((await preview(d, goalUpdate)).status).toBe('PREVIEW');
    expect((d.read as jest.Mock).mock.calls.map((c) => c[2])).not.toContain('campaign'); // the existing goal reads are unchanged; no new type lookup
  });
});
