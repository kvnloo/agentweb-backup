/**
 * ENG-3691: a list scoped to a campaign or ad set leaves the same failed-call reason as the list without one when Meta
 * fails its lookup for a temporary reason. Real route, gateway, registry, handlers and Meta SDK against a local server.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import { format } from 'util';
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

let answers: [number, unknown][] = [];
let drop = false;
const paths: string[] = [];
/** Each request gets the next answer; the last one repeats. */
const meta = http.createServer((req, res) => {
  paths.push(String(req.url).split('?')[0].replace(/^\/v[\d.]+/, ''));
  if (drop) { req.socket.destroy(); return; }
  const [status, body] = answers.length > 1 ? answers.shift()! : answers[0];
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
});

beforeAll(async () => {
  await new Promise<void>((done) => { meta.listen(0, '127.0.0.1', done); });
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(async () => { meta.closeAllConnections(); await new Promise((done) => { meta.close(done); }); });
beforeEach(() => {
  jest.clearAllMocks();
  paths.length = 0;
  drop = false;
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

const PLEASE_RETRY = 'against the selected ad account; please retry';
const LISTS: [string, string, Record<string, unknown>][] = [
  ['ad sets of a campaign', 'AD_SET', { campaign_id: '1' }],
  ['ads of a campaign', 'AD', { campaign_id: '1' }],
  ['ads of an ad set', 'AD', { ad_set_id: '1' }],
  ['creatives of an ad set', 'AD_CREATIVE', { ad_set_id: '1' }],
];

describe.each(LISTS)('LIST: %s', (_name, entity_type, scope) => {
  const list = async (args = {}) => JSON.stringify((await call('meta_ads_read', { action: 'LIST', entity_type, ...args })).body);

  it.each([
    ['a server error', 500, { error: { message: 'Service temporarily unavailable', code: 2 } }, ['upstream_5xx', 500]],
    ['a temporary block', 400, { error: { message: 'Temporarily blocked', code: 368, type: 'OAuthException' } }, ['upstream_rejected', 400]],
    ['an error without a code', 503, { error: { message: 'Something went wrong' } }, ['upstream_5xx', 503]],
    ['an HTML page', 502, '<html>Bad Gateway</html>', undefined],
    ['no answer', 0, undefined, ['no_response', undefined]],
  ] as [string, number, unknown, unknown[] | undefined][])('%s leaves the reason of the list without an ID', async (_reason, status, body, row) => {
    if (body === undefined) drop = true; else answers = [[status, body]];
    await list();
    const [unscoped] = rows();
    expect(unscoped[0]).toBeTruthy();
    recordFailure.mockClear();
    paths.length = 0;

    const answer = await list(scope);
    expect(rows()).toEqual([row ?? unscoped]);
    expect(rows()).toEqual([unscoped]);
    expect(answer).toContain(PLEASE_RETRY);
    expect(answer).not.toMatch(/upstream_|no_response|invalid_output/);
    notBilled();
  });

  it('an ID in another ad account leaves no reason from Meta, because Meta did answer', async () => {
    answers = [[200, { id: '1', account_id: '999888' }]];
    expect(await list(scope)).toContain('is not available in the selected ad account');
    expect(rows()).toEqual([[undefined, undefined]]);
    notBilled();
  });
});
