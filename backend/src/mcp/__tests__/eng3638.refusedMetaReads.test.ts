/**
 * ENG-3638: a Meta read that throws because Meta refused it leaves one failed-call row with a short code and Meta's
 * HTTP status. A call Zoma refused leaves none. Runs through handleMetaToolkitCall; only Meta, logins and stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/agentModeService', () => ({
  agentModeService: { readToolkitMetaCatalogGraph: jest.fn(), readToolkitMetaPagesGraph: jest.fn(), readToolkitMetaAccountGraph: jest.fn(), toolkitMetaExperimentGraph: jest.fn() },
}));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import axios from 'axios';
import { agentModeService } from '../../services/agentModeService';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../metaToolkitGateway';

const service = agentModeService as any;
const NOW = Date.parse('2026-12-24T00:00:00Z');
/** The start time check reads the real clock, not the gateway's `now` (ENG-3701). */
const realSeconds = () => Math.floor(Date.now() / 1000);
const ACCOUNTS = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management', 'catalog_management'] } }];
const realFetch = global.fetch;
afterEach(() => { global.fetch = realFetch; jest.resetAllMocks(); });

/** What agentModeService throws when Meta answers with an error. */
const refusal = (code: number, status: number) =>
  Object.assign(new Error('Summer sale'), { metaError: { code, message: 'Summer sale' }, status });

async function call(toolName: string, args: Record<string, unknown> = {}) {
  const recordFailure = jest.fn().mockResolvedValue(true);
  const recordUsage = jest.fn();
  const reportBillableCall = jest.fn();
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue(ACCOUNTS), execute: jest.fn(), recordUsage, recordFailure, reportBillableCall,
    metaCatalogsEnabledFor: async () => true, assertCatalogWriteReady: async () => undefined, unavailableToolMessage: () => null,
    now: () => NOW, sleep: async () => undefined, rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  const outcome: any = await handleMetaToolkitCall({ authorization: 'Bearer aw_k', toolName, args }, deps).catch((error) => error);
  await new Promise((r) => setImmediate(r));
  expect(recordUsage).not.toHaveBeenCalled();
  expect(reportBillableCall).not.toHaveBeenCalled();
  expect(JSON.stringify(recordFailure.mock.calls)).not.toContain('Summer');
  return { outcome, rows: recordFailure.mock.calls.map(([r]) => [r.toolName, r.platform, r.errorCode, r.httpStatus]) };
}

it.each([
  ['a revoked login', 401, { error: { code: 190, message: 'Summer sale' } }, 'auth', /expired or was revoked/],
  ['a refused field', 400, { error: { code: 100, message: 'Summer sale' } }, 'meta_100', /Meta did not return the report \(Summer sale, code 100\)/],
  ['a rate limit', 400, { error: { code: 17, message: 'Summer sale' } }, 'rate_limit', /Retry later/],
  ['an outage page', 502, undefined, 'upstream_5xx', /unreadable report \(HTTP 502\)/],
])('records a report that ended in %s', async (_label, status, body, errorCode, message) => {
  global.fetch = jest.fn().mockImplementation(async () => new Response(body ? JSON.stringify(body) : '<html>', { status })) as any;
  const { outcome, rows } = await call('zoma_ads_report');
  expect(outcome.message).toMatch(message);
  expect(rows).toEqual([['zoma_ads_report', 'meta', errorCode, status]]);
});

it.each([
  ['meta_list_catalogs', 'readToolkitMetaCatalogGraph', 'Could not read catalogs from Meta: Summer sale.'],
  ['ads_get_ad_account_pages', 'readToolkitMetaPagesGraph', 'Could not read from Meta: Summer sale.'],
  ['ads_get_opportunity_score', 'readToolkitMetaAccountGraph', 'Could not read the ad account from Meta: Summer sale.'],
])('records %s when Meta refuses it, with the same message', async (toolName, read, message) => {
  service[read].mockRejectedValue(refusal(200, 403));
  const { outcome, rows } = await call(toolName);
  expect(outcome.message).toBe(message);
  expect(rows).toEqual([[toolName, 'meta', 'auth', 403]]);
});

// Opslane run 3537: the read an A/B test change makes before its preview.
it('records an A/B test change whose first read Meta refused', async () => {
  service.toolkitMetaExperimentGraph.mockRejectedValue(refusal(100, 400));
  const { outcome, rows } = await call('ads_experiment_abtest_create_test', {
    name: 'Verify', start_time: realSeconds() + 86400, end_time: realSeconds() + 11 * 86400,
    cells: [{ name: 'A', treatment_percentage: 50, campaign_ids: ['1201'] }, { name: 'B', treatment_percentage: 50, campaign_ids: ['1202'] }],
  });
  expect(outcome.message).toMatch(/^Could not read from Meta: Summer sale\..* Nothing was changed\.$/);
  expect(rows).toEqual([['ads_experiment_abtest_create_test', 'meta', 'meta_100', 400]]);
});

it.each([
  ['a filter check', 'meta_get_suggested_filter', { catalog_id: '601', brand: 'Acme' }, refusal(200, 403), 'Meta could not evaluate this filter: Summer sale.', 'auth', 403],
  ['a product Meta says is not there', 'meta_update_product', { product_id: '701', price: 1000 }, refusal(100, 400), 'The product 701 was not found. Nothing was changed.', 'meta_100', 400],
])('records %s that Meta refused', async (_label, toolName, args, error, message, errorCode, status) => {
  service.readToolkitMetaCatalogGraph.mockImplementation(async (_u: string, _a: string, path: string) => {
    if (/^act_/.test(path)) return { business: { id: '9' } };
    if (/^9\/owned_product_catalogs/.test(path)) return { data: [{ id: '601' }] };
    if (/^9\//.test(path)) return { data: [] };
    throw error;
  });
  const { outcome, rows } = await call(toolName, args);
  expect(outcome.message).toBe(message);
  expect(rows).toEqual([[toolName, 'meta', errorCode, status]]);
});

it('records a read that ended in the rate limit once', async () => {
  const limited = async (config: any) => { throw Object.assign(new Error('limited'), { config, response: { status: 400, headers: {}, data: { error: { code: 17 } } } }); };
  service.readToolkitMetaCatalogGraph.mockImplementation(() => axios.get('https://graph.facebook.com/v25.0/act_123', { adapter: limited as any }));
  const { outcome, rows } = await call('meta_list_catalogs');
  expect(outcome).toMatchObject({ success: false, rate_limited: true });
  expect(outcome.errorCode).toBeUndefined();
  expect(rows).toEqual([['meta_list_catalogs', 'meta', 'rate_limit', 400]]);
  expect(JSON.stringify(outcome)).not.toContain('400');
});

it.each([
  ['a wrong argument', 'zoma_ads_report', { level: 'ad' }],
  ['an account that is not connected', 'zoma_ads_report', { account_id: '999' }],
])('records nothing for %s', async (_label, toolName, args) => {
  const { outcome, rows } = await call(toolName, args);
  expect(outcome).toBeInstanceOf(Error);
  expect(rows).toEqual([]);
});
