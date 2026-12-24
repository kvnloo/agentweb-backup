/**
 * ENG-3672: a list scoped to a campaign or ad set that Meta refuses to look up gives Meta's reason, not "please retry".
 * Real route, gateway, registry, handlers and Meta SDK against a local server; only the logins and stores are fake.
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
const paths: string[] = [];
/** Each request gets the next answer; the last one repeats. */
const meta = http.createServer((req, res) => {
  paths.push(String(req.url).split('?')[0].replace(/^\/v[\d.]+/, ''));
  const [status, body] = answers.length > 1 ? answers.shift()! : answers[0];
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
});

beforeAll(async () => {
  await new Promise<void>((done) => { meta.listen(0, '127.0.0.1', done); });
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(async () => { meta.closeAllConnections(); await new Promise((done) => { meta.close(done); }); });
beforeEach(() => {
  jest.clearAllMocks();
  paths.length = 0;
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


const UNKNOWN_ID = "Unsupported get request. Object with ID '1' does not exist, cannot be loaded due to missing permissions, or does not support this operation.";
const PLEASE_RETRY = 'against the selected ad account; please retry';

const LISTS: [string, Record<string, unknown>][] = [
  ['ad sets of a campaign', { action: 'LIST', entity_type: 'AD_SET', campaign_id: '1' }],
  ['ads of a campaign', { action: 'LIST', entity_type: 'AD', campaign_id: '1' }],
  ['ads of an ad set', { action: 'LIST', entity_type: 'AD', ad_set_id: '1' }],
  ['creatives of an ad set', { action: 'LIST', entity_type: 'AD_CREATIVE', ad_set_id: '1' }],
];

describe.each(LISTS)('LIST: %s', (_name, args) => {
  const list = async () => {
    const res = await call('meta_ads_read', args);
    return JSON.stringify(res.body);
  };

  it("an ID that Meta can't load answers Meta's message, after one lookup", async () => {
    answers = [[400, { error: { message: UNKNOWN_ID, code: 100, error_subcode: 33, type: 'GraphMethodException' } }]];
    const answer = await list();
    expect(answer).toContain(UNKNOWN_ID);
    expect(answer).not.toContain(PLEASE_RETRY);
    expect(paths).toEqual(['/1']);
    expect(rows()).toHaveLength(1);
    expect(rows()[0][0]).not.toBe('upstream_5xx');
    notBilled();
  });

  it('an expired login asks for a reconnect, after one lookup', async () => {
    answers = [[401, { error: { message: 'Error validating access token: Session has expired', code: 190, type: 'OAuthException' } }]];
    const answer = await list();
    expect(answer).toContain('Ask the user to reconnect Meta');
    expect(answer).not.toContain(PLEASE_RETRY);
    expect(paths).toEqual(['/1']);
    expect(rows()[0][0]).toBe('auth');
  });

  it('an access token that Meta repeats does not reach the caller', async () => {
    answers = [[400, { error: { message: 'Malformed access token EAAB1234567890abcdefghijkl', code: 190, type: 'OAuthException' } }]];
    const answer = await list();
    expect(answer).toContain('Malformed access token [redacted]');
    expect(answer).not.toContain('EAAB1234567890');
  });

  it('the refused lookup is logged without the access token of the request', async () => {
    answers = [[400, { error: { message: UNKNOWN_ID, code: 100, error_subcode: 33, type: 'GraphMethodException' } }]];
    await list();
    const logged = (console.error as jest.Mock).mock.calls.map((line) => format(...line)).join('\n');
    expect(logged).toContain(UNKNOWN_ID);
    expect(logged).not.toContain('secret-token');
  });

  it('a missing permission is not called temporary', async () => {
    answers = [[403, { error: { message: 'Permissions error', code: 200, type: 'OAuthException' } }]];
    const answer = await list();
    expect(answer).toContain('Permissions error');
    expect(answer).not.toContain(PLEASE_RETRY);
    expect(paths).toEqual(['/1']);
  });

  it.each([
    ['a server error', 500, { error: { message: 'Service temporarily unavailable', code: 2 } }],
    ['throttling', 400, { error: { message: 'User request limit reached', code: 17 } }],
    ['a temporary block', 400, { error: { message: 'The action attempted has been deemed abusive or is otherwise disallowed', code: 368, type: 'OAuthException' } }],
    ['a temporary block with HTTP 403', 403, { error: { message: 'Temporarily blocked', code: 368, type: 'OAuthException' } }],
    ['an error that Meta calls transient', 400, { error: { message: 'Try again', code: 100, is_transient: true } }],
    ['a code we do not know', 400, { error: { message: 'Something went wrong', code: 960 } }],
    ['an error without a code', 400, { error: { message: 'Something went wrong' } }],
  ])('%s still gets one retry, then the same message as before', async (_reason, status, body) => {
    answers = [[status, body]];
    expect(await list()).toContain(PLEASE_RETRY);
    expect(paths).toEqual(['/1', '/1']);
    notBilled();
  });

  it.each([
    [500, { message: 'Service temporarily unavailable', code: 2 }],
    [400, { message: 'Temporarily blocked', code: 368 }],
  ])('a lookup that works on the second try still lists (HTTP %i, %j)', async (status, error) => {
    answers = [[status, { error }], [200, { id: '1', account_id: '123' }], [200, { data: [] }]];
    expect(await list()).toMatch(/success\W+true/);
    expect(paths.slice(0, 2)).toEqual(['/1', '/1']);
    expect(paths.length).toBeGreaterThan(2);
  });

  it('an ID in another ad account is refused, without naming that account and without listing', async () => {
    answers = [[200, { id: '1', account_id: '999888' }]];
    const answer = await list();
    expect(answer).toContain('is not available in the selected ad account');
    expect(answer).not.toContain('999888');
    expect(paths).toEqual(['/1']);
  });
});
