/**
 * ENG-3630: a call X, Google (YouTube Ads) or LinkedIn failed leaves one failed-call row with the platform's short
 * code and HTTP status; a call Zoma refused leaves none. Runs through handleMetaToolkitCall; only HTTP, logins and stores are fake.
 */
process.env.ZOMA_X_ADS_ENABLED = 'true';
process.env.ZOMA_GOOGLE_ENABLED = 'true';
process.env.ZOMA_YOUTUBE_ADS_ENABLED = 'true';
process.env.ZOMA_LINKEDIN_ADS_ENABLED = 'true';
jest.mock('axios', () => Object.assign(jest.fn(), jest.requireActual('axios')));
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn(), updateAccountConfig: jest.fn() }));
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));
jest.mock('../../services/googleAdsService', () => ({
  googleAdsService: { getAccountCredentials: jest.fn().mockResolvedValue({ accessToken: 'a', loginCustomerId: '1' }), search: jest.fn(), queryReporting: jest.fn() },
}));
jest.mock('../zomaOnboarding', () => ({ ...jest.requireActual('../zomaOnboarding'), assertZomaWriteReady: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../zomaWriteGuard', () => ({ ...jest.requireActual('../zomaWriteGuard'), consumeToken: jest.fn().mockResolvedValue(true) }));
jest.mock('../../utils/crypto', () => ({ ...jest.requireActual('../../utils/crypto'), decryptPassword: (password: string) => ({ password }) }));
jest.mock('../../utils/secretsManager', () => ({
  ...jest.requireActual('../../utils/secretsManager'),
  getXAdsCredentials: jest.fn().mockResolvedValue({ consumerKey: 'ck', consumerSecret: 'cs' }),
}));

import axios from 'axios';
import { googleAdsService } from '../../services/googleAdsService';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../metaToolkitGateway';

const NOW = Date.parse('2026-12-24T00:00:00Z');
const ACCOUNTS = [
  { platform: 'x_ads', account_id: 'x1', userId: 'u1', config: { ad_account_id: 'x1', access_token: 't', access_token_secret: 's', currency: 'USD' } },
  { platform: 'google_ads', account_id: '123', userId: 'u1', config: { customer_id: '123', access_token: 'a', refresh_token: 'r', currency: 'USD' } },
  { platform: 'linkedin_ads', account_id: '77', userId: 'u1', config: { account_type: 'ad_account', access_token: 'a', currency: 'USD', token_expires_at: Date.now() + 9e9 } },
];
const realFetch = global.fetch;
afterEach(() => { global.fetch = realFetch; });
const httpAnswer = (status: number, body: unknown) => {
  global.fetch = jest.fn().mockImplementation(async () => new Response(JSON.stringify(body), { status })) as any;
};
const googleRefusal = Object.assign(new Error('Request failed with status code 403'), {
  response: { status: 403, data: { error: { details: [{ errors: [{ message: 'Summer sale is not enabled', errorCode: { authorizationError: 'CUSTOMER_NOT_ENABLED' } }] }] } } },
});

/** A preview is a normal, counted call, so it is made outside `call`. */
async function previewToken(toolName: string, args: Record<string, unknown>): Promise<string> {
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), listAccounts: jest.fn().mockResolvedValue(ACCOUNTS), recordUsage: jest.fn(),
    reportBillableCall: jest.fn(), now: () => NOW, rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  return ((await handleMetaToolkitCall({ authorization: 'Bearer aw_k', toolName, args }, deps)) as any).preview_token;
}

async function call(toolName: string, args: Record<string, unknown>) {
  const recordFailure = jest.fn().mockResolvedValue(true);
  const recordUsage = jest.fn();
  const reportBillableCall = jest.fn();
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue(ACCOUNTS), execute: jest.fn(), recordUsage, recordFailure, reportBillableCall,
    now: () => NOW, sleep: async () => undefined, rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  const outcome: any = await handleMetaToolkitCall({ authorization: 'Bearer aw_k', toolName, args }, deps).catch((error) => error);
  await new Promise((r) => setImmediate(r));
  expect(recordUsage).not.toHaveBeenCalled();
  expect(reportBillableCall).not.toHaveBeenCalled();
  return { outcome, rows: recordFailure.mock.calls.map(([r]) => ({ tool: r.toolName, platform: r.platform, errorCode: r.errorCode, httpStatus: r.httpStatus })), raw: JSON.stringify(recordFailure.mock.calls) };
}

it('records a read X refused, and the message stays the same', async () => {
  httpAnswer(403, { errors: [{ code: 'UNAUTHORIZED_CLIENT_APPLICATION', message: 'Summer sale' }] });
  const { outcome, rows, raw } = await call('x_ads_read', { action: 'LIST_CAMPAIGNS' });
  expect(rows).toEqual([{ tool: 'x_ads_read', platform: 'x_ads', errorCode: 'UNAUTHORIZED_CLIENT_APPLICATION', httpStatus: 403 }]);
  expect(outcome.message).toBe('X Ads API 403: UNAUTHORIZED_CLIENT_APPLICATION Summer sale');
  expect(raw).not.toContain('Summer');
});

it('records a confirmed change X refused, once, with the same message', async () => {
  global.fetch = jest.fn().mockImplementation(async (_url: string, init: any) => (init?.method === 'PUT'
    ? new Response(JSON.stringify({ errors: [{ code: 'INVALID_PARAMETER', message: 'Summer sale' }] }), { status: 400 })
    : new Response(JSON.stringify({ data: { id: 'c1', name: 'Summer sale', entity_status: 'ACTIVE' } }), { status: 200 }))) as any;
  const args = { entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: 'c1' };
  const token = await previewToken('x_ads_write', args);
  const { outcome, rows, raw } = await call('x_ads_write', { ...args, confirm: true, preview_token: token });
  expect(rows).toEqual([{ tool: 'x_ads_write', platform: 'x_ads', errorCode: 'INVALID_PARAMETER', httpStatus: 400 }]);
  expect(outcome.message).toBe('X rejected the change, so nothing was changed: X Ads API 400: INVALID_PARAMETER Summer sale');
  expect(raw).not.toContain('Summer');
});

it('records an X call that got no answer', async () => {
  global.fetch = jest.fn().mockRejectedValue(new Error('socket hang up')) as any;
  expect((await call('x_ads_read', { action: 'LIST_CAMPAIGNS' })).rows).toEqual([{ tool: 'x_ads_read', platform: 'x_ads', errorCode: 'no_response', httpStatus: undefined }]);
});

it('records a YouTube read Google refused', async () => {
  (googleAdsService.search as jest.Mock).mockRejectedValue(googleRefusal);
  const { outcome, rows, raw } = await call('youtube_ads_read', { customer_id: '123', entity_type: 'CAMPAIGN', action: 'LIST' });
  expect(rows).toEqual([{ tool: 'youtube_ads_read', platform: 'google_ads', errorCode: 'CUSTOMER_NOT_ENABLED', httpStatus: 403 }]);
  expect(outcome).toBe(googleRefusal);
  expect(raw).not.toContain('Summer');
});

it('records a YouTube change that stopped because Google refused a read', async () => {
  (googleAdsService.queryReporting as jest.Mock).mockRejectedValue(googleRefusal);
  const { outcome, rows } = await call('youtube_ads_write', { customer_id: '123', entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: 'customers/123/campaigns/5', status: 'PAUSED' });
  expect(rows).toEqual([{ tool: 'youtube_ads_write', platform: 'google_ads', errorCode: 'CUSTOMER_NOT_ENABLED', httpStatus: 403 }]);
  expect(outcome.message).toBe('Could not read the campaign from Google Ads, so nothing was sent. Try again shortly.');
});

/** LinkedIn answers a GET with `read` and everything else with a refusal. */
const linkedInAnswers = (status: number, read?: unknown, message = 'Summer sale') => {
  (axios as unknown as jest.Mock).mockImplementation(async (config: any) => {
    if (read && String(config.method).toUpperCase() === 'GET') return { status: 200, headers: {}, data: read };
    throw Object.assign(new Error('Request failed'), { response: { status, data: { message } } });
  });
};

it('ENG-3634: records a read LinkedIn refused, and the message stays the same', async () => {
  linkedInAnswers(400);
  const { outcome, rows, raw } = await call('linkedin_ads_read', { action: 'LIST_CAMPAIGNS' });
  expect(rows).toEqual([{ tool: 'linkedin_ads_read', platform: 'linkedin_ads', errorCode: 'rejected', httpStatus: 400 }]);
  expect(outcome.message).toMatch(/^LinkedIn could not .*: Summer sale$/);
  expect(raw).not.toContain('Summer');
});

it.each([
  ['its rate limit', 429, 'Summer sale', 'rate_limited'],
  ['an ad account that is not enabled', 403, 'Not configured to access the related advertiser account', 'ad_account_not_enabled'],
])("ENG-3634: records LinkedIn's status for %s", async (_label, status, message, errorCode) => {
  linkedInAnswers(status, undefined, message);
  expect((await call('linkedin_ads_read', { action: 'LIST_CAMPAIGNS' })).rows).toEqual([{ tool: 'linkedin_ads_read', platform: 'linkedin_ads', errorCode, httpStatus: status }]);
});

it('ENG-3634: records a confirmed change LinkedIn refused, once', async () => {
  linkedInAnswers(422, { id: 5, name: 'Summer sale', status: 'ACTIVE' });
  const args = { entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: '5' };
  const token = await previewToken('linkedin_ads_write', args);
  const { outcome, rows, raw } = await call('linkedin_ads_write', { ...args, confirm: true, preview_token: token });
  expect(rows).toEqual([{ tool: 'linkedin_ads_write', platform: 'linkedin_ads', errorCode: 'rejected', httpStatus: 422 }]);
  expect(outcome.message).toBe('LinkedIn rejected the change, so nothing was changed: Summer sale');
  expect(raw).not.toContain('Summer');
});

it('ENG-3634: records a change that stopped because LinkedIn answered without the campaign', async () => {
  linkedInAnswers(400, { paging: {} });
  const { outcome, rows } = await call('linkedin_ads_write', { entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: '5' });
  expect(rows).toEqual([{ tool: 'linkedin_ads_write', platform: 'linkedin_ads', errorCode: 'outcome_unknown', httpStatus: 200 }]);
  expect(outcome).toBeInstanceOf(Error);
});

it('ENG-3634: records a call that stopped because LinkedIn refused the login', async () => {
  linkedInAnswers(401);
  const { outcome, rows } = await call('linkedin_ads_read', { action: 'LIST_CAMPAIGNS' });
  expect(rows).toEqual([{ tool: 'linkedin_ads_read', platform: 'linkedin_ads', errorCode: 'unauthorized', httpStatus: 401 }]);
  expect(outcome.message).toContain('needs to be reconnected');
});

it('ENG-3634: records why Google refused a YouTube DIAGNOSE', async () => {
  (googleAdsService.search as jest.Mock).mockRejectedValue(googleRefusal);
  const { outcome, rows, raw } = await call('youtube_ads_read', { customer_id: '123', entity_type: 'CAMPAIGN', action: 'DIAGNOSE', campaign_id: '5' });
  expect(rows).toEqual([{ tool: 'youtube_ads_read', platform: 'google_ads', errorCode: 'CUSTOMER_NOT_ENABLED', httpStatus: 403 }]);
  expect(outcome).toMatchObject({ success: false, state: 'UNVERIFIED' });
  expect(raw).not.toContain('Summer');
});

it.each([
  ['linkedin_ads_read', { action: 'LIST_CREATIVES' }],
  ['linkedin_ads_write', { entity_type: 'CAMPAIGN', action: 'PAUSE' }],
  ['x_ads_read', { action: 'DELETE_EVERYTHING' }],
  ['x_ads_write', { entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: '' }],
  ['youtube_ads_read', { customer_id: '123', entity_type: 'CAMPAIGN', action: 'REPORT', date_range: 'NEVER' }],
  ['youtube_ads_write', { customer_id: '123', entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: 'x', status: 'PAUSED' }],
])('leaves no row when Zoma itself refuses %s', async (tool, args) => {
  const { outcome, rows } = await call(tool, args);
  expect(outcome).toBeInstanceOf(Error);
  expect(rows).toEqual([]);
});
