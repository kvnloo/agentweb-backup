/**
 * ENG-3650: over plain HTTPS, an A/B test read that Meta never answers and an unknown entity_type in meta_ads_read are
 * refused with 400 and a next step, not 500 "report it rather than retrying". Real route, gateway and registry; only the
 * network, logins and stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import express from 'express';
import request from 'supertest';
import axios from 'axios';
import * as gateway from '../metaToolkitGateway';
import type { MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { executeMetaToolkitCall } from '../metaToolkitManifest';
import { agentModeService } from '../../services/agentModeService';
import router from '../../routes/metaToolkit';

const ACCOUNTS = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management', 'catalog_management'] } }];
const ENTITIES = 'CAMPAIGN, AD_SET, AD_CREATIVE, AD, CUSTOM_AUDIENCE, TARGETING, PAGE, DATASET';
const app = express().use(express.json()).use('/api/meta-toolkit', router);
const realCall = gateway.handleMetaToolkitCall;
const realAdapter = axios.defaults.adapter;
const recordFailure = jest.fn();
const recordUsage = jest.fn();
const listAccounts = jest.fn();
const accountSpend = jest.fn();
const reportBillableCall = jest.fn();
let marketingApi: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), validateOAuthToken: jest.fn(),
    listAccounts: listAccounts.mockResolvedValue(ACCOUNTS), accountSpend, execute: executeMetaToolkitCall,
    recordUsage: recordUsage.mockResolvedValue(true), recordFailure: recordFailure.mockResolvedValue(true), reportBillableCall,
    metaCatalogsEnabledFor: async () => true, unavailableToolMessage: () => null, now: () => Date.now(), sleep: async () => undefined,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  jest.spyOn(gateway, 'handleMetaToolkitCall').mockImplementation((req) => realCall(req, deps));
  jest.spyOn(agentModeService as any, 'getMetaCredentials').mockResolvedValue({ accountId: '123', accessToken: 'secret-token' });
  marketingApi = jest.spyOn(agentModeService, 'callMetaMarketingApi').mockResolvedValue({ success: true, campaigns: [] } as any);
});
afterEach(() => { axios.defaults.adapter = realAdapter; jest.restoreAllMocks(); });

const call = (tool: string, args: Record<string, unknown> = {}) =>
  request(app).post(`/api/meta-toolkit/tools/${tool}/call`).set('Authorization', 'Bearer aw_k').send({ args });

it.each([
  ['ads_experiment_list_tests', {}, 'ECONNRESET', 'network_error'],
  ['ads_experiment_abtest_get_test', { study_id: '5' }, 'ECONNABORTED', 'timeout'],
  ['ads_experiment_lift_get_test', { study_id: '5' }, 'ETIMEDOUT', 'timeout'],
])('%s: no answer from Meta is refused like the catalog read', async (tool, args, code, errorCode) => {
  axios.defaults.adapter = (async (config: any) => { throw Object.assign(new Error('no answer'), { config, code, isAxiosError: true }); }) as any;
  const catalog = await call('meta_list_catalogs');
  recordFailure.mockClear();
  const res = await call(tool, args);
  expect(catalog.status).toBe(400);
  expect(res.status).toBe(400);
  expect(res.body).toEqual({ error: 'Could not read experiments from Meta: Meta request failed.', next_step: catalog.body.next_step });
  expect(recordFailure.mock.calls.map(([r]) => [r.toolName, r.errorCode, r.httpStatus])).toEqual([[tool, errorCode, undefined]]);
  expect(recordUsage).not.toHaveBeenCalled();
  expect(reportBillableCall).not.toHaveBeenCalled();
});

it('an error inside Zoma during an A/B test read is still a 500', async () => {
  axios.defaults.adapter = (async () => { throw new TypeError('x is not a function'); }) as any;
  const res = await call('ads_experiment_list_tests');
  expect(res.status).toBe(500);
  expect(recordFailure).not.toHaveBeenCalled();
});

it.each(['campaigns', 'constructor', ['CAMPAIGN'], undefined])('meta_ads_read with entity_type %p is a 400 that names the accepted values', async (entity_type) => {
  const res = await call('meta_ads_read', { action: 'LIST', entity_type });
  expect(res.status).toBe(400);
  expect(res.body.error).toBe(`entity_type must be one of ${ENTITIES}.`);
  expect(res.body.next_step).toMatch(/^Fix what the error above names, then retry once\./);
  expect(marketingApi).not.toHaveBeenCalled();
  expect(recordUsage).not.toHaveBeenCalled();
});

it.each([
  ['meta_ads_read', { toString: 1 }], ['meta_ads_read', [{ toString: 1 }]], ['meta_ads_write', { toString: 1 }], ['google_ads_read', { toString: 1 }],
])('%s with entity_type %j, which cannot be read as text, is a 400', async (tool, entity_type) => {
  const res = await call(tool, { action: tool.endsWith('write') ? 'UPDATE' : 'LIST', entity_type });
  expect([res.status, res.body.error]).toEqual([400, `${tool} entity_type must be a string.`]);
  expect(marketingApi).not.toHaveBeenCalled();
  expect(recordUsage).not.toHaveBeenCalled();
});

it('with two ad accounts and no spend answer from Meta, a wrong entity_type is named before the account question', async () => {
  const second = { ...ACCOUNTS[0], account_id: '456', config: { ...ACCOUNTS[0].config, ad_account_id: '456' } };
  listAccounts.mockResolvedValue([ACCOUNTS[0], second]);
  accountSpend.mockRejectedValue(new Error('no answer'));
  const wrong = await call('meta_ads_read', { action: 'LIST', entity_type: 'campaigns' });
  expect([wrong.status, wrong.body.error]).toEqual([400, `entity_type must be one of ${ENTITIES}.`]);
  expect(accountSpend).not.toHaveBeenCalled();
  const right = await call('meta_ads_read', { action: 'LIST', entity_type: 'CAMPAIGN' });
  expect([right.status, right.body.error]).toEqual([400, expect.stringContaining('account_id')]);
});

it('correct reads answer as before', async () => {
  axios.defaults.adapter = (async (config: any) => ({ data: { data: [{ id: '5' }] }, status: 200, statusText: 'OK', headers: {}, config })) as any;
  const list = await call('ads_experiment_list_tests');
  expect([list.status, list.body.result.data]).toEqual([200, [{ id: '5' }]]);
  for (const entity_type of ENTITIES.split(', ')) {
    expect((await call('meta_ads_read', { action: 'LIST', entity_type })).status).toBe(200);
  }
  expect(marketingApi).toHaveBeenCalledTimes(8);
});
