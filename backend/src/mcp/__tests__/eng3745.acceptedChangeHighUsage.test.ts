/**
 * ENG-3745: a change that Meta accepted keeps its answer when Meta's usage header is at 90% or more. Real route, gateway,
 * registry, handlers and backoff; Meta's answers, the logins and the stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import axios from 'axios';
import express from 'express';
import request from 'supertest';
import * as gateway from '../metaToolkitGateway';
import * as onboarding from '../zomaOnboarding';
import type { MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { executeMetaToolkitCall } from '../metaToolkitManifest';
import { agentModeService } from '../../services/agentModeService';
import router from '../../routes/metaToolkit';
import { getAccountsByUserIdIncludingOrgShared } from '../../services/connectedAccountsDb';
import { withMetaToolkitBackoff } from '../../utils/metaToolkitBackoff';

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
let sent: { method: string; path: string }[] = [];
const usageHeader = (pct?: number): Record<string, string> =>
  pct === undefined ? {} : { 'x-business-use-case-usage': JSON.stringify({ '123': [{ call_count: pct, total_cputime: 1, total_time: 1, estimated_time_to_regain_access: 7 }] }) };
const next = (method: string, url: string) => {
  sent.push({ method: method.toUpperCase(), path: new URL(url).pathname.replace(/^\/v[\d.]+/, '') });
  return answers[Math.min(sent.length, answers.length) - 1];
};

beforeEach(() => {
  jest.clearAllMocks();
  sent = [];
  for (const level of ['log', 'info', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  jest.spyOn(global, 'fetch').mockImplementation(async (url: any) => { const a = next('GET', String(url)); return new Response(JSON.stringify(a.body), { status: a.status, headers: usageHeader(a.usage) }); });
  axios.defaults.adapter = async (config: any) => {
    const a = next(config.method, config.url);
    const response = { status: a.status, data: a.body, headers: usageHeader(a.usage), config, statusText: '' } as any;
    if (a.status >= 400) throw Object.assign(new Error(`Request failed with status code ${a.status}`), { config, response, isAxiosError: true });
    return response;
  };
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue(ACCOUNTS), execute: executeMetaToolkitCall,
    recordUsage: recordUsage.mockResolvedValue(true), recordFailure: recordFailure.mockResolvedValue(true), recordWrite: jest.fn().mockResolvedValue(true), reportBillableCall,
    metaCatalogsEnabledFor: async () => true, unavailableToolMessage: () => null, now: () => Date.now(), sleep: sleep.mockResolvedValue(undefined),
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  (getAccountsByUserIdIncludingOrgShared as jest.Mock).mockResolvedValue(ACCOUNTS);
  jest.spyOn(onboarding, 'assertZomaWriteReady').mockResolvedValue(undefined);
  jest.spyOn(gateway, 'handleMetaToolkitCall').mockImplementation((req) => realCall(req, deps));
  jest.spyOn(agentModeService as any, 'getMetaCredentials').mockResolvedValue({ accountId: '123', accessToken: 'secret-token' });
});
afterEach(() => { axios.defaults.adapter = realAdapter; jest.restoreAllMocks(); });

const call = async (args: Record<string, unknown>) => {
  const res = await request(app).post('/api/meta-toolkit/tools/meta_ads_write/call').set('Authorization', 'Bearer aw_k').send({ args });
  await new Promise((resolve) => setImmediate(resolve));
  return JSON.stringify(res.body);
};
const creative = { entity_type: 'AD_CREATIVE', action: 'CREATE', params: { name: 'Spring', page_id: '1', instagram_user_id: '2', image_hash: 'abc', body: 'b', title: 't', link_url: 'https://example.com' } };
const graph = 'https://graph.facebook.com/v25.0';
const change = (method = 'POST') => axios.request({ method, url: `${graph}/9`, data: {} }).then((r) => r.data);
const read = () => axios.get(`${graph}/9`).then((r) => r.data);
const refusal = (code: number, status = 400): Answer => ({ status, body: { error: { code, message: 'Refused by Meta' } }, usage: 95 });

describe('a new creative at 95% usage', () => {
  it('returns the ID that Meta gave and reads the creative back', async () => {
    const spec = { page_id: '1', instagram_user_id: '2', link_data: { message: 'b', link: 'https://example.com', name: 't', image_hash: 'abc' } };
    answers = [{ status: 200, body: { id: '77' }, usage: 95 }, { status: 200, body: { id: '77', account_id: '123', name: 'Spring', object_story_spec: spec }, usage: 95 }];
    const answer = await call(creative);
    expect(answer).toContain('"creative_id":"77"');
    expect(answer).toContain('"verification":"CONFIRMED"');
    expect(answer).not.toContain('rate limited');
    expect(sent.filter((s) => s.method === 'POST')).toHaveLength(1);
    expect(sent.some((s) => s.method === 'GET' && s.path === '/77')).toBe(true);
    expect(recordFailure).not.toHaveBeenCalled();
  });

  it('returns the ID as UNCONFIRMED when Meta limits the read after it', async () => {
    answers = [{ status: 200, body: { id: '77' }, usage: 95 }, refusal(17)];
    const answer = await call(creative);
    expect(answer).toContain('"creative_id":"77"');
    expect(answer).toContain('"verification":"UNCONFIRMED"');
    expect(sent.filter((s) => s.method === 'POST')).toHaveLength(1);
  });

  it('says why Meta refused it when that is not the rate limit', async () => {
    answers = [refusal(100)];
    const answer = await call(creative);
    expect(answer).toContain('Refused by Meta');
    expect(answer).not.toContain('rate limited');
    expect(sent.filter((s) => s.method === 'POST')).toHaveLength(1);
  });
});

describe('the backoff around a change', () => {
  // `write` false: the answer must not depend on the gateway knowing the tool as a write.
  it.each([['POST', true], ['POST', false], ['DELETE', true], ['DELETE', false]])('keeps an accepted %s and the read after it (write: %s)', async (method, write) => {
    answers = [{ status: 200, body: { success: true }, usage: 95 }, { status: 200, body: { id: '9' }, usage: 100 }];
    expect(await withMetaToolkitBackoff(write, sleep, async () => [await change(method), await read()])).toEqual([{ success: true }, { id: '9' }]);
    expect(sent).toHaveLength(2);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([[17, 400], [4, 429], [80004, 400]])('says nothing was changed, and sends once, when Meta refuses the only change with code %i (ENG-3449)', async (code, status) => {
    answers = [refusal(code, status)];
    const answer: any = await withMetaToolkitBackoff(true, sleep, () => change());
    expect(answer).toMatchObject({ rate_limited: true, retryable: true, retry_after_seconds: 420, message: expect.stringContaining('nothing was changed') });
    expect(answer.message).not.toContain('may have executed');
    expect(sent).toHaveLength(1);
  });

  it('still warns when the tool gives no answer because the read after an accepted change is limited', async () => {
    answers = [{ status: 200, body: { id: '9' }, usage: 95 }, refusal(17)];
    const answer: any = await withMetaToolkitBackoff(true, sleep, async () => { await change(); return read(); });
    expect(answer.message).toContain('may have executed; verify its state');
    expect(answer.retryable).toBeUndefined();
    expect(sent).toHaveLength(2);
  });

  it('still warns when an earlier change got no clear answer before Meta refuses the next one (ENG-3449)', async () => {
    answers = [{ status: 500, body: {} }, refusal(17)];
    const answer: any = await withMetaToolkitBackoff(true, sleep, async () => { await change().catch(() => undefined); return change(); });
    expect(answer.message).toContain('may have executed; verify its state');
    expect(answer.retryable).toBeUndefined();
    expect(sent).toHaveLength(2);
  });

  it('does not send the change when the read before it comes with high usage', async () => {
    answers = [{ status: 200, body: { id: '9' }, usage: 95 }];
    const answer: any = await withMetaToolkitBackoff(true, sleep, async () => { await read(); return change(); });
    expect(answer.rate_limited).toBe(true);
    expect(answer.message).not.toContain('may have executed');
    expect(sent).toEqual([{ method: 'GET', path: '/9' }]);
  });
});
