/**
 * ENG-3661: a pixel, custom conversion or activity log read that Meta never answers, or answers only halfway, is recorded
 * with that reason, not as a Meta error or a refusal. Real route, gateway, handlers and axios against a local server; only
 * the logins and stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import http from 'http';
import axios from 'axios';
import express from 'express';
import request from 'supertest';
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

const dropped: http.RequestListener = (req) => { req.socket.destroy(); };
const cutOff: http.RequestListener = (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': 500 });
  res.write('{"dat');
  setTimeout(() => req.socket.destroy(), 20);
};
const badGateway: http.RequestListener = (_req, res) => { res.writeHead(502); res.end(); };
const refused: http.RequestListener = (_req, res) => {
  res.writeHead(400, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: '(#100) Bad field', code: 100 } }));
};
let answer = refused;
let redirect: number;
const meta = http.createServer((req, res) => answer(req, res));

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
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue(ACCOUNTS), execute: executeMetaToolkitCall,
    recordUsage: recordUsage.mockResolvedValue(true), recordFailure: recordFailure.mockResolvedValue(true), reportBillableCall,
    metaCatalogsEnabledFor: async () => true, unavailableToolMessage: () => null, now: () => Date.now(), sleep: async () => undefined,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  jest.spyOn(gateway, 'handleMetaToolkitCall').mockImplementation((req) => realCall(req, deps));
  jest.spyOn(agentModeService as any, 'getMetaCredentials').mockResolvedValue({ accountId: '123', accessToken: 'secret-token' });
});

const call = (tool: string, args: Record<string, unknown>) =>
  request(app).post(`/api/meta-toolkit/tools/${tool}/call`).set('Authorization', 'Bearer aw_k').send({ args });
const rows = () => recordFailure.mock.calls.map(([r]) => [r.errorCode, r.httpStatus]);
const notBilled = () => { expect(recordUsage).not.toHaveBeenCalled(); expect(reportBillableCall).not.toHaveBeenCalled(); };

const READS: [string, Record<string, unknown>][] = [
  ['ads_get_datasets', {}],
  ['ads_get_dataset_stats', { pixel_id: '5' }],
  ['ads_get_customconversions', {}],
  ['ads_account_get_activity_logs', {}],
];

it.each(READS)('%s: a dropped connection is recorded as network_error', async (tool, args) => {
  answer = dropped;
  const res = await call(tool, args);
  expect(res.body.result.message).toContain('try again shortly');
  expect(rows()).toEqual([['network_error', undefined]]);
  notBilled();
});

it.each(READS)('%s: an answer that stops halfway is recorded as unreadable, without its 200', async (tool, args) => {
  answer = cutOff;
  const res = await call(tool, args);
  expect(res.body.result.message).toMatch(/^Meta's answer could not be read\. .*try again shortly\.$/);
  expect(res.body.result.code).toBeUndefined();
  expect(rows()).toEqual([['invalid_output', undefined]]);
  notBilled();
});

it.each(READS)('%s: a refusal and a 502 keep their reason', async (tool, args) => {
  answer = refused;
  expect((await call(tool, args)).body.result.message).toContain('(#100) Bad field');
  answer = badGateway;
  await call(tool, args);
  expect(rows().map(([reason]) => reason)).toEqual(['upstream_rejected', 'upstream_5xx']);
});
