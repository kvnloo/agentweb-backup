/**
 * ENG-3659: a Meta read whose answer is cut off, or is not JSON, says that Meta's answer could not be read, with a reason on
 * its failed-call row, instead of the SDK's parser text. Real route, gateway, registry, handlers and Meta SDK against a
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
import { agentModeService } from '../../services/agentModeService';
import { metaService } from '../../services/metaService';
import { markUnreadableMetaAnswer, readableReadFailure } from '../../utils/metaErrorDetail';
import router from '../../routes/metaToolkit';

const ACCOUNTS = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management'] } }];
const UNREADABLE = "Meta's answer could not be read. Try the read again shortly.";
const app = express().use(express.json()).use('/api/meta-toolkit', router);
const realCall = gateway.handleMetaToolkitCall;
const recordFailure = jest.fn();
const recordUsage = jest.fn();
const reportBillableCall = jest.fn();

const answers: Record<string, http.RequestListener> = {
  'cut off': (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': 500 });
    res.write('{"dat');
    setTimeout(() => req.socket.destroy(), 20);
  },
  'an HTML 502': (_req, res) => { res.writeHead(502, { 'content-type': 'text/html' }); res.end('<html>Bad Gateway</html>'); },
  'an empty 502': (_req, res) => { res.writeHead(502); res.end(); },
  dropped: (req) => { req.socket.destroy(); },
  refused: (_req, res) => { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: '(#100) Bad field', code: 100 } })); },
};
let answer = answers.refused;
const meta = http.createServer((req, res) => answer(req, res));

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

const READS: [string, Record<string, unknown>][] = [
  ['meta_ads_read', { action: 'LIST', entity_type: 'CAMPAIGN' }],
  ['meta_ads_read', { action: 'LIST', entity_type: 'AD_SET' }],
  ['meta_ads_read', { action: 'LIST', entity_type: 'PAGE' }],
  ['meta_ads_read', { action: 'GET', entity_type: 'AD', ad_id: '5' }],
  ['list_meta_ads_campaigns', {}],
];

describe.each(['cut off', 'an HTML 502', 'an empty 502'])('Meta answers %s', (kind) => {
  it.each(READS)('%s %j says the answer could not be read', async (tool, args) => {
    answer = answers[kind];
    const res = await call(tool, args);
    expect(res.body.result).toMatchObject({ success: false, message: UNREADABLE, error: UNREADABLE });
    expect(JSON.stringify(res.body)).not.toMatch(/JSON|Cannot read|undefined/);
    expect(rows()).toEqual([['invalid_output', undefined]]);
    notBilled();
  });

  it('a creative read, which throws, is refused with the same message', async () => {
    answer = answers[kind];
    const res = await call('meta_ads_read', { action: 'GET', entity_type: 'AD_CREATIVE', params: { creative_id: '5' } });
    expect([res.status, res.body.error]).toEqual([400, UNREADABLE]);
    expect(rows()).toEqual([['invalid_output', undefined]]);
    notBilled();
  });
});

it('a creative read that Meta never answers says so and leaves a row', async () => {
  answer = answers.dropped;
  const res = await call('meta_ads_read', { action: 'GET', entity_type: 'AD_CREATIVE', params: { creative_id: '5' } });
  expect([res.status, res.body.error]).toEqual([400, 'Meta did not answer this read. Try it again shortly.']);
  expect(rows()).toEqual([['no_response', undefined]]);
});

it("a creative read that passes Zoma's own time limit counts as a timeout", async () => {
  jest.spyOn(metaService, 'getAdCreative').mockRejectedValueOnce(new Error('Meta ad creative did not respond within 30000ms'));
  const res = await call('meta_ads_read', { action: 'GET', entity_type: 'AD_CREATIVE', params: { creative_id: '5' } });
  expect([res.status, res.body.error]).toEqual([400, 'Meta did not answer this read. Try it again shortly.']);
  expect(rows()).toEqual([['timeout', undefined]]);
});

it.each([
  ['an HTML 200', () => Promise.resolve({ data: '<html></html>' })],
  ['an HTML 502', () => Promise.reject(Object.assign(new Error('Request failed with status code 502'), { response: { status: 502, data: '<html></html>' } }))],
  ['a cut-off answer', () => Promise.reject(Object.assign(new Error('stream has been aborted'), { response: { status: 200 } }))],
])('an ad preview that gets %s says the answer could not be read', async (_kind, answerPreview) => {
  jest.spyOn(metaService, 'getAdCreative').mockResolvedValueOnce({ id: '5', account_id: '123' } as any);
  jest.spyOn(axios, 'get').mockImplementationOnce(answerPreview as any);
  const res = await call('meta_ads_read', { action: 'PREVIEW', entity_type: 'AD_CREATIVE', params: { creative_id: '5', ad_format: 'MOBILE_FEED_STANDARD' } });
  expect([res.status, res.body.error]).toEqual([400, UNREADABLE]);
  expect(rows()).toEqual([['invalid_output', undefined]]);
});

it.each(READS)('%s %j: a refusal from Meta keeps its message', async (tool, args) => {
  answer = answers.refused;
  const res = await call(tool, args);
  expect(res.body.result.error).toContain('(#100) Bad field');
  expect(rows()).toHaveLength(1);
  expect(rows()[0][0]).not.toBe('invalid_output');
});

it("an error in Zoma's own code is not put on Meta, whatever its text", async () => {
  let own: any;
  try { (undefined as any).error; } catch (error) { own = error; }
  const text = own.message;
  markUnreadableMetaAnswer(own);
  expect(own.message).toBe(text);
  const result = { success: false, error: text };
  expect(readableReadFailure(result)).toBe(result);
  jest.spyOn(agentModeService, 'callMetaMarketingApi').mockRejectedValueOnce(own);
  expect((await call('meta_ads_read', { action: 'LIST', entity_type: 'CAMPAIGN' })).status).toBe(500);
});

it('a change that ended the same way still counts as unclear', () => {
  const error = new SyntaxError('Unexpected end of JSON input');
  error.stack = 'at constructErrorResponse (facebook-nodejs-business-sdk/dist/cjs.js:1:1)';
  markUnreadableMetaAnswer(error);
  markUnreadableMetaAnswer(error);
  expect(error.message).toBe("Meta's answer could not be read: Unexpected end of JSON input");
  expect(isOutcomeUnknownFailure({ success: false, error: error.message })).toBe(true);
});
