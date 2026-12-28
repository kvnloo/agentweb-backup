/**
 * ENG-3677: a report or a custom audience list that Meta refuses leaves one failed-call row with the reason a campaign list
 * leaves for the same answer, and the answer to the caller doesn't change. Real route, gateway, registry and handlers;
 * Meta's answers, the logins and the stores are fake.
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

const call = (tool: string, args: Record<string, unknown>) =>
  request(app).post(`/api/meta-toolkit/tools/${tool}/call`).set('Authorization', 'Bearer aw_k').send({ args });
const rows = () => recordFailure.mock.calls.map(([r]) => [r.errorCode, r.httpStatus]);
const report = (args: Record<string, unknown> = {}) =>
  call('call_meta_ads_insights_api', { object_type: 'account', fields: ['spend'], date_preset: 'last_7d', ...args });
const READS: [string, () => request.Test][] = [
  ['a report', () => report()],
  ['a list of custom audiences', () => call('meta_ads_read', { action: 'LIST', entity_type: 'CUSTOM_AUDIENCE' })],
];
const REFUSALS: [string, number, Record<string, unknown>, string][] = [
  ['an expired login', 400, { code: 190, type: 'OAuthException', message: 'Error validating access token' }, 'auth'],
  ['a missing permission', 403, { code: 200, message: 'Permissions error' }, 'auth'],
  ['an unknown object', 400, { code: 100, message: "Object with ID '1' does not exist" }, 'upstream_rejected'],
  ['a failure at Meta', 500, { code: 2, message: 'Service temporarily unavailable' }, 'upstream_5xx'],
];

describe.each(READS)('%s that Meta refuses', (_name, read) => {
  it.each(REFUSALS)('for %s leaves the reason of a campaign list', async (_why, status, error, reason) => {
    answers = [{ status, body: { error } }];
    await call('meta_ads_read', { action: 'LIST', entity_type: 'CAMPAIGN' });
    expect(rows()).toEqual([[reason, status]]);
    recordFailure.mockClear();
    const res = await read();
    expect(rows()).toEqual([[reason, status]]);
    expect(JSON.stringify(res.body)).toContain(String(error.message));
    expect(JSON.stringify(res.body)).not.toMatch(/errorClass|upstream_/);
    expect(recordUsage).not.toHaveBeenCalled();
    expect(reportBillableCall).not.toHaveBeenCalled();
  });
});

it('a report with a field that Meta refuses leaves the reason and the HTTP status, and the answer has neither', async () => {
  answers = [{ status: 400, body: { error: { code: 100, message: '(#100) spend is not valid for fields param' } } }];
  const res = await report();
  expect(rows()).toEqual([['upstream_rejected', 400]]);
  expect(JSON.stringify(res.body)).toContain('Meta rejected the requested insights field(s): spend. Do not retry the same request');
  expect(JSON.stringify(res.body)).not.toMatch(/errorClass|upstream_|"code"/);
  expect(recordUsage).not.toHaveBeenCalled();
});

it("a report that our own database stops, or that Zoma refuses, doesn't blame Meta", async () => {
  jest.spyOn(agentModeService as any, 'getMetaCredentials').mockRejectedValue(Object.assign(new Error('Too many requests'), { code: 'ThrottlingException', statusCode: 400 }));
  await report();
  await report({ time_range: { since: '2026-12-02', until: '2026-12-01' } });
  expect(rows()).toEqual([[undefined, undefined], ['invalid_args', undefined]]); // ENG-3693: the second one is Zoma's refusal
  expect(asked).toBe(0);
});

it('a list of custom audiences that works is an ordinary answer', async () => {
  answers = [{ status: 200, body: { data: [{ id: '7', name: 'Golfers' }] } }];
  const res = await READS[1][1]();
  expect(res.status).toBe(200);
  expect(JSON.stringify(res.body)).toContain('Golfers');
  expect(recordFailure).not.toHaveBeenCalled();
  expect(recordUsage).toHaveBeenCalledTimes(1);
});
