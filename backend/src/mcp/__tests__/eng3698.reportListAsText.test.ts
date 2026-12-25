/**
 * ENG-3698: a Meta report takes fields, breakdowns and action_breakdowns as text too, and never drops one it can't use.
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
// Every call comes from its own address, so the limit per minute doesn't end the file early.
const app = express().set('trust proxy', true).use(express.json()).use('/api/meta-toolkit', router);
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

let calls = 0;
const call = (tool: string, args: Record<string, unknown>) =>
  request(app).post(`/api/meta-toolkit/tools/${tool}/call`).set('X-Forwarded-For', `10.0.0.${++calls}`).set('Authorization', 'Bearer aw_k').send({ args });
const report = (args: Record<string, unknown>) =>
  call('call_meta_ads_insights_api', { object_type: 'account', fields: ['spend'], date_preset: 'last_7d', ...args });

const LISTS: [string, string, string][] = [
  ['fields', 'spend', 'clicks'],
  ['breakdowns', 'age', 'gender'],
  ['action_breakdowns', 'action_type', 'action_device'],
];

describe.each(LISTS)('%s', (name, one, two) => {
  it.each([
    ['one name', one, [one]],
    ['names with commas', `${one}, ${two},`, [one, two]],
    ['a JSON list', JSON.stringify([one, two]), [one, two]],
    // ENG-3705: some clients put the text in a list before they send it.
    ['a list with one text', [`${one}, ${two}`], [one, two]],
    ['a JSON list with one text', JSON.stringify([`${one},${two}`]), [one, two]],
    ['a list with a JSON list', [JSON.stringify([one, two])], [one, two]],
    ['a list with a JSON list of one name', [JSON.stringify([one])], [one]],
    ['a list with a name and a JSON list of one name', [one, JSON.stringify([two])], [one, two]],
  ])('sent as %s asks Meta for the same report as a list', async (_how, text, list) => {
    const asText = await report({ [name]: text });
    const asList = await report({ [name]: list });
    expect(submitted).toHaveLength(2);
    expect(submitted[1][name]).toBe(list.join(','));
    expect(submitted[0]).toEqual(submitted[1]);
    expect(asText.body.result.success).toBe(true);
    expect(asText.body.result.data).toEqual(asList.body.result.data);
    expect(recordFailure).not.toHaveBeenCalled();
  });

  it.each([
    ['text with an unknown name', 'planet', 'planet'],
    ['only a comma', ',', ','],
    ['a broken JSON list', '["age"', '[\\"age\\"'],
    ['a list with only a comma', [','], ','],
    ['a list with a broken JSON list', ['["age"'], '[\\"age\\"'],
    ['a list with a number', [7], '7'],
    ['a list with an empty name', [''], ''],
  ])('sent as %s is refused like a list', async (_how, text, shown) => {
    const res = await report({ [name]: text });
    expect(JSON.stringify(res.body)).toContain(`Invalid ${name === 'fields' ? 'insights fields' : name} requested: ${shown}`);
    expect(submitted).toEqual([]);
    expect(recordUsage).not.toHaveBeenCalled();
    expect(reportBillableCall).not.toHaveBeenCalled();
  });
});

it.each(['breakdowns', 'action_breakdowns'])('%s that is neither a list nor text is refused, not dropped', async (name) => {
  for (const value of [{ 0: 'age' }, 7, true]) {
    const res = await report({ [name]: value });
    expect(res.body.result.success).toBe(false);
    expect(JSON.stringify(res.body)).toContain(`Invalid ${name} requested: `);
  }
  expect(submitted).toEqual([]);
  expect(recordUsage).not.toHaveBeenCalled();
});

it.each(['breakdowns', 'action_breakdowns'])('%s refuses only the unknown name in a list with one text', async (name) => {
  const good = name === 'breakdowns' ? 'age' : 'action_type';
  const res = await report({ [name]: [`${good},planet`] });
  expect(JSON.stringify(res.body)).toContain(`Invalid ${name} requested: planet. Allowed`);
  expect(submitted).toEqual([]);
});

it.each([[undefined], [null], [''], ['[]'], [[]]])('no breakdown (%j) is still a report without one', async (value) => {
  const res = await report({ breakdowns: value, action_breakdowns: value });
  expect(res.body.result.success).toBe(true);
  expect(submitted[0]).not.toHaveProperty('breakdowns');
  expect(submitted[0]).not.toHaveProperty('action_breakdowns');
});

describe("Emma's own argument check, which runs before the handler", () => {
  const check = (args: Record<string, unknown>) => validateAndRepairToolArgs({
    toolName: 'call_meta_ads_insights_api',
    args: { account_id: '123', object_type: 'account', fields: ['spend'], date_preset: 'last_7d', ...args },
    inputSchema: callMetaAdsInsightsApiTool.definition.inputSchema,
  } as any);

  it.each(LISTS)('%s sent as text reaches the handler as a list', (name, one, two) => {
    for (const text of [`${one}, ${two}`, JSON.stringify([one, two])]) {
      const result = check({ [name]: text });
      expect(result.status).toBe('repaired');
      expect((result.args as any)[name]).toEqual([one, two]);
    }
  });

  it('leaves a list alone and still refuses a value that is neither', () => {
    expect(check({ breakdowns: ['age'] })).toMatchObject({ status: 'valid', args: { breakdowns: ['age'] }, repairs: [] });
    expect(check({ breakdowns: { 0: 'age' } }).status).toBe('invalid');
  });

  it('leaves the same argument of another tool alone', () => {
    const schema = { type: 'object', properties: { breakdowns: { type: 'array' } } };
    expect(validateAndRepairToolArgs({ toolName: 'other_tool', args: { breakdowns: 'age,gender' }, inputSchema: schema } as any).status).toBe('invalid');
  });
});
