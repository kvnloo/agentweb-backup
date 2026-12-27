/**
 * ENG-3673: a Meta read that ends in the rate limit leaves one failed-call row with `rate_limit` and Meta's HTTP status,
 * also when the handler catches the limit and returns a failed result of its own. Real route, gateway, registry, handlers
 * and backoff; Meta's answers, the logins and the stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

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
const realAdapter = axios.defaults.adapter;

/** Meta's answers in order; the last one repeats. */
let answers: { status: number; body: unknown }[] = [];
let asked = 0;
const next = () => answers[Math.min(asked++, answers.length - 1)];

beforeEach(() => {
  jest.clearAllMocks();
  asked = 0;
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  // The place search uses fetch, Meta's SDK uses axios.
  jest.spyOn(global, 'fetch').mockImplementation(async () => { const { status, body } = next(); return new Response(JSON.stringify(body), { status }); });
  axios.defaults.adapter = async (config: any) => {
    const { status, body } = next();
    const response = { status, data: body, headers: {}, config, statusText: '' } as any;
    if (status >= 400) throw Object.assign(new Error(`Request failed with status code ${status}`), { config, response, isAxiosError: true });
    return response;
  };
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
afterEach(() => { axios.defaults.adapter = realAdapter; jest.restoreAllMocks(); });

const READS: [string, Record<string, unknown>][] = [
  ['a place search', { action: 'SEARCH', entity_type: 'TARGETING', params: { q: 'Austin', type: 'adgeolocation' } }],
  ['an interest search', { action: 'SEARCH', entity_type: 'TARGETING', params: { q: 'golf', type: 'adinterest' } }],
  ['a list of Pages', { action: 'LIST', entity_type: 'PAGE' }],
  ['a list of datasets', { action: 'LIST', entity_type: 'DATASET' }],
  ['a list of campaigns', { action: 'LIST', entity_type: 'CAMPAIGN' }],
];
const read = (args: Record<string, unknown>) =>
  request(app).post('/api/meta-toolkit/tools/meta_ads_read/call').set('Authorization', 'Bearer aw_k').send({ args });
const rows = () => recordFailure.mock.calls.map(([r]) => [r.errorCode, r.httpStatus]);

describe.each(READS)('%s', (_name, args) => {
  it.each([[400, 17], [429, 4]])('that Meta limits with HTTP %i and code %i says when to retry and leaves the reason', async (status, code) => {
    answers = [{ status, body: { error: { code, message: 'User request limit reached' } } }];
    const res = await read(args);
    expect(JSON.stringify(res.body)).toContain('Meta rate limited this call. Estimated time to regain access: 1 minute(s). Retry later.');
    expect(rows()).toEqual([['rate_limit', status]]);
    expect(recordUsage).not.toHaveBeenCalled();
    expect(reportBillableCall).not.toHaveBeenCalled();
  });
});

it('a place search that works on the second try is an ordinary answer', async () => {
  answers = [{ status: 400, body: { error: { code: 17 } } }, { status: 200, body: { data: [{ key: '7', name: 'Austin' }] } }];
  const res = await read(READS[0][1]);
  expect(res.status).toBe(200);
  expect(JSON.stringify(res.body)).toContain('Austin');
  expect(recordFailure).not.toHaveBeenCalled();
  expect(recordUsage).toHaveBeenCalledTimes(1);
});

it('a place search that Meta refuses after a limit keeps the reason of the refusal', async () => {
  answers = [{ status: 400, body: { error: { code: 17 } } }, { status: 403, body: { error: { code: 200, message: 'Permissions error' } } }];
  await read(READS[0][1]);
  expect(rows()).toEqual([['auth', 403]]);
});
