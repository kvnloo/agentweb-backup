/**
 * ENG-3666: when Meta refuses to read one ad, the Pages, a targeting search or the datasets, the failed-call row says why
 * and an expired login asks for a reconnect. Real route, gateway, registry, handlers and Meta SDK against a local server;
 * only the logins and stores are fake.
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
const app = express().use(express.json()).use('/api/meta-toolkit', router);
const realCall = gateway.handleMetaToolkitCall;
const recordFailure = jest.fn();
const recordUsage = jest.fn();
const reportBillableCall = jest.fn();

let status = 400;
let body: unknown = {};
const meta = http.createServer((_req, res) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); });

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

const refuse = (httpStatus: number, error: Record<string, unknown>) => { status = httpStatus; body = { error }; };

const read = (args: Record<string, unknown>) => call('meta_ads_read', args);
const said = (res: any): string => res.body.result?.message ?? res.body.message ?? res.body.error;

const READS: [string, Record<string, unknown>][] = [
  ['GET on AD', { action: 'GET', entity_type: 'AD', ad_id: '5' }],
  ['LIST on PAGE', { action: 'LIST', entity_type: 'PAGE' }],
  ['SEARCH on TARGETING', { action: 'SEARCH', entity_type: 'TARGETING', params: { q: 'golf', type: 'adinterest' } }],
  ['SEARCH on TARGETING for a place', { action: 'SEARCH', entity_type: 'TARGETING', params: { q: 'Austin', type: 'adgeolocation' } }],
  ['LIST on DATASET', { action: 'LIST', entity_type: 'DATASET' }],
];

// The place search calls graph.facebook.com with fetch, not through the SDK.
const realFetch = global.fetch;
beforeEach(() => {
  jest.spyOn(global, 'fetch').mockImplementation((url: any, init?: any) =>
    realFetch(String(url).replace('https://graph.facebook.com', `http://127.0.0.1:${(meta.address() as any).port}`), init));
});

describe.each(READS)('%s that Meta refuses', (_name, args) => {
  it('asks for a reconnect when the login expired, with the next step of a campaign list', async () => {
    refuse(400, { message: 'Error validating access token', code: 190, type: 'OAuthException' });
    const campaigns = await read({ action: 'LIST', entity_type: 'CAMPAIGN' });
    recordFailure.mockClear();
    const res = await read(args);
    expect(said(res)).toContain('Ask the user to reconnect Meta');
    expect([res.status, res.body.next_step]).toEqual([campaigns.status, campaigns.body.next_step]);
    expect(rows()).toEqual([['auth', 400]]);
    notBilled();
  });

  it('says why for a missing permission, a rejected value and a temporary failure', async () => {
    refuse(403, { message: 'Permissions error', code: 200 });
    expect(said(await read(args))).toContain('Meta refused this read for a permission reason');
    refuse(400, { message: '(#100) Bad field', code: 100 });
    expect(said(await read(args))).toContain('(#100) Bad field');
    refuse(500, { message: 'Service temporarily unavailable', code: 2 });
    const temporary = await read(args);
    expect(said(temporary)).toContain('try again shortly');
    expect(String(temporary.body.next_step)).not.toContain('Do not retry');
    expect(rows()).toEqual([['auth', 403], ['upstream_rejected', 400], ['upstream_5xx', 500]]);
    notBilled();
  });
});

it('an ad from another ad account is still refused by Zoma, without a reconnect or a reason from Meta', async () => {
  status = 200; body = { id: '5', name: 'Theirs', account_id: '999' };
  const res = await read(READS[0][1]);
  expect(JSON.stringify(res.body)).not.toMatch(/reconnect|Theirs/);
  expect(recordUsage).not.toHaveBeenCalled();
});

it('answers that succeed are unchanged', async () => {
  status = 200; body = { data: [{ id: '7', name: 'Golf' }] };
  for (const [, args] of READS.slice(1)) {
    const res = await read(args);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain('"id":"7"');
    expect(JSON.stringify(res.body)).not.toContain('"details"');
  }
  expect(recordFailure).not.toHaveBeenCalled();
});
