/**
 * ENG-3449: a change the platform accepted is never "nothing was changed" when the step after it hits a rate limit.
 * Real route, gateway, handlers and Google Ads service; only HTTP answers, logins and stores are fake.
 */
process.env.ZOMA_GOOGLE_ENABLED = 'true';
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn(), updateAccountConfig: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));
jest.mock('../zomaOnboarding', () => ({ ...jest.requireActual('../zomaOnboarding'), assertZomaWriteReady: jest.fn().mockResolvedValue(undefined) }));

jest.mock('../../utils/secretsManager', () => ({ ...jest.requireActual('../../utils/secretsManager'), getGoogleAdsCredentials: jest.fn().mockResolvedValue({ developerToken: 'd', clientId: 'c', clientSecret: 's' }) }));

import axios from 'axios';
import express from 'express';
import request from 'supertest';
import router from '../../routes/metaToolkit';
import { agentModeService } from '../../services/agentModeService';
import { getAccountsByUserIdIncludingOrgShared } from '../../services/connectedAccountsDb';
import { googleAdsService } from '../../services/googleAdsService';
import * as gateway from '../metaToolkitGateway';
import { executeMetaToolkitCall } from '../metaToolkitManifest';
import type { MetaToolkitGatewayDeps } from '../metaToolkitGateway';

