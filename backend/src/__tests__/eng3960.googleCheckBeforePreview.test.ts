/**
 * ENG-3960: before a preview, google_ads_write sends the same request to Google with validateOnly. What Google refuses gets
 * no preview, and the check itself can never change anything. The real handler and service run here; only HTTP is replaced.
 */
const mockPost = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { post: (...a: any[]) => mockPost(...a), get: jest.fn() }, post: (...a: any[]) => mockPost(...a), get: jest.fn() }));
jest.mock('../utils/secretsManager', () => ({ getGoogleAdsCredentials: jest.fn().mockResolvedValue({ clientId: 'c', clientSecret: 's', developerToken: 'd' }) }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn(), updateAccountTokens: jest.fn(), getAccountsWithOwnerIncludingOrgShared: jest.fn() }));

import { defaultGoogleToolkitWriteDeps, executeGoogleToolkitWrite, type GoogleToolkitWriteDeps } from '../mcp/googleToolkitWrites';
import { googleAdsService } from '../services/googleAdsService';
import { zomaErrorNextStep } from '../mcp/zomaNextStep';

const CID = '1234567890';
const at = (path: string) => `customers/${CID}/${path}`;
const BUDGET = at('campaignBudgets/55');
const CAMPAIGN = at('campaigns/77');
const GROUP = at('adGroups/88');
const AD = at('adGroupAds/88~9');
const GOAL = at('campaignConversionGoals/77~PURCHASE~WEBSITE');
const OBJECTS: Record<string, any> = {
  [BUDGET]: { name: 'Daily', amountMicros: 20_000_000, explicitlyShared: false, referenceCount: 0, status: 'ENABLED' },
  [CAMPAIGN]: { name: 'Search', status: 'PAUSED', budget: BUDGET, channelType: 'SEARCH' },
  [AD]: { type: 'RESPONSIVE_SEARCH_AD', status: 'PAUSED', adGroup: GROUP, finalUrls: ['https://shop.com'] },
  [GOAL]: { campaign: CAMPAIGN, name: 'Search', category: 'PURCHASE', origin: 'WEBSITE', biddable: true },
  [GROUP]: { name: 'Group', status: 'PAUSED', campaign: CAMPAIGN },
};

const run = (args: Record<string, unknown>, over: Partial<GoogleToolkitWriteDeps> = {}) => executeGoogleToolkitWrite('u1', { customer_id: CID, ...args }, 'USD', {
  assertReady: async () => undefined,
  read: async (_u, _c, kind, rn) => (kind === 'ad_group_keywords' || kind === 'campaign_negative_keywords' ? [] : OBJECTS[rn] ? { resourceName: rn, ...OBJECTS[rn] } : null),
  dispatch: defaultGoogleToolkitWriteDeps.dispatch,
  check: defaultGoogleToolkitWriteDeps.check,
  spendCeilingPolicy: () => ({ maxDailyBudget: 500_000_000 }),
  secret: () => 's',
  now: () => Date.parse('2026-12-28T19:00:00Z'),
  consumedTokens: { consume: jest.fn(async () => true) } as any,
  shadowClassify: () => undefined,
  youtubeRulesOn: () => false,
  ...over,
});

const refusal = (code: Record<string, string>, message: string, status = 400) => Object.assign(new Error(`Request failed with status code ${status}`), {
  response: { status, data: { error: { code: status, details: [{ errors: [{ errorCode: code, message }] }] } } },
});
const mutates = () => mockPost.mock.calls.filter(([url]) => /:mutate$/.test(url));

const CASES: Array<[string, Record<string, unknown>]> = [
  ['new budget', { entity_type: 'BUDGET', action: 'CREATE', name: 'B', amount: 25 }],
  ['budget change', { entity_type: 'BUDGET', action: 'UPDATE', budget_resource_name: BUDGET, amount: 25 }],
  ['new campaign', { entity_type: 'CAMPAIGN', action: 'CREATE', name: 'C', type: 'SEARCH', budget_resource_name: BUDGET, bidding_strategy: 'TARGET_SPEND' }],
  ['new campaign with a location', { entity_type: 'CAMPAIGN', action: 'CREATE', name: 'C', type: 'SEARCH', budget_resource_name: BUDGET, bidding_strategy: 'TARGET_SPEND', location_target_ids: [2840] }],
  ['campaign rename', { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: CAMPAIGN, name: 'D' }],
  ['new ad group', { entity_type: 'AD_GROUP', action: 'CREATE', name: 'G', type: 'SEARCH_STANDARD', campaign_resource_name: CAMPAIGN }],
  ['ad group bid', { entity_type: 'AD_GROUP', action: 'UPDATE', ad_group_resource_name: GROUP, cpc_bid: 2 }],
  ['new keyword', { entity_type: 'KEYWORD', action: 'ADD', ad_group_resource_name: GROUP, keywords: [{ text: 'zoma ads', matchType: 'BROAD' }] }],
  ['negative keyword', { entity_type: 'KEYWORD', action: 'ADD_NEGATIVE', campaign_resource_name: CAMPAIGN, keywords: [{ text: 'free', matchType: 'BROAD' }] }],
  ['conversion goal', { entity_type: 'CAMPAIGN_CONVERSION_GOAL', action: 'UPDATE', resource_name: GOAL, biddable: false }],
  ['new search ad', { entity_type: 'AD', action: 'CREATE', ad_group_resource_name: GROUP, headlines: ['One', 'Two', 'Three'], descriptions: ['First', 'Second'], final_url: 'https://shop.com' }],
  ['search ad link', { entity_type: 'AD', action: 'UPDATE', ad_resource_name: AD, final_url: 'https://shop.com/new' }],
];

