/**
 * ENG-3663: a Meta read that gets status 200 with an HTML page says that Meta's answer could not be read. It never passes the
 * page on, bills it, or takes it for "not in this ad account". Real route, gateway, handlers, axios and Meta SDK against a
 * local server; only the logins and stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import http from 'http';
import axios from 'axios';
import express from 'express';
import request from 'supertest';
import { FacebookAdsApi } from 'facebook-nodejs-business-sdk';
import * as gateway from '../metaToolkitGateway';
import type { MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { executeMetaToolkitCall } from '../metaToolkitManifest';
import { isOutcomeUnknownFailure } from '../zomaWriteGuard';
import { metaService } from '../../services/metaService';
import { agentModeService } from '../../services/agentModeService';
import router from '../../routes/metaToolkit';

const ACCOUNTS = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management'] } }];
const app = express().use(express.json()).use('/api/meta-toolkit', router);
const realCall = gateway.handleMetaToolkitCall;
const recordFailure = jest.fn();
const recordUsage = jest.fn();
const reportBillableCall = jest.fn();

let body = '<html>Log in to Facebook</html>';
let redirect: number;
const meta = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': body.startsWith('<') ? 'text/html' : 'application/json' }); res.end(body); });

beforeAll(async () => {
  await new Promise<void>((done) => { meta.listen(0, '127.0.0.1', done); });
  redirect = axios.interceptors.request.use((config) => {
    config.url = config.url!.replace('https://graph.facebook.com', `http://127.0.0.1:${(meta.address() as any).port}`);
    return config;
  });
});
afterAll(async () => {
  axios.interceptors.request.eject(redirect);
  meta.closeAllConnections();
  await new Promise((done) => { meta.close(done); });
});
beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue(ACCOUNTS), execute: executeMetaToolkitCall,
    recordUsage: recordUsage.mockResolvedValue(true), recordFailure: recordFailure.mockResolvedValue(true), reportBillableCall,
    metaCatalogsEnabledFor: async () => true, unavailableToolMessage: () => null, now: () => Date.now(), sleep: async () => undefined,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  jest.spyOn(gateway, 'handleMetaToolkitCall').mockImplementation((req) => realCall(req, deps));
  jest.spyOn(agentModeService as any, 'getMetaCredentials').mockResolvedValue({ accountId: '123', accessToken: 'secret-token' });
  jest.spyOn(FacebookAdsApi as any, 'GRAPH', 'get').mockReturnValue(`http://127.0.0.1:${(meta.address() as any).port}`);
});

const call = (tool: string, args: Record<string, unknown>) =>
  request(app).post(`/api/meta-toolkit/tools/${tool}/call`).set('Authorization', 'Bearer aw_k').send({ args });
const rows = () => recordFailure.mock.calls.map(([r]) => [r.errorCode, r.httpStatus]);
const notBilled = () => { expect(recordUsage).not.toHaveBeenCalled(); expect(reportBillableCall).not.toHaveBeenCalled(); };

const LISTS: [string, Record<string, unknown>][] = [
  ['ads_get_datasets', {}],
  ['ads_get_customconversions', {}],
  ['ads_account_get_activity_logs', {}],
  ['ads_experiment_list_tests', {}],
  ['meta_ads_read', { action: 'LIST', entity_type: 'CAMPAIGN' }],
  ['list_meta_ads_campaigns', {}],
];
const READS: [string, Record<string, unknown>][] = [
  ...LISTS,
  ['ads_get_dataset_details', { pixel_id: '5' }],
  ['ads_get_dataset_stats', { pixel_id: '5' }],
  ['ads_pixel_event_read', { pixel_id: '5' }],
  ['ads_experiment_abtest_get_test', { study_id: '5' }],
  ['ads_experiment_lift_get_test', { study_id: '5' }],
  ['meta_ads_read', { action: 'GET', entity_type: 'CAMPAIGN', campaign_id: '5' }],
  ['meta_ads_read', { action: 'LIST', entity_type: 'AD_SET' }],
  ['meta_ads_read', { action: 'GET', entity_type: 'AD', ad_id: '5' }],
];

it.each(READS)('%s %j: an HTML page with status 200 is an answer that could not be read', async (tool, args) => {
  body = '<html>Log in to Facebook</html>';
  const res = await call(tool, args);
  expect(res.body.result.success).toBe(false);
  expect(res.body.result.message).toMatch(/^Meta's answer could not be read\. .*again shortly\.$/);
  expect(JSON.stringify(res.body)).not.toMatch(/<html|Cannot read|JSON|not in the selected/);
  expect(rows()).toEqual([['invalid_output', undefined]]);
  notBilled();
});

it('a creative read, which throws, is refused with the same message', async () => {
  body = '<html>Log in to Facebook</html>';
  const res = await call('meta_ads_read', { action: 'GET', entity_type: 'AD_CREATIVE', params: { creative_id: '5' } });
  expect([res.status, res.body.error]).toEqual([400, "Meta's answer could not be read. Try the read again shortly."]);
  expect(rows()).toEqual([['invalid_output', undefined]]);
});

it.each(LISTS)('%s %j: a real empty list answers and bills as before', async (tool, args) => {
  body = '{"data":[]}';
  const res = await call(tool, args);
  expect(res.status).toBe(200);
  expect(res.body.result.success).not.toBe(false);
  expect(rows()).toEqual([]);
  expect(recordUsage).toHaveBeenCalledTimes(1);
  expect(reportBillableCall).toHaveBeenCalledTimes(1);
});

it('an experiment that is not in a real list is still not in the ad account', async () => {
  body = '{"data":[]}';
  const res = await call('ads_experiment_abtest_get_test', { study_id: '5' });
  expect([res.status, res.body.error]).toEqual([400, 'That experiment is not in the selected ad account.']);
});

it('a change whose read-back gets an HTML page still counts as unclear', async () => {
  body = '<html>Log in to Facebook</html>';
  const error: any = await metaService.listCampaigns('123', 't').catch((e) => e);
  expect(isOutcomeUnknownFailure({ success: false, error: error.message })).toBe(true);
});
