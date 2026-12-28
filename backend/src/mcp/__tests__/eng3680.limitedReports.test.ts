/**
 * ENG-3680: a report that ends in Meta's rate limit says when to retry and is never called a write. Real route, gateway,
 * registry, handlers and backoff; Meta's answers, the logins and the stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));
jest.mock('../../services/agentMode/sandboxPolling', () => ({ ...jest.requireActual('../../services/agentMode/sandboxPolling'), sandboxAwarePollDelayMs: () => 0 }));

import axios from 'axios';
import express from 'express';
import request from 'supertest';
import * as gateway from '../metaToolkitGateway';
import type { MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { executeMetaToolkitCall } from '../metaToolkitManifest';
import { agentModeService } from '../../services/agentModeService';
import router from '../../routes/metaToolkit';
import { withMetaToolkitBackoff } from '../../utils/metaToolkitBackoff';
import { runZomaAdsReport } from '../zomaAdsReport';

const ACCOUNTS = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management'] } }];
const app = express().use(express.json()).use('/api/meta-toolkit', router);
const realCall = gateway.handleMetaToolkitCall;
const recordFailure = jest.fn();
const recordUsage = jest.fn();
const reportBillableCall = jest.fn();
const realAdapter = axios.defaults.adapter;

const sleep = jest.fn();

type Answer = { status: number; body: unknown; usage?: number };
/** Meta's answers in order; the last one repeats. */
let answers: Answer[] = [];
let sent: { method: string; path: string; body?: any }[] = [];
const usageHeader = (pct?: number): Record<string, string> =>
  pct === undefined ? {} : { 'x-business-use-case-usage': JSON.stringify({ '123': [{ call_count: pct, total_cputime: 1, total_time: 1, estimated_time_to_regain_access: 7 }] }) };
const next = (method: string, url: string, body?: any) => {
  sent.push({ method: method.toUpperCase(), path: new URL(url).pathname.replace(/^\/v[\d.]+/, ''), body: typeof body === 'string' ? JSON.parse(body) : body });
  return answers[Math.min(sent.length, answers.length) - 1];
};

beforeEach(() => {
  jest.clearAllMocks();
  sent = [];
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(global, 'fetch').mockImplementation(async (url: any) => { const a = next('GET', String(url)); return new Response(JSON.stringify(a.body), { status: a.status, headers: usageHeader(a.usage) }); });
  axios.defaults.adapter = async (config: any) => {
    const a = next(config.method, config.url, config.data);
    const response = { status: a.status, data: a.body, headers: usageHeader(a.usage), config, statusText: '' } as any;
    if (a.status >= 400) throw Object.assign(new Error(`Request failed with status code ${a.status}`), { config, response, isAxiosError: true });
    return response;
  };
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue(ACCOUNTS), execute: executeMetaToolkitCall,
    recordUsage: recordUsage.mockResolvedValue(true), recordFailure: recordFailure.mockResolvedValue(true), reportBillableCall,
    metaCatalogsEnabledFor: async () => true, unavailableToolMessage: () => null, now: () => Date.now(), sleep: sleep.mockResolvedValue(undefined),
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  jest.spyOn(gateway, 'handleMetaToolkitCall').mockImplementation((req) => realCall(req, deps));
  jest.spyOn(agentModeService as any, 'getMetaCredentials').mockResolvedValue({ accountId: '123', accessToken: 'secret-token' });
});
afterEach(() => { axios.defaults.adapter = realAdapter; jest.restoreAllMocks(); });

const LIMITS: [number, number][] = [[400, 17], [429, 4]];
const limit = (status: number, code: number): Answer => ({ status, body: { error: { code, message: 'User request limit reached' } } });
const RETRY_LATER = 'Meta rate limited this call. Estimated time to regain access: 1 minute(s). Retry later.';
const row = { campaign_id: '9', campaign_name: 'Spring', spend: '12.50', impressions: '100', clicks: '5' };
const call = async (tool: string, args: Record<string, unknown>) => {
  const res = await request(app).post(`/api/meta-toolkit/tools/${tool}/call`).set('Authorization', 'Bearer aw_k').send({ args });
  await new Promise((resolve) => setImmediate(resolve));
  return JSON.stringify(res.body);
};
const expectLimited = (answer: string, status: number) => {
  expect(answer).toContain(RETRY_LATER);
  expect(answer).not.toContain('write');
  expect(recordFailure.mock.calls.map(([r]) => [r.errorCode, r.httpStatus])).toEqual([['rate_limit', status]]);
  expect(recordUsage).not.toHaveBeenCalled();
  expect(reportBillableCall).not.toHaveBeenCalled();
};

