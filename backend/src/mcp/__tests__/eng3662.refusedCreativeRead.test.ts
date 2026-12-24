/**
 * ENG-3662: a creative read or an ad preview that Meta refuses gives the caller Meta's message and a next step, like every
 * other Meta read, not a 500. So does a read that needs the user to fix the Meta connection. Real route, gateway, registry,
 * handlers and Meta SDK against a local server; only the logins and stores are fake.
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
import { agentModeService } from '../../services/agentModeService';
import { metaService } from '../../services/metaService';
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

const CREATIVE_READS: [string, Record<string, unknown>][] = [
  ['GET', { action: 'GET', entity_type: 'AD_CREATIVE', params: { creative_id: '5' } }],
  ['PREVIEW', { action: 'PREVIEW', entity_type: 'AD_CREATIVE', params: { creative_id: '5', ad_format: 'MOBILE_FEED_STANDARD' } }],
];

describe.each(CREATIVE_READS)('an AD_CREATIVE %s that Meta refuses', (_action, args) => {
  it("answers Meta's message and a next step", async () => {
    refuse(400, { message: '(#100) Bad field', code: 100 });
    const res = await call('meta_ads_read', args);
    expect([res.status, res.body.error]).toEqual([400, 'Meta refused this read: (#100) Bad field (code 100)']);
    expect(res.body.next_step).toContain('Meta rejected a value in this request');
    expect(rows()).toEqual([['meta_100', 400]]);
    notBilled();
  });

  it('asks for a reconnect when the login expired, as a campaign read does', async () => {
    refuse(401, { message: 'Error validating access token', code: 190, type: 'OAuthException' });
    const campaign = await call('meta_ads_read', { action: 'GET', entity_type: 'CAMPAIGN', campaign_id: '5' });
    recordFailure.mockClear();
    const res = await call('meta_ads_read', args);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Ask the user to reconnect Meta');
    expect(res.body.next_step).toContain('Call zoma_status');
    expect(res.body.next_step).toBe(campaign.body.next_step);
    expect(rows()).toEqual([['auth', 401]]);
    notBilled();
  });

  it('a temporary failure says to try again, not to correct the request', async () => {
    refuse(500, { message: 'Service temporarily unavailable', code: 2 });
    const res = await call('meta_ads_read', args);
    expect(res.body.error).toContain('try again shortly');
    expect(res.body.next_step).not.toContain('Do not retry');
    expect(rows()).toEqual([['upstream_5xx', 500]]);
  });
});

it('a preview that Meta refuses after the creative was read answers the same', async () => {
  jest.spyOn(metaService, 'getAdCreative').mockResolvedValueOnce({ id: '5', account_id: '123' } as any);
  jest.spyOn(axios, 'get').mockRejectedValueOnce(Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { error: { message: '(#100) Bad format', code: 100 } } } }));
  const res = await call('meta_ads_read', CREATIVE_READS[1][1]);
  expect([res.status, res.body.error]).toEqual([400, 'Meta refused this read: (#100) Bad format (code 100)']);
  expect(res.body.next_step).toBeTruthy();
  notBilled();
});

it.each([
  ['meta_ads_read', { action: 'GET', entity_type: 'CAMPAIGN', campaign_id: '5' }],
  ['list_meta_ads_campaigns', {}],
])('%s: a missing ads permission is explained and recorded, not an internal error', async (tool, args) => {
  refuse(403, { message: '(#200) Ad account owner has NOT granted ads_management or ads_read permission', code: 200, type: 'OAuthException' });
  const res = await call(tool, args);
  expect(res.status).toBe(400);
  expect(res.body.error).toContain('Meta Ads access is not authorized');
  expect(res.body.next_step).toBeTruthy();
  expect(rows()).toEqual([['auth', undefined]]);
  notBilled();
});

describe.each(['AD_CREATIVE', 'AD_SET', 'AD'])('an %s list that Meta refuses', (entity_type) => {
  const list = (type: string) => call('meta_ads_read', { action: 'LIST', entity_type: type });

  it('asks for a reconnect when the login expired, with the message and next step of a campaign list', async () => {
    refuse(400, { message: 'Error validating access token', code: 190, type: 'OAuthException' });
    const campaigns = await list('CAMPAIGN');
    recordFailure.mockClear();
    const res = await list(entity_type);
    expect(res.body.result?.message ?? res.body.message).toContain('Ask the user to reconnect Meta');
    expect([res.status, res.body.next_step, res.body.result?.message]).toEqual([campaigns.status, campaigns.body.next_step, campaigns.body.result?.message]);
    expect(rows()).toEqual([['auth', 400]]);
    notBilled();
  });

  it('names a missing permission, a temporary failure, and leaves a rejected value as Meta worded it', async () => {
    const said = async () => { const r = await list(entity_type); return JSON.stringify(r.body); };
    refuse(403, { message: 'Permissions error', code: 200 });
    expect(await said()).toContain('Meta refused this read for a permission reason');
    refuse(500, { message: 'Service temporarily unavailable', code: 2 });
    expect(await said()).toContain('try again shortly');
    refuse(400, { message: '(#100) Bad field', code: 100 });
    expect(await said()).toContain('"message":"(#100) Bad field"');
    expect(rows()).toEqual([['auth', 403], ['upstream_5xx', 500], ['upstream_rejected', 400]]);
    notBilled();
  });
});

it("Meta's message is logged without the access token it repeats", async () => {
  const token = `EAA${'b'.repeat(40)}`;
  refuse(400, { message: `Malformed access token ${token}`, code: 190 });
  for (const [, args] of CREATIVE_READS) await call('meta_ads_read', args);
  const logged = JSON.stringify((console.error as jest.Mock).mock.calls.filter(([m]) => String(m).includes('Structured Data')));
  expect(logged).toContain('[redacted]');
  expect(logged).not.toContain(token);
});

it('a refused preview is thrown without the access token Meta repeats', async () => {
  const token = `EAA${'b'.repeat(40)}`;
  jest.spyOn(axios, 'get').mockRejectedValueOnce(Object.assign(new Error('Request failed'), { response: { status: 400, data: { error: { message: `Malformed access token ${token}`, code: 190 } } } }));
  await expect(metaService.generateAdPreview('t', '5', 'MOBILE_FEED_STANDARD')).rejects.toThrow('Malformed access token [redacted]');
});

it("an error in Zoma's own code is still a 500, also when it carries a Node error code", async () => {
  for (const own of [new TypeError("Cannot read properties of undefined (reading 'id')"), Object.assign(new TypeError('bad argument'), { code: 'ERR_INVALID_ARG_TYPE', structuredError: { message: 'bad argument', code: 'ERR_INVALID_ARG_TYPE' } })]) {
    jest.spyOn(metaService, 'getAdCreative').mockRejectedValueOnce(own);
    expect((await call('meta_ads_read', CREATIVE_READS[0][1])).status).toBe(500);
  }
});
