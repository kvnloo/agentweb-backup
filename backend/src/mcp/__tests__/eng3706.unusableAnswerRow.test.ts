/**
 * ENG-3706: a Meta answer Zoma can't use leaves one failed-call row that says so; the caller's text and the bill don't change.
 * Runs through handleMetaToolkitCall; only Meta, logins and stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/agentModeService', () => ({ agentModeService: { readToolkitMetaCatalogGraph: jest.fn(), readToolkitMetaPagesGraph: jest.fn(), toolkitMetaGraphRequest: jest.fn(), toolkitMetaExperimentGraph: jest.fn() } }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));
jest.mock('../zomaOnboarding', () => ({ ...jest.requireActual('../zomaOnboarding'), assertZomaWriteReady: jest.fn().mockResolvedValue(undefined) }));

import { getAccountsByUserIdIncludingOrgShared } from '../../services/connectedAccountsDb';
import { agentModeService } from '../../services/agentModeService';
import { metaFailureReason } from '../../utils/metaErrorDetail';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../metaToolkitGateway';

const service = agentModeService as any;
const ACCOUNTS = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management', 'catalog_management', 'instagram_basic', 'pages_show_list'] } }];
const BOOST = { ig_account_id: '11', ig_media_id: '12', page_id: '13', daily_budget: 20, countries: ['US'] };
const NO_LIST = 'Could not read from Meta: Meta request failed. Nothing was changed.';
const realFetch = global.fetch;
afterEach(() => { global.fetch = realFetch; jest.resetAllMocks(); });

async function call(toolName: string, args: Record<string, unknown> = {}, unbilled = true) {
  const recordFailure = jest.fn().mockResolvedValue(true);
  const recordUsage = jest.fn();
  const reportBillableCall = jest.fn();
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue(ACCOUNTS), execute: jest.fn(), recordUsage, recordFailure, reportBillableCall,
    metaCatalogsEnabledFor: async () => true, unavailableToolMessage: () => null,
    now: () => Date.now(), sleep: async () => undefined, rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  const outcome: any = await handleMetaToolkitCall({ authorization: 'Bearer aw_k', toolName, args }, deps).catch((error) => error);
  await new Promise((r) => setImmediate(r));
  if (unbilled) {
    expect(recordUsage).not.toHaveBeenCalled();
    expect(reportBillableCall).not.toHaveBeenCalled();
  }
  return { message: outcome.message, rows: recordFailure.mock.calls.map(([r]) => [r.toolName, r.errorCode, r.httpStatus]) };
}
const catalog = (rest: () => unknown) => service.readToolkitMetaCatalogGraph.mockImplementation(async (_u: string, _a: string, path: string) => {
  if (/^act_\d+$/.test(path)) return { business: { id: '9' } };
  if (/^9\/owned_product_catalogs/.test(path)) return { data: [{ id: '601', product_count: 3 }] };
  if (/^9\//.test(path)) return { data: [] };
  return rest();
});

it.each([
  ['ads_boost_ig_post', BOOST, NO_LIST],
  ['meta_event_source_get', { catalog_id: '601' }, NO_LIST],
  ['meta_get_catalog_diagnostics', { catalog_id: '601' }, 'Could not read catalogs from Meta: Meta request failed.'],
  ['meta_get_dynamic_ads_health', { catalog_id: '601' }, 'Could not read catalogs from Meta: Meta request failed.'],
])('%s records an answer without a list', async (toolName, args, message) => {
  service.readToolkitMetaPagesGraph.mockResolvedValue({});
  catalog(() => ({}));
  expect(await call(toolName, args)).toEqual({ message, rows: [[toolName, 'invalid_output', undefined]] });
});

// ENG-3708
const SPLIT = { name: 'T', end_time: Math.floor(Date.now() / 1000) + 15 * 86_400, cells: [{ name: 'A', treatment_percentage: 50, campaign_ids: ['11'] }, { name: 'B', treatment_percentage: 50, campaign_ids: ['12'] }] };
const accountGraph = (list: unknown) => {
  (getAccountsByUserIdIncludingOrgShared as jest.Mock).mockResolvedValue(ACCOUNTS);
  const read = async (_u: string, _a: string, _m: string, path: string) => (
    /customaudiences|adsets|ad_studies/.test(path) ? list : { id: path, name: 'Visitors', subtype: 'WEBSITE', account_id: '123', effective_status: 'ACTIVE' });
  service.toolkitMetaGraphRequest.mockImplementation(read);
  service.toolkitMetaExperimentGraph.mockImplementation(read);
};
const CHECKS: Array<[string, Record<string, unknown>, string]> = [
  ['zoma_audiences_read', { action: 'LIST' }, 'Could not list custom audiences: Meta request failed'],
  ['zoma_audiences_delete', { action: 'DELETE', audience_id: '502' }, 'Could not list ad sets: Meta request failed'],
  ['ads_experiment_check_eligibility', { campaign_ids: ['11', '12'] }, NO_LIST],
  ['ads_experiment_abtest_create_test', SPLIT, NO_LIST],
];
it.each(CHECKS)('%s records an account list without a list', async (toolName, args, message) => {
  accountGraph({});
  expect(await call(toolName, args)).toEqual({ message, rows: [[toolName, 'invalid_output', undefined]] });
});
it.each(CHECKS)('%s takes an empty account list as an answer', async (toolName, args) => {
  accountGraph({ data: [] });
  expect((await call(toolName, args, false)).rows).toEqual([]);
});

it.each([
  ['without a list', '{}', 'Meta returned a report without data rows. Nothing was changed; try again shortly.'],
  ['that is not JSON', '<html>', 'Meta returned an unreadable report (HTTP 200). Nothing was changed; try again shortly.'],
])('zoma_ads_report records an answer %s', async (_label, body, message) => {
  global.fetch = jest.fn().mockImplementation(async () => new Response(body, { status: 200 })) as any;
  expect(await call('zoma_ads_report')).toEqual({ message, rows: [['zoma_ads_report', 'invalid_output', undefined]] });
});

it.each([
  ['Meta refused', { metaError: { code: 100, message: 'Bad field' }, status: 400 }, 'Bad field', ['meta_100', 400]],
  ['Meta never answered', { noAnswer: 'timeout' }, 'timeout of 15000ms exceeded', ['timeout', undefined]],
])('a boost records a read %s', async (_label, fields, text, row) => {
  service.readToolkitMetaPagesGraph.mockRejectedValue(Object.assign(new Error(text), fields));
  expect(await call('ads_boost_ig_post', BOOST)).toEqual({ message: `Could not read from Meta: ${text}. Nothing was changed.`, rows: [['ads_boost_ig_post', ...row]] });
});

it.each([
  ['an Instagram account it does not have', BOOST, /Instagram account 11 is not available/],
  ['a wrong argument', { ...BOOST, daily_budget: 0 }, /daily_budget must be a positive number/],
])('a boost that Zoma refuses for %s leaves no row', async (_label, args, message) => {
  service.readToolkitMetaPagesGraph.mockResolvedValue({ data: [] });
  const { message: text, rows } = await call('ads_boost_ig_post', args);
  expect(text).toMatch(message);
  expect(rows).toEqual([]);
});

it.each([
  ['a 200 without a Meta error', { response: { status: 200 } }, { errorCode: 'invalid_output' }],
  ['a Meta error sent with a 200', { status: 200, metaError: { code: 100 } }, { errorCode: 'meta_100', code: 200 }],
  ['a 404 without a Meta error', { status: 404 }, { errorCode: 'upstream_rejected', code: 404 }],
])('metaFailureReason for %s', (_label, failure, reason) => {
  expect(metaFailureReason(failure)).toEqual(reason);
});
it("doesn't take Meta's own code 200 (no permission) in a failed result for a good answer", () => {
  expect(metaFailureReason({ success: false, code: 200, error: 'Refused.' }).errorCode).not.toBe('invalid_output');
});
