/**
 * ENG-3616: a failed Zoma call is recorded with a short reason, never with text or ids. Runs through
 * handleMetaToolkitCall; only the Meta read and the stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));
jest.mock('../../services/googleAdsService', () => ({ googleAdsService: {} }));
jest.mock('../../emma/impl/adsCrmApis', () => ({}));
jest.mock('../../utils/secretsManager', () => ({
  ...jest.requireActual('../../utils/secretsManager'),
  getXAdsCredentials: jest.fn().mockResolvedValue({ consumerKey: 'ck', consumerSecret: 'cs' }),
}));

import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../metaToolkitGateway';

async function failWith(result: Record<string, unknown>) {
  const recordFailure = jest.fn().mockResolvedValue(true);
  const recordUsage = jest.fn();
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }),
    validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue([{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't' } }]),
    execute: jest.fn().mockResolvedValue({ success: false, ...result }),
    recordUsage,
    recordFailure,
    reportBillableCall: jest.fn(),
    now: () => Date.parse('2026-12-23T00:00:00Z'),
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  const answer = await handleMetaToolkitCall({ authorization: 'Bearer aw_k', toolName: 'meta_ads_read', args: { entity_type: 'CAMPAIGN', action: 'LIST' } }, deps);
  expect(recordUsage).not.toHaveBeenCalled();
  expect(recordFailure).toHaveBeenCalledTimes(1);
  return { answer, row: recordFailure.mock.calls[0][0] };
}

it.each([
  ['a Meta read', { errorClass: 'upstream_5xx', errorType: 'transient', code: 503 }, 'upstream_5xx', 503],
  ['a Google code', { errorCode: 'BUDGET_ERROR', errorType: 'GOOGLE_ADS_API_ERROR', code: 400 }, 'BUDGET_ERROR', 400],
  ['a dead login', { authError: true, code: 401 }, 'auth', 401],
  ['only a status', { error: 'Bad query', code: 400 }, undefined, 400],
])('records the short code and HTTP status of %s', async (_label, result, errorCode, httpStatus) => {
  const { answer, row } = await failWith(result);
  expect([row.errorCode, row.httpStatus]).toEqual([errorCode, httpStatus]);
  expect(answer).toMatchObject({ success: false, ...result });
});

it.each([
  ['error text', { error: 'Ad "Summer sale" was refused', message: 'Summer sale' }],
  ['text in a code field', { errorCode: 'Summer sale was refused', errorType: 'a@b.co' }],
  ['an id in a code field', { errorCode: 'act_1234567890', errorClass: '1234567890' }],
  ['a business code outside the HTTP range', { code: 2446, errorType: ['x'] }],
])('never records %s', async (_label, result) => {
  const { row } = await failWith(result);
  expect([row.errorCode, row.httpStatus]).toEqual([undefined, undefined]);
  expect(JSON.stringify(row)).not.toMatch(/Summer|a@b|1234567890|2446/);
});
