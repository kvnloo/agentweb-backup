/**
 * ENG-3747: when Meta's rate limit stops a call after a change it accepted, the steps that were stopped say so and when to
 * retry. Real route, gateway, registry, handlers and backoff; Meta's answers, the logins and the stores are fake.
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
import { toolkitMetaFetch, withMetaToolkitBackoff } from '../../utils/metaToolkitBackoff';

const ACCOUNTS = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management'] } }];
const app = express().use(express.json()).use('/api/meta-toolkit', router);
const realCall = gateway.handleMetaToolkitCall;
const recordFailure = jest.fn();
const recordUsage = jest.fn();
const reportBillableCall = jest.fn();
const realAdapter = axios.defaults.adapter;

const sleep = jest.fn();

type Answer = { status: number; body: unknown; usage?: number };
/** Meta's answer to the nth request. */
let answer: (n: number, method: string) => Answer;
let sent: { method: string; path: string }[] = [];
const usageHeader = (pct?: number): Record<string, string> =>
  pct === undefined ? {} : { 'x-business-use-case-usage': JSON.stringify({ '123': [{ call_count: pct, total_cputime: 1, total_time: 1, estimated_time_to_regain_access: 7 }] }) };
const next = (method: string, url: string) => {
  sent.push({ method: method.toUpperCase(), path: new URL(url).pathname.replace(/^\/v[\d.]+/, '') });
  return answer(sent.length, method.toUpperCase());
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

const call = async (tool: string, args: Record<string, unknown>) => {
  const res = await request(app).post(`/api/meta-toolkit/tools/${tool}/call`).set('Authorization', 'Bearer aw_k').send({ args });
  await new Promise((resolve) => setImmediate(resolve));
  return res.body;
};
const LIMITED = /^Meta rate limited this call\. Estimated time to regain access: 7 minute\(s\)\. Retry later\./;
const limit = (code = 17): Answer => ({ status: 400, body: { error: { code, message: 'User request limit reached' } }, usage: 95 });
const find = (value: any, key: string): any => {
  if (typeof value === 'string' && value.startsWith('{')) return find(JSON.parse(value), key);
  if (!value || typeof value !== 'object') return undefined;
  if (value[key] !== undefined) return value[key];
  for (const child of Object.values(value)) { const found = find(child, key); if (found !== undefined) return found; }
};
const posts = () => sent.filter((s) => s.method === 'POST').length;
const bulk = (label: string) => ({ entity_type: 'AD_CREATIVE', action: 'BULK_CREATE', params: { items: [1, 2, 3].map((n) => ({ name: `${label} ${n}`, page_id: '1', instagram_user_id: '2', image_hash: 'abc', body: 'b', title: 't', link_url: 'https://example.com' })) } });

const secondPost = (code: number) => (_n: number, method: string): Answer =>
  method === 'POST' && posts() > 1 ? limit(code) : { status: 200, body: { id: '77', account_id: '123', name: 'Spring' } };

it.each([17, 80004])('BULK_CREATE names the limit (code %i) on the item Meta refused and on the one it never got', async (code) => {
  answer = secondPost(code);
  const results = find(await call('meta_ads_write', bulk(`Code ${code}`)), 'results');
  expect(results).toHaveLength(3);
  expect(results[0]).toMatchObject({ creative_id: '77', verification: expect.stringMatching(/CONFIRMED|MISMATCH/) });
  for (const stopped of results.slice(1)) {
    expect(stopped).toMatchObject({ success: false, status: 'FAILED', message: expect.stringMatching(LIMITED) });
    expect(JSON.stringify(stopped)).not.toMatch(/may have|UNCONFIRMED|setting up the request/);
  }
  expect(posts()).toBe(2);
});

it('an audience whose member upload is limited keeps its ID and says why the members are missing', async () => {
  answer = secondPost(17);
  const args = { action: 'CREATE', source: { type: 'customer_list' }, params: { name: 'Buyers', emails: ['a@example.com'] } };
  const token = find(await call('zoma_audiences_write', args), 'preview_token');
  expect(posts()).toBe(0);
  const body = await call('zoma_audiences_write', { ...args, confirm: true, preview_token: token });
  expect(find(body, 'id')).toBe('77');
  expect(find(body, 'message')).toMatch(/Members were NOT added: Meta rate limited this call\. Estimated time to regain access: 7 minute\(s\)/);
  expect(posts()).toBe(2);
});

it('a refusal for another reason keeps its own text', async () => {
  answer = (_n, method) => (method === 'POST' && posts() > 1 ? { status: 400, body: { error: { code: 100, message: 'Bad image' } }, usage: 95 } : { status: 200, body: { id: '77' } });
  const results = find(await call('meta_ads_write', bulk('Other')), 'results');
  expect(results[1].message).toContain('Bad image');
  expect(JSON.stringify(results)).not.toContain('rate limited');
  expect(posts()).toBe(3);
});

it('a later request, by axios or fetch, fails with the same limit and is not sent', async () => {
  const url = 'https://graph.facebook.com/v25.0/9';
  answer = (n) => (n > 1 ? limit(4) : { status: 200, body: { success: true } });
  const errors: any[] = [];
  await withMetaToolkitBackoff(true, sleep, async () => {
    await axios.post(url, {});
    for (const later of [() => axios.post(url, {}), () => axios.get(url), () => toolkitMetaFetch(url)]) await later().catch((error: unknown) => errors.push(error));
  });
  expect(errors).toHaveLength(3);
  for (const error of errors) expect(error).toMatchObject({ message: expect.stringMatching(LIMITED), response: { status: 429, data: { error: { code: 4 } } } });
  expect(sent).toHaveLength(2);
});
