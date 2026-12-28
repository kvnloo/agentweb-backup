/**
 * ENG-3700: a Meta list whose answer is valid JSON without a list says that the answer could not be read, instead of the SDK's
 * "Cannot read properties of undefined". Real route, gateway, registry, handlers and Meta SDK against a local server; only the
 * logins and stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import http from 'http';
import express from 'express';
import request from 'supertest';
import { FacebookAdsApi } from 'facebook-nodejs-business-sdk';
import * as gateway from '../metaToolkitGateway';
import type { MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { executeMetaToolkitCall } from '../metaToolkitManifest';
import { agentModeService } from '../../services/agentModeService';
import router from '../../routes/metaToolkit';

const ACCOUNTS = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management'] } }];
const UNREADABLE = "Meta's answer could not be read. Try the read again shortly.";
const app = express().use(express.json()).use('/api/meta-toolkit', router);
const realCall = gateway.handleMetaToolkitCall;
const recordFailure = jest.fn();
const recordUsage = jest.fn();
const reportBillableCall = jest.fn();

let body = '{}';
const meta = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(body); });

beforeAll(async () => {
  await new Promise<void>((done) => { meta.listen(0, '127.0.0.1', done); });
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(async () => { meta.closeAllConnections(); await new Promise((done) => { meta.close(done); }); });
beforeEach(() => {
  jest.clearAllMocks();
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

const call = (tool: string, args: Record<string, unknown> = {}) =>
  request(app).post(`/api/meta-toolkit/tools/${tool}/call`).set('Authorization', 'Bearer aw_k').send({ args });
const rows = () => recordFailure.mock.calls.map(([r]) => [r.errorCode, r.httpStatus]);
const notBilled = () => { expect(recordUsage).not.toHaveBeenCalled(); expect(reportBillableCall).not.toHaveBeenCalled(); };

const LISTS: [string, Record<string, unknown>][] = [
  ['list_meta_ads_campaigns', {}],
  ...['CAMPAIGN', 'AD_SET', 'AD', 'AD_CREATIVE', 'CUSTOM_AUDIENCE'].map((entity_type): [string, Record<string, unknown>] => ['meta_ads_read', { action: 'LIST', entity_type }]),
];

describe.each(LISTS)('%s %j', (tool, args) => {
  it.each(['{}', '{"data":{}}', '{"data":null}'])('says that %s could not be read', async (given) => {
    body = given;
    const res = await call(tool, args);
    expect(res.body.result).toMatchObject({ success: false, message: UNREADABLE, error: UNREADABLE });
    expect(JSON.stringify(res.body)).not.toMatch(/Cannot read|undefined|is not a function/);
    expect(rows()).toEqual([['invalid_output', undefined]]);
    notBilled();
  });

  it('still answers an empty list', async () => {
    body = '{"data":[]}';
    expect((await call(tool, args)).body.result.success).toBe(true);
    expect(rows()).toEqual([]);
  });
});
