/**
 * ENG-3637: a Google serving check that Google refused leaves one failed-call row with Google's code and HTTP status.
 * Runs through handleMetaToolkitCall and the real GoogleAdsService; only HTTP, logins and stores are fake.
 */
process.env.ZOMA_GOOGLE_ENABLED = 'true';
jest.mock('axios');
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn(), updateAccountConfig: jest.fn(), updateAccountTokens: jest.fn() }));
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));
jest.mock('../../utils/secretsManager', () => ({
  ...jest.requireActual('../../utils/secretsManager'),
  getGoogleAdsCredentials: jest.fn().mockResolvedValue({ developerToken: 'd', clientId: 'c', clientSecret: 's' }),
}));

import axios from 'axios';
import { googleAdsService } from '../../services/googleAdsService';
import { handleCallGoogleAdsReportingApi } from '../../emma/impl/adsCrmApis';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../metaToolkitGateway';

const ACCOUNT = { platform: 'google_ads', account_id: '123', userId: 'u1', config: { customer_id: '123', access_token: 'a', refresh_token: 'r', currency: 'USD' } };
const refusal = () => Object.assign(new Error('Request failed with status code 403'), {
  response: { status: 403, data: { error: { details: [{ errors: [{ message: 'Summer sale is not enabled', errorCode: { authorizationError: 'CUSTOMER_NOT_ENABLED' } }] }] } } },
});
const customer = [{ customer: { timeZone: 'America/Los_Angeles', currencyCode: 'USD' } }];
const campaign = (status: string) => [{
  campaign: { id: '1', resourceName: 'customers/123/campaigns/1', status, startDateTime: '2026-01-01 00:00:00', advertisingChannelType: 'SEARCH', campaignBudget: 'customers/123/campaignBudgets/5' },
  campaignBudget: { id: '5', resourceName: 'customers/123/campaignBudgets/5', status: 'ENABLED', amountMicros: '10000000', explicitlyShared: true },
}];

/** Google's answers by the table each query reads; a function throws, and a missing table answers no rows. */
function google(tables: Record<string, unknown[] | (() => Error)>) {
  (axios.post as jest.Mock).mockImplementation(async (_url: string, body: { query: string }) => {
    const answer = tables[body.query.includes('metrics.impressions') ? 'metrics' : body.query.match(/FROM (\w+)/)![1]] ?? [];
    if (typeof answer === 'function') throw answer();
    return { data: { results: answer, totalResultsCount: String(answer.length) } };
  });
}

async function check() {
  const recordFailure = jest.fn().mockResolvedValue(true);
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue([ACCOUNT]), execute: jest.fn(), recordUsage: jest.fn(), recordFailure, reportBillableCall: jest.fn(),
    now: () => Date.now(), sleep: async () => undefined, rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  const args = { customer_id: '123', mode: 'serving_chain', campaign_ids: ['1'] };
  const outcome: any = await handleMetaToolkitCall({ authorization: 'Bearer aw_k', toolName: 'call_google_ads_reporting_api', args }, deps);
  await new Promise((r) => setImmediate(r));
  return { outcome, rows: recordFailure.mock.calls.map(([r]) => ({ errorCode: r.errorCode, httpStatus: r.httpStatus })), raw: JSON.stringify(recordFailure.mock.calls) };
}

let login: jest.SpyInstance;
beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  login = jest.spyOn(googleAdsService, 'getAccountCredentials').mockResolvedValue({ accessToken: 'a', customerId: '123', currency: 'USD', loginCustomerId: '123' });
});
afterEach(() => jest.restoreAllMocks());

it.each([
  ['the account', { customer: refusal }],
  ["one campaign's ad groups", { customer, campaign: campaign('ENABLED'), ad_group: refusal }],
])('records why Google refused to read %s, and never its text', async (_what, tables) => {
  google(tables);
  const { outcome, rows, raw } = await check();
  expect(rows).toEqual([{ errorCode: 'CUSTOMER_NOT_ENABLED', httpStatus: 403 }]);
  expect(raw).not.toContain('Summer');
  expect(outcome).toMatchObject({ success: false, serving_state: 'UNVERIFIED' });
  expect(outcome.error).toContain('Serving status could not be verified: ');
  expect(outcome.error).toContain('Summer sale is not enabled');
  expect(outcome.report).not.toHaveProperty('failure');
});

it('records the connection code when Google never answers', async () => {
  google({ customer: () => Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }) });
  expect((await check()).rows).toEqual([{ errorCode: 'ETIMEDOUT', httpStatus: undefined }]);
});

it('records a missing login as auth, like the other modes', async () => {
  login.mockRejectedValue(googleAdsService.makeAuthError('No access token available. Please reconnect your Google Ads account in Settings.'));
  expect((await check()).rows).toEqual([{ errorCode: 'auth', httpStatus: undefined }]);
});

it('names a campaign that is not in the account, and stays UNVERIFIED, without a status (ENG-3949)', async () => {
  google({ customer });
  const { outcome, rows } = await check();
  expect(rows).toEqual([{ errorCode: 'UNVERIFIED', httpStatus: undefined }]);
  expect(outcome.error).toBe('Serving status could not be verified: Campaign 1 was not found in this Google Ads account.');
});

it('a paused campaign is an answer and leaves no row', async () => {
  google({
    customer, campaign: campaign('PAUSED'),
    ad_group: [{ campaign: { id: '1' }, adGroup: { id: '2', resourceName: 'customers/123/adGroups/2', status: 'ENABLED' } }],
    ad_group_ad: [{ adGroup: { id: '2' }, adGroupAd: { resourceName: 'customers/123/adGroupAds/2~3', ad: { id: '3' }, status: 'ENABLED', policySummary: { approvalStatus: 'APPROVED', reviewStatus: 'REVIEWED' } } }],
    ad_group_criterion: [{ adGroup: { id: '2' }, adGroupCriterion: { criterionId: '4', resourceName: 'customers/123/adGroupCriteria/2~4', status: 'ENABLED', negative: false, approvalStatus: 'APPROVED', primaryStatus: 'ELIGIBLE' } }],
  });
  const { outcome, rows } = await check();
  expect(outcome).toMatchObject({ success: true, serving_state: 'BLOCKED_BY_CAMPAIGN' });
  expect(rows).toEqual([]);
});

it("keeps Emma's errorCode", async () => {
  google({ customer: refusal });
  expect(await handleCallGoogleAdsReportingApi('u1', { customer_id: '123', mode: 'serving_chain' })).toMatchObject({ success: false, errorCode: 'UNVERIFIED' });
});
