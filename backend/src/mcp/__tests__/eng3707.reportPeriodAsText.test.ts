/**
 * ENG-3707: a Meta report takes time_range as JSON text too, and never reports on another period when it can't read it.
 * Real route, gateway, registry and handlers; Meta's answers, the logins and the stores are fake.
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
import { validateAndRepairToolArgs } from '../../services/agentToolGatewayService';
import { callMetaAdsInsightsApiTool } from '../../emma/metaTools';
import router from '../../routes/metaToolkit';

const ACCOUNTS = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management'] } }];
const app = express().use(express.json()).use('/api/meta-toolkit', router);
const realCall = gateway.handleMetaToolkitCall;
const recordFailure = jest.fn();
const recordUsage = jest.fn();
const reportBillableCall = jest.fn();
const realAdapter = axios.defaults.adapter;

/** What Zoma asked Meta to report on. */
let submitted: any[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  submitted = [];
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const realTimeout = global.setTimeout;
  // Without the waits between the status checks.
  jest.spyOn(global, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...rest: any[]) => realTimeout(fn, ms && ms >= 2000 && ms <= 10000 ? 0 : ms, ...rest)) as any);
  axios.defaults.adapter = async (config: any) => {
    if (config.method === 'post') submitted.push(JSON.parse(config.data));
    const data = config.method === 'post' ? { report_run_id: '9' }
      : /insights$/.test(config.url) ? { data: [{ spend: '5' }] } : { async_status: 'Job Completed' };
    return { status: 200, data, headers: {}, config, statusText: '' } as any;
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
const report = (args: Record<string, unknown>) =>
  call('call_meta_ads_insights_api', { object_type: 'account', fields: ['spend'], ...args });

const WEEK = { since: '2026-12-01', until: '2026-12-07' };

it.each([
  ['JSON text', JSON.stringify(WEEK)],
  ['JSON text with spaces around it', ` ${JSON.stringify(WEEK, null, 2)}\n`],
])('%s asks Meta for the same report as an object', async (_how, text) => {
  const asText = await report({ time_range: text });
  const asObject = await report({ time_range: WEEK });
  expect(submitted).toHaveLength(2);
  expect(submitted[1].time_range).toEqual(WEEK);
  expect(submitted[0]).toEqual(submitted[1]);
  expect(asText.body.result.success).toBe(true);
  expect(asText.body.result.data).toEqual(asObject.body.result.data);
});

it('JSON text over MCP asks Meta for the same period', async () => {
  const res = await request(app).post('/api/meta-toolkit/mcp').set('X-Forwarded-For', '10.0.1.1').set('Authorization', 'Bearer aw_k').send({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'call_meta_ads_insights_api', arguments: { object_type: 'account', fields: ['spend'], time_range: JSON.stringify(WEEK) } },
  });
  expect(res.body.result.isError).toBe(false);
  expect(submitted.map((s) => s.time_range)).toEqual([WEEK]);
});

it.each([
  ['words', 'last week', 'since must be'],
  ['two dates', '2026-12-01,2026-12-07', 'since must be'],
  ['a broken object', '{"since":"2026-12-01"', 'since must be'],
  ['a JSON null', 'null', 'since must be'],
  ['a JSON list', '["2026-12-01","2026-12-07"]', 'since must be'],
  ['no end date', '{"since":"2026-12-01"}', 'until must be in YYYY-MM-DD format (got \\"undefined\\")'],
  ['a wrong date', '{"since":"1 Dec","until":"2026-12-07"}', 'since must be in YYYY-MM-DD format (got \\"1 Dec\\")'],
  ['the end before the start', '{"since":"2026-12-07","until":"2026-12-01"}', '(2026-12-07) must be on or before'],
])('text with %s is refused and not billed', async (_how, text, said) => {
  const res = await report({ time_range: text });
  expect(JSON.stringify(res.body)).toContain(said);
  expect(submitted).toEqual([]);
  expect(recordUsage).not.toHaveBeenCalled();
  expect(reportBillableCall).not.toHaveBeenCalled();
});

it('JSON text next to a date_preset is refused like an object', async () => {
  const res = await report({ time_range: JSON.stringify(WEEK), date_preset: 'last_7d' });
  expect(JSON.stringify(res.body)).toContain('Provide either date_preset or time_range, not both.');
  expect(submitted).toEqual([]);
});

it.each([[undefined], [null], ['']])('no period (%j) is still a report without one', async (value) => {
  const res = await report({ time_range: value });
  expect(res.body.result.success).toBe(true);
  expect(submitted[0]).not.toHaveProperty('time_range');
});

it("Emma's own argument check, which runs before the handler, reads the text too", () => {
  const result = validateAndRepairToolArgs({
    toolName: 'call_meta_ads_insights_api',
    args: { account_id: '123', object_type: 'account', fields: ['spend'], time_range: JSON.stringify(WEEK) },
    inputSchema: callMetaAdsInsightsApiTool.definition.inputSchema,
  } as any);
  expect(result).toMatchObject({ status: 'repaired', args: { time_range: WEEK } });
});
