/**
 * ENG-3641: a Meta read that never gets an answer leaves one failed-call row, `timeout` or `network_error`, without an
 * HTTP status. Runs through handleMetaToolkitCall and the real Graph helpers; only the network, logins and stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import http from 'http';
import type { AddressInfo } from 'net';
import axios from 'axios';
import { agentModeService } from '../../services/agentModeService';
import { noAnswerReason } from '../../utils/metaErrorDetail';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../metaToolkitGateway';

const NOW = Date.parse('2026-12-24T00:00:00Z');
/** The start time check reads the real clock, not the gateway's `now` (ENG-3701). */
const realSeconds = () => Math.floor(Date.now() / 1000);
const ACCOUNTS = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management', 'catalog_management'] } }];
const realFetch = global.fetch;
const realAdapter = axios.defaults.adapter;
beforeEach(() => { jest.spyOn(agentModeService as any, 'getMetaCredentials').mockResolvedValue({ accountId: '123', accessToken: 'secret-token' }); });
afterEach(() => { global.fetch = realFetch; axios.defaults.adapter = realAdapter; jest.restoreAllMocks(); });

async function call(toolName: string, args: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) {
  const recordFailure = jest.fn().mockResolvedValue(true);
  const recordUsage = jest.fn();
  const reportBillableCall = jest.fn();
  const validateApiKey = jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' });
  const deps = {
    validateApiKey, validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue(ACCOUNTS), execute: jest.fn(), recordUsage, recordFailure, reportBillableCall,
    metaCatalogsEnabledFor: async () => true, unavailableToolMessage: () => null,
    now: () => NOW, sleep: async () => undefined, rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) }, ...overrides,
  } as unknown as MetaToolkitGatewayDeps;
  const outcome: any = await handleMetaToolkitCall({ authorization: 'Bearer aw_k', toolName, args }, deps).catch((error) => error);
  await new Promise((r) => setImmediate(r));
  expect(recordUsage).not.toHaveBeenCalled();
  expect(reportBillableCall).not.toHaveBeenCalled();
  return { outcome, rows: recordFailure.mock.calls.map(([r]) => [r.toolName, r.platform, r.errorCode, r.httpStatus]) };
}

const AB_TEST = {
  name: 'Verify', start_time: realSeconds() + 86400, end_time: realSeconds() + 11 * 86400,
  cells: [{ name: 'A', treatment_percentage: 50, campaign_ids: ['1201'] }, { name: 'B', treatment_percentage: 50, campaign_ids: ['1202'] }],
};

it.each([
  ['meta_list_catalogs', {}, 'ECONNABORTED', 'timeout', /^Could not read catalogs from Meta: Meta request failed\./],
  ['ads_get_ad_account_pages', {}, 'ECONNRESET', 'network_error', /^Could not read from Meta: Meta request failed\./],
  ['ads_get_opportunity_score', {}, 'ENOTFOUND', 'network_error', /^Could not read the ad account from Meta: Meta request failed\./],
  ['ads_experiment_abtest_create_test', AB_TEST, 'ETIMEDOUT', 'timeout', /^Could not read from Meta: Meta request failed\..* Nothing was changed\.$/],
])('records %s when Meta never answers, with the same message', async (toolName, args, code, errorCode, message) => {
  axios.defaults.adapter = (async (config: any) => { throw Object.assign(new Error('no answer'), { config, code, isAxiosError: true }); }) as any;
  const { outcome, rows } = await call(toolName, args);
  expect(outcome.message).toMatch(message);
  expect(JSON.stringify([outcome, outcome.message])).not.toContain('secret-token');
  expect(rows).toEqual([[toolName, 'meta', errorCode, undefined]]);
});

it.each([
  ['zoma_ads_report', Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }), 'timeout'],
  ['zoma_industry_benchmark', Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), 'network_error'],
])('records %s when its fetch gets no answer, and passes the error on', async (toolName, error, errorCode) => {
  global.fetch = jest.fn().mockRejectedValue(error) as any;
  const { outcome, rows } = await call(toolName);
  expect(outcome).toBe(error);
  expect(rows).toEqual([[toolName, 'meta', errorCode, undefined]]);
});

it.each([
  ['an error inside Zoma', new TypeError('x is not a function')],
  ['an AWS timeout', Object.assign(new Error('timed out'), { name: 'TimeoutError', $metadata: {} })],
])('records nothing for %s', async (_label, error) => {
  global.fetch = jest.fn().mockRejectedValue(error) as any;
  const { outcome, rows } = await call('zoma_ads_report');
  expect(outcome).toBe(error);
  expect(rows).toEqual([]);
});

it.each([
  ['a timeout', (url: string) => ({ endpoint: url, httpOptions: { timeout: 50 } })],
  ['a refused connection', () => ({ endpoint: 'http://127.0.0.1:1' })],
])('records nothing when our own database call ends with %s', async (_label, options) => {
  const server = http.createServer(() => undefined); // accepts the call and never answers
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { DynamoDB } = jest.requireActual('aws-sdk'); // jest replaces it everywhere else
  const db = new DynamoDB({ region: 'us-west-2', accessKeyId: 'x', secretAccessKey: 'x', maxRetries: 0, ...options(`http://127.0.0.1:${(server.address() as AddressInfo).port}`) });
  const listAccounts = jest.fn(() => db.listTables().promise());
  const { outcome, rows } = await call('zoma_ads_report', {}, { listAccounts });
  server.closeAllConnections();
  server.close();
  expect(listAccounts).toHaveBeenCalled();
  expect(outcome).toBeInstanceOf(Error);
  expect(rows).toEqual([]);
});

it('does not call an answer with a status a missing answer', () => {
  expect(noAnswerReason(Object.assign(new Error('x'), { code: 'ECONNABORTED', response: { status: 500 } }))).toBeUndefined();
});
