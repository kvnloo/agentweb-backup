/** ENG-3732: an argument the action doesn't use is refused by name. It was dropped, so a preview or an answer covered something else than asked. */
import { assertXAdsToolkitCall, executeXAdsRead } from '../xAdsToolkitManifest';
import { validateXAdsWriteShape } from '../xAdsToolkitWrites';
import { executeLinkedInAdsRead } from '../linkedInAdsToolkitManifest';
import { parseZomaIndustryBenchmarkArgs } from '../zomaIndustryBenchmark';
import { zomaErrorNextStep } from '../zomaNextStep';

const xWrite = (args: Record<string, unknown>) => () => validateXAdsWriteShape({ account_id: '18ce', ...args }, 'USD', true);
const xRead = (args: Record<string, unknown>) => () => assertXAdsToolkitCall('x_ads_read', { account_id: '18ce', ...args }, true);
/** What a LinkedIn read answers, with a LinkedIn that has nothing; `asked` counts the calls that reached it. */
const liRead = async (args: Record<string, unknown>) => {
  let asked = 0;
  const call = async () => { asked += 1; return { success: true, data: { elements: [] } }; };
  const api = new Proxy({ resolveTargetingCriteria: () => ({}) } as any, { get: (own, name) => own[name] ?? call });
  const error = await executeLinkedInAdsRead({ account_id: '1', ...args }, { accountId: '1', accessToken: 't', currency: 'USD' } as any, api)
    .then(() => null, (e: Error) => e.message);
  return { error, asked };
};
const GEO = { facet_urn: 'urn:li:adTargetingFacet:locations', values: ['urn:li:geo:103644278'] };
const LINE_ITEM = { entity_type: 'LINE_ITEM', action: 'CREATE', campaign_id: 'po3a1', name: 'A', objective: 'REACH', daily_budget: 5 };

describe('ENG-3732 X Ads writes', () => {
  it.each([
    ['a new end date', { entity_type: 'LINE_ITEM', action: 'UPDATE', line_item_id: 'y87bn', name: 'B', end_time: '2027-01-31T00:00:00Z' }, 'LINE_ITEM UPDATE does not accept: end_time.'],
    ['a budget on ACTIVATE', { entity_type: 'LINE_ITEM', action: 'ACTIVATE', line_item_id: 'y87bn', daily_budget: 5 }, 'LINE_ITEM ACTIVATE does not accept: daily_budget.'],
    ['a line item on a campaign PAUSE', { entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: 'po3a1', line_item_id: 'y87bn' }, 'CAMPAIGN PAUSE does not accept: line_item_id.'],
    ['an argument no X tool has', { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_id: 'po3a1', name: 'B', frequency_cap: 3 }, 'CAMPAIGN UPDATE does not accept: frequency_cap.'],
    ['an unknown targeting setting', { ...LINE_ITEM, targeting: { keywords: ['ads'], gender: 'female' } }, 'LINE_ITEM CREATE does not accept: targeting.gender.'],
  ])('refuses %s', (_what, args, message) => {
    expect(xWrite(args)).toThrow(message);
  });

  it.each([
    [{ entity_type: 'CAMPAIGN', action: 'CREATE', name: 'A', funding_instrument_id: '1ekv8w', start_time: '2027-01-01T00:00:00Z', end_time: '2027-01-31T00:00:00Z' }],
    [{ entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_id: 'po3a1', name: 'B', daily_budget: 5, total_budget: 50 }],
    [{ entity_type: 'CAMPAIGN', action: 'ACTIVATE', campaign_id: 'po3a1', confirm: true, preview_token: 't' }],
    [{ ...LINE_ITEM, total_budget: 50, bid_amount: 1, placements: ['ALL_ON_TWITTER'], start_time: '2027-01-01T00:00:00Z', end_time: '2027-01-31T00:00:00Z', targeting: { locations: ['96683cc9126741d1'], keywords: ['ads'], follower_lookalike_user_ids: ['1'] } }],
    [{ entity_type: 'LINE_ITEM', action: 'UPDATE', line_item_id: 'y87bn', name: 'B', bid_amount: 1, daily_budget: 5, total_budget: 50 }],
    [{ entity_type: 'LINE_ITEM', action: 'PAUSE', line_item_id: 'y87bn', name: '', targeting: {}, tweet_ids: [], end_time: null }],
    [{ entity_type: 'PROMOTED_TWEET', action: 'CREATE', line_item_id: 'y87bn', tweet_ids: ['1'] }],
    [{ entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'IMAGE', media_url: 'https://example.com/a.png', name: 'A', as_user_id: '1' }],
    [{ entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'IMAGE', media_key: '3_1' }],
    [{ entity_type: 'AD_POST', action: 'CREATE', text: 'Hi', media_keys: ['3_1'], website_url: 'https://example.com', headline: 'A', as_user_id: '1' }],
  ])('still takes every argument the action has, and empty ones: %j', (args) => {
    expect(xWrite(args)).not.toThrow();
  });

  it('keeps the explanation for a budget on a new campaign', () => {
    expect(xWrite({ entity_type: 'CAMPAIGN', action: 'CREATE', name: 'A', funding_instrument_id: '1ekv8w', daily_budget: 5 })).toThrow('X no longer accepts budgets on new campaigns');
  });
});