const ACCOUNTS = [
  { platform: 'google_ads', account_id: '1234567890', userId: 'u1', config: { customer_id: '1234567890', access_token: 'a', refresh_token: 'r', currency: 'USD' } },
  { platform: 'meta', account_id: '123', userId: 'u1', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management'] } },
];
const BUDGET = 'customers/1234567890/campaignBudgets/55';
const app = express().use(express.json()).use('/t', router);
const realCall = gateway.handleMetaToolkitCall;
const realAdapter = axios.defaults.adapter;
const recordWrite = jest.fn();
const recordFailure = jest.fn();
const executeCreative = jest.fn();
type Answer = { status: number; data: unknown };
let answer: (url: string, method: string) => Answer;
let sent: string[] = [];

const googleLimit: Answer = { status: 429, data: { error: { code: 429, message: 'Resource has been exhausted', details: [{ errors: [{ message: 'Too many requests. Retry in 30 seconds.', errorCode: { quotaError: 'RESOURCE_EXHAUSTED' } }] }] } } };
const budgetRow: Answer = { status: 200, data: { results: [{ campaignBudget: { resourceName: BUDGET, id: '55', name: 'Daily', amountMicros: '10000000', explicitlyShared: false, referenceCount: '1', status: 'ENABLED' } }] } };

beforeEach(() => {
  jest.clearAllMocks();
  sent = [];
  for (const level of ['log', 'info', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  axios.defaults.adapter = async (config: any) => {
    sent.push(`${String(config.method).toUpperCase()} ${config.url}`);
    // Like real Meta: a request with validate_only is checked and changes nothing (ENG-3961).
    const check = `${JSON.stringify(config.data)}${JSON.stringify(config.params)}`.includes('validate_only');
    const a = check ? { status: 200, data: { success: true } } : answer(String(config.url), String(config.method).toUpperCase());
    const response = { ...a, headers: {}, config, statusText: '' } as any;
    if (a.status >= 400) throw Object.assign(new Error(`Request failed with status code ${a.status}`), { config, response, isAxiosError: true });
    return response;
  };
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), validateOAuthToken: jest.fn(), listAccounts: jest.fn().mockResolvedValue(ACCOUNTS), execute: executeMetaToolkitCall, executeCreative,
    recordUsage: jest.fn().mockResolvedValue(true), recordFailure: recordFailure.mockResolvedValue(true), recordRefusal: jest.fn().mockResolvedValue(true), recordWrite: recordWrite.mockResolvedValue(true),
    reportBillableCall: jest.fn(), now: () => Date.now(), sleep: async () => undefined, rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  (getAccountsByUserIdIncludingOrgShared as jest.Mock).mockResolvedValue(ACCOUNTS);
  jest.spyOn(gateway, 'handleMetaToolkitCall').mockImplementation((req) => realCall(req, deps));
  jest.spyOn(googleAdsService, 'getAccountCredentials').mockResolvedValue({ accessToken: 'a', loginCustomerId: '1' } as any);
  jest.spyOn(agentModeService as any, 'getMetaCredentials').mockResolvedValue({ accountId: '123', accessToken: 'secret-token' });
});
afterEach(() => { axios.defaults.adapter = realAdapter; jest.restoreAllMocks(); });

const call = async (tool: string, args: Record<string, unknown>) => {
  const res = await request(app).post(`/t/tools/${tool}/call`).set('Authorization', 'Bearer aw_k').send({ args });
  await new Promise((resolve) => setImmediate(resolve));
  return res;
};
const update = { customer_id: '1234567890', entity_type: 'BUDGET', action: 'UPDATE', budget_resource_name: BUDGET, amount: 20 };
const mutated = () => sent.some((s) => s.includes(':mutate'));

describe('a Google budget change', () => {
  const previewed = async () => {
    answer = () => budgetRow;
    const { body } = await call('google_ads_write', update);
    expect(body.result?.preview_token).toEqual(expect.any(String));
    return { ...update, confirm: true, preview_token: body.result.preview_token };
  };

  it('that Google accepted is UNCONFIRMED and recorded when reading it back is rate limited', async () => {
    const confirm = await previewed();
    answer = (url) => (url.includes(':mutate') ? { status: 200, data: { results: [{ resourceName: BUDGET }] } } : mutated() ? googleLimit : budgetRow);
    const { body } = await call('google_ads_write', confirm);
    expect(mutated()).toBe(true);
    expect(body.result).toMatchObject({ success: false, verification: 'UNCONFIRMED', message: expect.stringContaining('Google Ads accepted the UPDATE BUDGET') });
    expect(JSON.stringify(body)).not.toMatch(/retryable|nothing was changed/);
    expect(body.next_step).toContain('Re-read the object');
    expect(recordWrite).toHaveBeenCalledWith(expect.objectContaining({ verification: 'UNCONFIRMED' }));
    // ENG-3760: the same confirm again gets this answer; nothing is sent or recorded a second time.
    const changes = () => sent.filter((s) => s.includes(':mutate')).length;
    const again = await call('google_ads_write', confirm);
    expect(again.body.result).toMatchObject({ verification: 'UNCONFIRMED', replayed: true });
    expect(JSON.stringify(again.body)).not.toContain('retryable');
    expect(changes()).toBe(1);
    expect(recordWrite).toHaveBeenCalledTimes(1);
  });

  it('that Google refused for its limit is retryable, with the wait', async () => {
    const confirm = await previewed();
    answer = (url) => (url.includes(':mutate') ? googleLimit : budgetRow);
    const { body } = await call('google_ads_write', confirm);
    expect(body.result).toMatchObject({ success: false, status: 'FAILED', retryable: true, retry_after_seconds: 30 });
    expect(recordWrite).not.toHaveBeenCalled();
  });

  it('whose first read is rate limited is a retryable refusal, not an outage of Meta', async () => {
    answer = () => googleLimit;
    const { body, status } = await call('google_ads_write', update);
    expect(status).toBe(400);
    expect(body).toMatchObject({ retryable: true, retry_after_seconds: 30, error: expect.stringContaining('Google Ads is limiting requests') });
    expect(JSON.stringify(body)).not.toContain('Meta');
    expect(mutated()).toBe(false);
    expect(recordFailure).toHaveBeenCalledTimes(1);
  });
});

describe('a Meta change that is answered with the rate limit', () => {
  const graph = 'https://graph.facebook.com/v25.0/act_123';
  const creative = { entity_type: 'AD_CREATIVE', action: 'CREATE', params: { name: 'Spring' } };
  const limited: Answer = { status: 400, data: { error: { code: 17, message: 'User request limit reached' } } };
  const run = async (steps: Array<[string, string]>) => {
    answer = (url) => (url.endsWith('/adimages') ? { status: 200, data: { images: {} } } : limited);
    executeCreative.mockImplementation(async () => {
      for (const [method, path] of steps) await axios.request({ method, url: `${graph}/${path}`, data: {} }).catch(() => undefined);
      return { success: false, status: 'FAILED', message: 'User request limit reached', errorCode: 'rate_limit', code: 400 };
    });
    return (await call('meta_ads_write', creative)).body;
  };

  it('may have been made, so the next step is to look before a new preview', async () => {
    const body = await run([['POST', 'adcreatives']]);
    expect(body.result).toMatchObject({ success: false, rate_limited: true, retry_after_seconds: 60, message: expect.stringContaining('may have executed') });
    expect(JSON.stringify(body)).not.toMatch(/retryable|nothing was changed/);
    expect(body.next_step).toContain('to see whether the change was made');
  });

  it('is not retryable when an image was uploaded before it', async () => {
    const body = await run([['POST', 'adimages'], ['POST', 'adcreatives']]);
    expect(body.result).toMatchObject({ success: false, status: 'FAILED' });
    expect(JSON.stringify(body)).not.toMatch(/retryable|nothing was changed/);
  });

  it('is retryable when only a read before it was limited', async () => {
    const body = await run([['GET', 'campaigns']]);
    expect(body.result).toMatchObject({ rate_limited: true, retryable: true });
    expect(body.next_step).toContain('nothing was changed');
  });
});

/** Opslane's case on 8a42ad958: Meta makes the campaign, then answers with the limit. Real campaign handler. */
describe('a Meta campaign that Meta creates and then answers with the rate limit', () => {
  const create = { account_id: '123', entity_type: 'CAMPAIGN', action: 'CREATE', params: { name: 'Spring', objective: 'OUTCOME_TRAFFIC', special_ad_categories: ['NONE'] } };
  const realFetch = global.fetch;
  let campaigns: Array<Record<string, unknown>> = [];
  let limitAfterCreate = true;
  const meta = (url: string, method: string): Answer => {
    const path = new URL(url).pathname;
    if (method === 'POST' && /\/act_123\/campaigns$/.test(path)) {
      campaigns.push({ id: `90${campaigns.length + 1}`, name: 'Spring', status: 'PAUSED', effective_status: 'PAUSED', objective: 'OUTCOME_TRAFFIC' });
      return limitAfterCreate ? { status: 400, data: { error: { code: 17, message: 'User request limit reached' } } } : { status: 200, data: { id: campaigns[campaigns.length - 1].id } };
    }
    if (/\/campaigns$/.test(path)) return { status: 200, data: { data: campaigns } };
    const one = campaigns.find((c) => path.endsWith(`/${c.id}`));
    return { status: 200, data: one ?? { id: 'act_123', currency: 'USD', account_status: 1, name: 'Test' } };
  };
  beforeEach(() => {
    campaigns = [];
    limitAfterCreate = true;
    answer = meta;
    global.fetch = (async (url: any, init?: any) => {
      const method = String(init?.method ?? 'GET').toUpperCase();
      sent.push(`${method} ${url}`);
      const a = meta(String(url), method);
      return new Response(JSON.stringify(a.data), { status: a.status });
    }) as typeof fetch;
  });
  afterEach(() => { global.fetch = realFetch; });

  it('is never called safe to retry, and the answer says to look first', async () => {
    const preview = await call('meta_ads_write', create);
    expect(preview.body.result?.preview_token).toEqual(expect.any(String));
    expect(campaigns).toHaveLength(0);
    const { body } = await call('meta_ads_write', { ...create, confirm: true, preview_token: preview.body.result.preview_token });
    expect(campaigns).toHaveLength(1);
    expect(body.result).toMatchObject({ success: false, rate_limited: true, message: expect.stringContaining('may have executed') });
    expect(JSON.stringify(body)).not.toMatch(/retryable|nothing was changed/);
    expect(body.next_step).toContain('to see whether the change was made');
    // The same confirm again sends nothing, so it can't make a second campaign.
    await call('meta_ads_write', { ...create, confirm: true, preview_token: preview.body.result.preview_token });
    expect(campaigns).toHaveLength(1);
  });
});
