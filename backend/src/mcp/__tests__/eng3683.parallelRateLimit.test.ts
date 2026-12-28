/**
 * ENG-3683: Meta reads that are rate limited at the same time share one wait and are each tried once more. Real route,
 * gateway, registry, handlers and backoff; Meta's answers, the logins and the stores are fake.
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
import { withMetaToolkitBackoff } from '../../utils/metaToolkitBackoff';
import { fetchWithRetry } from '../../utils/metaApiFetch';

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

const LIMITED: Answer = { status: 400, body: { error: { code: 17, message: 'User request limit reached' } } };
const OK: Answer = { status: 200, body: { data: [] } };
const graph = 'https://graph.facebook.com/v25.0';
const metrics = async () => {
  const res = await request(app).post('/api/meta-toolkit/tools/get_meta_ads_metrics/call').set('Authorization', 'Bearer aw_k').send({ args: { campaign_ids: ['5'] } });
  await new Promise((resolve) => setImmediate(resolve));
  return JSON.stringify(res.body);
};
const reasons = () => recordFailure.mock.calls.map(([r]) => [r.errorCode, r.httpStatus]);

describe('get_meta_ads_metrics', () => {
  it('returns the full result when the limit is gone after the wait', async () => {
    answers = [OK];
    const unlimited = await metrics();
    const requests = sent.length - 1; // the last one asks whether campaign 5 is in the account (ENG-3532)
    expect(requests).toBeGreaterThan(1);
    sent = [];
    recordUsage.mockClear();
    answers = [...Array(requests).fill(LIMITED), OK];
    const strip = (s: string) => s.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '');
    expect(strip(await metrics())).toBe(strip(unlimited));
    expect(sent).toHaveLength(requests * 2 + 1);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(recordFailure).not.toHaveBeenCalled();
    expect(recordUsage).toHaveBeenCalledTimes(1);
  });

  it('says when to retry and records the limit when it is still there, with one more try per read', async () => {
    answers = [OK];
    await metrics();
    const requests = sent.length;
    sent = [];
    jest.clearAllMocks();
    answers = [LIMITED];
    expect(await metrics()).toContain('Meta rate limited this call. Estimated time to regain access: 1 minute(s). Retry later.');
    expect(sent.length).toBeLessThanOrEqual(requests * 2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(reasons()).toEqual([['rate_limit', 400]]);
    expect(recordUsage).not.toHaveBeenCalled();
  });
});

describe('the shared wait', () => {
  const get = (id: string) => axios.get(`${graph}/${id}`).then((r) => r.data);

  it('covers axios and fetch reads together', async () => {
    answers = [LIMITED, LIMITED, OK];
    sleep.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 50))); // both answers arrive during the wait
    const read = async () => Promise.all([get('1'), fetchWithRetry(`${graph}/2`).then((r) => r.json())]);
    expect(await withMetaToolkitBackoff(false, sleep, read)).toEqual([OK.body, OK.body]);
    expect(sent).toHaveLength(4);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it.each([['axios', get], ['fetch', (id: string) => fetchWithRetry(`${graph}/${id}`).then((r) => r.json())]])('holds a new %s read until it is over', async (_label, readNew) => {
    answers = [LIMITED, OK];
    let release: () => void = () => undefined;
    let waits: () => void = () => undefined;
    const waiting = new Promise<void>((resolve) => { waits = resolve; });
    const slowSleep = () => new Promise<void>((resolve) => { release = resolve; waits(); });
    const result = withMetaToolkitBackoff(false, slowSleep, async () => {
      const first = get('1');
      await waiting;
      const second = readNew('2');
      await new Promise((resolve) => setImmediate(resolve));
      expect(sent).toHaveLength(1);
      release();
      return Promise.all([first, second]);
    });
    expect(await result).toEqual([OK.body, OK.body]);
  });

  it('happens once: a read that is limited later is not tried again', async () => {
    answers = [LIMITED, OK, LIMITED];
    const answer: any = await withMetaToolkitBackoff(false, sleep, async () => { await get('1'); return get('2'); });
    expect(answer.rate_limited).toBe(true);
    expect(sent.map((x) => x.path)).toEqual(['/1', '/1', '/2']);
  });

  it('does not send a limited change again', async () => {
    answers = [LIMITED, LIMITED, OK];
    await withMetaToolkitBackoff(false, sleep, async () => Promise.allSettled([get('1'), axios.post(`${graph}/9`, {})]));
    expect(sent.filter((x) => x.method === 'POST')).toHaveLength(1);
  });
});