describe('zoma_ads_report', () => {
  it.each(LIMITS)('tries once more after HTTP %i code %i, then says when to retry', async (status, code) => {
    answers = [limit(status, code)];
    expectLimited(await call('zoma_ads_report', {}), status);
    expect(sent).toHaveLength(2);
    expect(sleep.mock.calls).toEqual([[20_000]]); // leaves 10 seconds for a client that gives up at 30
  });

  it('returns the report when the second try works', async () => {
    answers = [limit(400, 17), { status: 200, body: { data: [row] } }];
    expect(await call('zoma_ads_report', {})).toContain('Spring');
    expect(recordFailure).not.toHaveBeenCalled();
    expect(recordUsage).toHaveBeenCalledTimes(1);
  });

  it('keeps a good report that comes with usage at 95%', async () => {
    answers = [{ status: 200, body: { data: [row] }, usage: 95 }];
    expect(await call('zoma_ads_report', {})).toContain('Spring');
    expect(sent).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('keeps the reconnect answer of an expired login that comes with usage at 95%', async () => {
    answers = [{ status: 400, body: { error: { code: 190, message: 'expired' } }, usage: 95 }];
    expect(await call('zoma_ads_report', {})).toContain('Reconnect Meta');
    // One try of the report, then the question whether the login is gone (ENG-3623).
    expect(sent.map((r) => r.path)).toEqual(['/act_123/insights', '/me']);
  });

  it('gives the second try a deadline of its own', async () => {
    answers = [limit(400, 17), { status: 200, body: { data: [row] } }];
    await call('zoma_ads_report', {});
    const signals = (global.fetch as jest.Mock).mock.calls.map(([, init]) => init?.signal);
    expect(signals).toEqual([expect.any(AbortSignal), expect.any(AbortSignal)]);
    expect(signals[0]).not.toBe(signals[1]);
  });

  it('outside a tool call a rate limit is one request and the error text of before', async () => {
    answers = [limit(400, 17)];
    await expect(runZomaAdsReport(ACCOUNTS[0] as any, '123', {})).rejects.toThrow('Meta did not return the report (User request limit reached, code 17). Nothing was changed.');
    expect(sent).toHaveLength(1);
  });
});

describe('call_meta_ads_insights_api', () => {
  const args = { object_type: 'account', date_preset: 'last_7d', fields: ['spend'] };
  const started: Answer = { status: 200, body: { report_run_id: '77' } };

  it.each(LIMITS)('limited at the start with HTTP %i code %i: one more try, no mention of a write', async (status, code) => {
    answers = [limit(status, code)];
    expectLimited(await call('call_meta_ads_insights_api', args), status);
    expect(sent.map((s) => `${s.method} ${s.path}`)).toEqual(['POST /act_123/insights', 'POST /act_123/insights']);
    expect(sent[1].body).toEqual(sent[0].body);
  });

  it('limited at the status check after the start: no mention of a write', async () => {
    answers = [started, limit(400, 17)];
    expectLimited(await call('call_meta_ads_insights_api', args), 400);
    expect(sent.map((s) => s.method)).toEqual(['POST', 'GET', 'GET']);
  });

  it('starts an accepted report once when it comes with usage at 95%', async () => {
    answers = [{ ...started, usage: 95 }, { status: 200, body: { async_status: 'Job Completed' } }, { status: 200, body: { data: [row] } }];
    expect(await call('call_meta_ads_insights_api', args)).toContain('12.50');
    expect(sent.filter((s) => s.method === 'POST')).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('keeps the reason for a refused start that is not a rate limit, with usage at 95%', async () => {
    answers = [{ status: 400, body: { error: { code: 100, message: 'Bad field' } }, usage: 95 }];
    expect(await call('call_meta_ads_insights_api', args)).toContain('Bad field');
    expect(sent).toHaveLength(1);
  });

  it('returns the rows when the second start works', async () => {
    answers = [limit(400, 17), started, { status: 200, body: { async_status: 'Job Completed' } }, { status: 200, body: { data: [row] } }];
    expect(await call('call_meta_ads_insights_api', args)).toContain('12.50');
    expect(recordFailure).not.toHaveBeenCalled();
    expect(recordUsage).toHaveBeenCalledTimes(1);
  });
});

describe('a real change', () => {
  const graph = 'https://graph.facebook.com/v25.0';
  it.each([
    ['POST', `${graph}/act_123/campaigns`],
    ['POST', `${graph}/9`],
    ['DELETE', `${graph}/9`],
    ['DELETE', `${graph}/9/insights`],
  ])('%s %s that is limited says nothing was changed and is not sent again', async (method, url) => {
    answers = [limit(400, 17)];
    // `false`: the answer must not depend on the gateway knowing the tool as a write.
    const answer: any = await withMetaToolkitBackoff(false, sleep, async () => (await axios.request({ method, url, data: {} })).data);
    expect(answer).toMatchObject({ retryable: true, message: expect.stringContaining('nothing was changed') });
    expect(sent).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});