beforeEach(() => {
  mockPost.mockReset().mockResolvedValue({ data: {} });
  jest.spyOn(googleAdsService, 'getAdGroupCampaign').mockResolvedValue({ campaignResourceName: CAMPAIGN, campaignStatus: 'PAUSED' });
  jest.spyOn(googleAdsService, 'getAccountCredentials').mockResolvedValue({ accessToken: 'tok', loginCustomerId: CID } as any);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('ENG-3960 google_ads_write asks Google before the preview', () => {
  it.each(CASES)('%s: previews what Google accepts, and every write of the check is validateOnly', async (_name, args) => {
    await expect(run(args)).resolves.toMatchObject({ status: 'PREVIEW', preview_token: expect.any(String) });
    expect(mutates()).toHaveLength(1);
    expect(mutates()[0][1].validateOnly).toBe(true);
  });

  it.each(CASES)('%s: no preview when Google refuses it, with Google\'s reason', async (_name, args) => {
    mockPost.mockImplementation(async (url: string) => { if (/:mutate$/.test(url)) throw refusal({ criterionError: 'SOME_CODE' }, 'Google says no.'); return { data: {} }; });
    await expect(run(args)).rejects.toThrow(/^Google Ads rejected this request when checking it: SOME_CODE: Google says no\. Nothing was (created|changed)\. Fix this and run the preview again\.$/);
  });

  it.each([
    ['a server error', refusal({ internalError: 'INTERNAL_ERROR' }, 'x', 500)],
    ['a rate limit', refusal({ quotaError: 'RESOURCE_EXHAUSTED' }, 'x', 429)],
    ['no answer', new Error('timeout of 60000ms exceeded')],
  ])('goes on with the preview after %s', async (_name, error) => {
    mockPost.mockRejectedValue(error);
    await expect(run(CASES[0][1])).resolves.toMatchObject({ status: 'PREVIEW' });
  });

  it('the next step after a refusal is to fix the request, not to repeat it', async () => {
    mockPost.mockRejectedValue(refusal({ keywordError: 'KEYWORD_HAS_INVALID_CHARS' }, 'Keyword text has invalid characters.'));
    const { message } = await run(CASES[7][1]).catch((e) => e);
    expect(zomaErrorNextStep(message)).toMatch(/^Do not repeat the same call: it would be refused again\. Fix what the error names/);
  });

  it.each(['invalid_client', 'invalid_request'])('goes on with the preview when the login cannot be refreshed (HTTP 400 %s): no Ads request was sent', async (error) => {
    jest.mocked(googleAdsService.getAccountCredentials).mockRejectedValue(Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { error } } }));
    for (const [, args] of [CASES[0], CASES[7]]) await expect(run(args)).resolves.toMatchObject({ status: 'PREVIEW' });
    expect(mutates()).toEqual([]);
  });

  it('a repeated confirm that Google now refuses does not claim that nothing was changed', async () => {
    mockPost.mockRejectedValue(refusal({ campaignError: 'DUPLICATE_CAMPAIGN_NAME' }, 'Duplicate name.'));
    const { message } = await run({ ...CASES[4][1], confirm: true, preview_token: 'old' }).catch((e) => e);
    expect(message).toMatch(/an earlier confirm may already have made this change/);
    expect(message).not.toMatch(/Nothing was changed/);
    expect(zomaErrorNextStep(message)).toMatch(/^Read the object back \(GET\)/);
  });

  it('does not check a status change', async () => {
    await expect(run({ entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: CAMPAIGN, status: 'PAUSED' })).resolves.toMatchObject({ status: 'PREVIEW' });
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('the confirm sends the checked request for real, once and without validateOnly', async () => {
    const args = CASES[7][1];
    const { preview_token } = await run(args) as any;
    await run({ ...args, confirm: true, preview_token });
    const [check, real] = mutates().map(([url, body]) => ({ url, body }));
    expect(mutates()).toHaveLength(2);
    expect(real.body).not.toHaveProperty('validateOnly');
    expect(check).toEqual({ url: real.url, body: { ...real.body, validateOnly: true } });
  });

  it('a real write that runs while a check is waiting stays a real write', async () => {
    let release: () => void = () => undefined;
    mockPost.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ data: {} }); }));
    const checking = run(CASES[0][1]);
    while (!mutates().length) await new Promise((r) => setImmediate(r));
    await googleAdsService.mutate(CID, 'tok', 'campaignBudgets', [{ create: {} }]);
    release();
    await checking;
    expect(mutates().map(([, body]) => body.validateOnly)).toEqual([true, undefined]);
  });
});
