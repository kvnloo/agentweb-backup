/**
 * ENG-3710: Meta moves a day that doesn't exist (2026-02-30 becomes 2 March) and reports on that period without saying so.
 * A Meta report refuses such a day before it asks Meta. Real route, gateway and handler; Meta, the logins and the stores are fake.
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
const recordUsage = jest.fn();
const reportBillableCall = jest.fn();
const realAdapter = axios.defaults.adapter;

/** The periods Zoma asked Meta to report on. */
let asked: any[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  asked = [];
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const realTimeout = global.setTimeout;
  // Without the waits between the status checks.
  jest.spyOn(global, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...rest: any[]) => realTimeout(fn, ms && ms >= 2000 && ms <= 10000 ? 0 : ms, ...rest)) as any);
  axios.defaults.adapter = async (config: any) => {
    if (config.method === 'post') asked.push(JSON.parse(config.data).time_range);
    const data = config.method === 'post' ? { report_run_id: '9' }
      : /insights$/.test(config.url) ? { data: [{ spend: '5' }] } : { async_status: 'Job Completed' };
    return { status: 200, data, headers: {}, config, statusText: '' } as any;
  };
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue(ACCOUNTS), execute: executeMetaToolkitCall,
    recordUsage: recordUsage.mockResolvedValue(true), recordFailure: jest.fn().mockResolvedValue(true), reportBillableCall,
    metaCatalogsEnabledFor: async () => true, unavailableToolMessage: () => null, now: () => Date.now(), sleep: async () => undefined,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  jest.spyOn(gateway, 'handleMetaToolkitCall').mockImplementation((req) => realCall(req, deps));
  jest.spyOn(agentModeService as any, 'getMetaCredentials').mockResolvedValue({ accountId: '123', accessToken: 'secret-token' });
});
afterEach(() => { axios.defaults.adapter = realAdapter; jest.restoreAllMocks(); });

const report = (time_range: unknown) =>
  request(app).post('/api/meta-toolkit/tools/call_meta_ads_insights_api/call').set('Authorization', 'Bearer aw_k')
    .send({ args: { object_type: 'account', fields: ['spend'], time_range } });

it.each([
  ['an end day that does not exist', { since: '2026-02-01', until: '2026-02-30' }, 'time_range.until must be in YYYY-MM-DD format (got "2026-02-30").'],
  ['a start day that does not exist', { since: '2026-02-30', until: '2026-03-31' }, 'time_range.since must be in YYYY-MM-DD format (got "2026-02-30").'],
  ['29 February in a normal year', { since: '2026-02-01', until: '2026-02-29' }, 'time_range.until must be in YYYY-MM-DD format (got "2026-02-29").'],
  ['a month that does not exist', { since: '2025-01-01', until: '2026-13-45' }, 'time_range.until must be in YYYY-MM-DD format (got "2026-13-45").'],
  ['the same in JSON text', '{"since":"2026-02-01","until":"2026-02-30"}', 'time_range.until must be in YYYY-MM-DD format (got "2026-02-30").'],
  ['a date in a list', { since: ['2026-02-01'], until: '2026-02-28' }, 'time_range.since must be in YYYY-MM-DD format (got "["2026-02-01"]").'],
])('%s is refused, and Meta is not asked', async (_what, period, said) => {
  const res = await report(period);
  expect(JSON.stringify(res.body)).toContain(JSON.stringify(said).slice(1, -1));
  expect(asked).toEqual([]);
  expect(recordUsage).not.toHaveBeenCalled();
  expect(reportBillableCall).not.toHaveBeenCalled();
});

it.each([
  ['a whole month', { since: '2026-02-01', until: '2026-02-28' }],
  ['29 February in a leap year', { since: '2024-02-29', until: '2024-02-29' }],
  ['the last day of the year', { since: '2025-12-31', until: '2026-01-01' }],
])('%s goes to Meta as it is', async (_what, period) => {
  const res = await report(period);
  expect(res.body.result.success).toBe(true);
  expect(asked).toEqual([period]);
});
