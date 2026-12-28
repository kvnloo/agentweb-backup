/**
 * ENG-3693: a report that fails without an HTTP error from Meta leaves one failed-call row that says why, and the answer to the
 * caller doesn't change. Real route, gateway, registry and handlers; Meta's answers, the logins and the stores are fake.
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
import { callMetaAdsInsightsApiWrapper } from '../../emma/impl/adsApis';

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
/** The report waits 2 to 10 seconds before each status check; these tests don't. */
const withoutWaits = () => {
  const real = global.setTimeout;
  jest.spyOn(global, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...rest: any[]) => real(fn, [2000, 3000, 5000, 10000].includes(ms ?? 0) ? 0 : ms, ...rest)) as any);
};
const accepted = { status: 200, body: { report_run_id: '9' } };
const jobStatus = (async_status: string) => ({ status: 200, body: { async_status } });

const REFUSED: [string, Record<string, unknown>, string][] = [
  ['fields that are not a list', { fields: { spend: true } }, 'fields array is required'],
  ['no known field', { fields: ['spendd'] }, 'Invalid insights fields requested: spendd'],
  ['an unknown breakdown', { breakdowns: ['planet'] }, 'Invalid breakdowns requested: planet'],
  ['an unknown action breakdown', { action_breakdowns: ['planet'] }, 'Invalid action_breakdowns requested: planet'],
  ['an unknown date preset', { date_preset: 'last_9d' }, 'Invalid date_preset'],
  ['two date ranges', { time_range: { since: '2026-12-01', until: '2026-12-02' } }, 'Provide either date_preset or time_range, not both.'],
  ['dates in the wrong order', { date_preset: undefined, time_range: { since: '2026-12-02', until: '2026-12-01' } }, 'must be on or before'],
  ['a filter without a value', { filtering: [{ field: 'spend', operator: 'GREATER_THAN' }] }, 'is missing a `value`'],
  ['no object ID', { object_type: 'campaign' }, 'object_id is required for object_type campaign'],
];

it.each(REFUSED)('a report with %s leaves invalid_args and never reaches Meta', async (_why, args, text) => {
  const res = await report(args);
  expect(rows()).toEqual([['invalid_args', undefined]]);
  expect(JSON.stringify(res.body)).toContain(text);
  expect(JSON.stringify(res.body)).not.toMatch(/invalid_args|errorClass/);
  expect(asked).toBe(0);
  expect(recordUsage).not.toHaveBeenCalled();
  expect(reportBillableCall).not.toHaveBeenCalled();
});

it.each([
  ['that Meta fails', [accepted, jobStatus('Job Failed')], 'report_failed', 'Meta Insights Job failed: Job Failed'],
  ['that Meta skips', [accepted, jobStatus('Job Skipped')], 'report_failed', 'Meta Insights Job failed: Job Skipped'],
  ['that never finishes', [accepted, jobStatus('Job Running')], 'timeout', 'Meta Insights Job timed out.'],
  ['that Meta accepts without an ID', [{ status: 200, body: {} }], 'invalid_output', 'Failed to get report_run_id from Meta'],
] as [string, typeof answers, string, string][])('a report %s leaves its own reason', async (_why, given, reason, text) => {
  withoutWaits();
  answers = given;
  const res = await report();
  expect(rows()).toEqual([[reason, undefined]]);
  expect(JSON.stringify(res.body)).toContain(text);
  expect(JSON.stringify(res.body)).not.toMatch(/report_failed|invalid_output|errorClass/);
  expect(recordUsage).not.toHaveBeenCalled();
  expect(reportBillableCall).not.toHaveBeenCalled();
});

const page = (body: unknown) => ({ status: 200, body });
const NEXT = 'https://graph.facebook.com/v25.0/9/insights?after=x';
it.each([
  ['is an HTML page', [page('<html>Bad gateway</html>')]],
  ['is empty', [page('')]],
  ['has no list', [page({})]],
  ['stops being readable on the second page', [page({ data: [{ spend: '5' }], paging: { next: NEXT } }), page('<html>Bad gateway</html>')]],
] as [string, typeof answers][])('a finished report whose result %s is a failure, not a report without delivery', async (_why, pages) => {
  withoutWaits();
  answers = [accepted, jobStatus('Job Completed'), ...pages];
  const res = await report();
  expect(rows()).toEqual([['invalid_output', undefined]]);
  // What the gateway already answers for any other read of Meta that can't be read (ENG-3659).
  expect(res.body.result).toMatchObject({ success: false, error: "Meta's answer could not be read. Try the read again shortly.", errorType: 'transient' });
  expect(recordUsage).not.toHaveBeenCalled();
  expect(reportBillableCall).not.toHaveBeenCalled();
});

const OTHERS: [string, string, Record<string, unknown>][] = [
  ['campaign metrics', 'get_meta_ads_metrics', { campaign_ids: ['5'] }],
  ['a place search', 'meta_ads_read', { action: 'SEARCH', entity_type: 'TARGETING', params: { q: 'a', type: 'adgeolocation' } }],
];
it.each(OTHERS)('%s without a list in the answer is a failure, not zero', async (_name, tool, args) => {
  answers = [page({})];
  const res = await call(tool, args);
  expect(res.body.result).toMatchObject({ success: false, error: "Meta's answer could not be read. Try the read again shortly." });
  expect(rows()).toEqual([['invalid_output', undefined]]);
  expect(recordUsage).not.toHaveBeenCalled();
});
it.each(OTHERS)('%s with an empty list is still an ordinary answer', async (_name, tool, args) => {
  answers = [page({ data: [] })];
  const res = await call(tool, args);
  expect(res.body.result.success).toBe(true);
  expect(recordFailure).not.toHaveBeenCalled();
  expect(recordUsage).toHaveBeenCalledTimes(1);
});

it('a finished report without delivery is still an ordinary answer', async () => {
  withoutWaits();
  answers = [accepted, jobStatus('Job Completed'), page({ data: [] })];
  const res = await report();
  expect(res.body.result).toMatchObject({ success: true, totalRows: 0, data: [] });
  expect(recordFailure).not.toHaveBeenCalled();
  expect(recordUsage).toHaveBeenCalledTimes(1);
});

it('Emma gets the same result as before, without the reason', async () => {
  const result = await callMetaAdsInsightsApiWrapper('u1', { account_id: '123', object_type: 'account', fields: ['spend'], date_preset: 'last_9d' }, { getMetaCredentials: jest.fn() } as any);
  expect(Object.keys(result).sort()).toEqual(['code', 'error', 'success']);
  expect(JSON.parse(JSON.stringify(result))).toEqual({ success: false, error: expect.stringContaining('Invalid date_preset') });
});

it('a failure in our own database blames neither Meta nor the caller', async () => {
  jest.spyOn(agentModeService as any, 'getMetaCredentials').mockRejectedValue(Object.assign(new Error('Too many requests'), { code: 'ThrottlingException', statusCode: 400 }));
  await report();
  expect(rows()).toEqual([[undefined, undefined]]);
});

it('a report that works leaves no failed-call row', async () => {
  withoutWaits();
  answers = [accepted, jobStatus('Job Completed'), { status: 200, body: { data: [{ spend: '5' }] } }];
  const res = await report();
  expect(JSON.stringify(res.body)).toContain('"spend":"5"');
  expect(recordFailure).not.toHaveBeenCalled();
  expect(recordUsage).toHaveBeenCalledTimes(1);
});