describe('ENG-3732 reads', () => {
  it('refuses an X filter the action does not use, before X is asked', async () => {
    const fetchImpl = jest.fn();
    await expect(executeXAdsRead({ action: 'LIST_CAMPAIGNS', line_item_ids: ['zzzz9'] }, {
      accountId: '18ce', credentials: { consumerKey: 'a', consumerSecret: 'b', token: 'c', tokenSecret: 'd' }, fetchImpl: fetchImpl as any,
    })).rejects.toThrow('LIST_CAMPAIGNS does not accept: line_item_ids.');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(xRead({ action: 'LIST_PROMOTED_TWEETS', campaign_ids: ['po3a1'] })).toThrow('LIST_PROMOTED_TWEETS does not accept: campaign_ids.');
    expect(xRead({ action: 'GET_STATS', entity: 'CAMPAIGN', entity_ids: ['po3a1'], since: '2026-12-01' })).toThrow('GET_STATS does not accept: since.');
  });

  it.each([
    [{ action: 'LIST_ACCOUNTS', campaign_ids: [], granularity: 'DAY' }],
    [{ action: 'LIST_LINE_ITEMS', campaign_ids: ['po3a1'], line_item_ids: ['y87bn'], limit: 5 }],
    [{ action: 'GET_STATS', entity: 'CAMPAIGN', entity_ids: ['po3a1'], start_date: '2026-12-01', end_date: '2026-12-02', granularity: 'DAY', metric_groups: ['BILLING'] }],
  ])('still takes the X read %j', (args) => {
    expect(xRead(args)).not.toThrow();
  });

  it.each([
    [{ action: 'GET_ANALYTICS', pivot: 'CAMPAIGN', start_date: '2026-12-01', end_date: '2026-12-02', campaign_id: '5' }, 'GET_ANALYTICS does not accept: campaign_id.'],
    [{ action: 'LIST_CAMPAIGNS', campaign_ids: ['5'] }, 'LIST_CAMPAIGNS does not accept: campaign_ids.'],
    [{ action: 'LIST_CAMPAIGN_GROUPS', campaign_group_id: '5' }, 'LIST_CAMPAIGN_GROUPS does not accept: campaign_group_id.'],
  ])('refuses the LinkedIn read %j, before LinkedIn is asked', async (args, error) => {
    expect(await liRead(args)).toEqual({ error, asked: 0 });
  });

  it.each([
    [{ action: 'LIST_CAMPAIGNS', status: ['ACTIVE'], campaign_group_id: '5', campaign_ids: [], time_granularity: 'ALL' }],
    [{ action: 'LIST_CREATIVES', campaign_id: '5' }],
    [{ action: 'SEARCH_TARGETING_ENTITIES', facet_urn: 'urn:li:adTargetingFacet:locations', query: 'us', locale_language: 'en', locale_country: 'US' }],
    [{ action: 'ESTIMATE_AUDIENCE', targeting_include: [GEO], targeting_exclude: [GEO] }],
    [{ action: 'GET_ANALYTICS', pivot: 'CAMPAIGN', time_granularity: 'ALL', start_date: '2026-12-01', end_date: '2026-12-02', fields: ['clicks'], campaign_group_ids: ['1'], campaign_ids: ['5'], creative_ids: ['6'] }],
  ])('still takes the LinkedIn read %j', async (args) => {
    const { error, asked } = await liRead(args);
    expect(error).toBeNull();
    expect(asked).toBeGreaterThan(0); // an id without a row is also looked up (ENG-3826)
  });

  it('refuses an argument the benchmark does not have, and takes its own', () => {
    expect(() => parseZomaIndustryBenchmarkArgs({ campaign_id: '5' })).toThrow('zoma_industry_benchmark does not accept: campaign_id.');
    expect(() => parseZomaIndustryBenchmarkArgs({ account_id: '1', kpi: 'lead', since: '2026-12-01', until: '2026-12-02', campaign_id: '' })).not.toThrow();
  });

  it('tells the agent to correct the call, not to preview or reconnect', () => {
    const next = zomaErrorNextStep('LINE_ITEM UPDATE does not accept: end_time. Nothing was sent.');
    expect(next).toMatch(/^Fix what the error above names, then retry once\./);
  });
});
