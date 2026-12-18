/**
 * ENG-3225: over a Databricks connection the model offered to activate, re-budget and delete campaigns
 * (Manan's 2026-11-27 install test), which Databricks can never do. Databricks stage 1 (2026-12-16) opened
 * changes that cannot raise spend, so a Databricks-origin caller is now told exactly that: which changes
 * work there and that turning ads on, budget, bid or schedule changes and deletes do not. Every other
 * caller keeps the plain change offer. Runs through the real MCP endpoint and gateway; only persistence,
 * the OAuth token/client lookups and Graph HTTP are faked.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'eng-3225-test-secret';
process.env.BACKEND_URL = 'https://api.agentweb.pro';
delete process.env.ZOMA_REQUIRE_PAYMENT_METHOD;
delete process.env.ZOMA_GOOGLE_ENABLED;

const users = new Map<string, Record<string, any>>();
let accounts: any[] = [];

jest.mock('../utils/secretsManager', () => ({
  getMetaCredentials: jest.fn().mockResolvedValue({ clientId: 'meta-app-id' }),
  getInstagramCredentials: jest.fn(),
}));
jest.mock('../services/db', () => ({
  userDb: {
    getUserById: jest.fn(async (id: string) => users.get(id) ?? null),
    updateUser: jest.fn(async (id: string, patch: Record<string, unknown>) => { users.set(id, { ...users.get(id), ...patch }); }),
  },
}));
jest.mock('../services/connectedAccountsDb', () => ({
  getAccountsByUserIdIncludingOrgShared: jest.fn(async () => accounts),
  createAccount: jest.fn(),
}));
jest.mock('../services/stripeService', () => ({ stripeService: {} }));
// Two OAuth clients: one registered from a Databricks workspace, one from Claude Code.
jest.mock('../mcp/oauth/oauthService', () => ({
  mcpOAuthService: {
    validateAccessToken: jest.fn(async (t: string) =>
      t === 'oauth-dbx' ? { userId: 'u1', clientId: 'dbx-client' } : t === 'oauth-claude' ? { userId: 'u1', clientId: 'claude-client' } : null),
    getClient: jest.fn(async (clientId: string) => ({
      redirectUris: clientId === 'dbx-client'
        ? ['https://dbc-1234.cloud.databricks.com/api/2.0/http/oauth/redirect']
        : ['http://localhost:33418/callback'],
    })),
  },
}));
jest.mock('../services/mcpUsageEventsService', () => ({
  recordMcpToolUse: jest.fn().mockResolvedValue(undefined),
  recordMcpWriteExecuted: jest.fn().mockResolvedValue(undefined),
  recordMcpToolFailed: jest.fn().mockResolvedValue(undefined),
  getMcpUserUsage: jest.fn(),
  EMMA_MCP_LOOP_ID: 'emma-mcp',
  EVT_MCP_WRITE_EXECUTED: 'mcp_write_executed',
}));
jest.mock('../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), noteSignup: jest.fn(), zomaMilestone: jest.fn() }));
jest.mock('../services/journeyTracking', () => ({ aliasJourney: jest.fn(), anonymousSetupId: (id: string) => id, trackJourney: jest.fn() }));

import express from 'express';
import request from 'supertest';
import metaToolkitRoutes from '../routes/metaToolkit';
import { zomaErrorNextStep, zomaNextStep } from '../mcp/zomaNextStep';

const app = express();
app.use(express.json());
app.use('/api/meta-toolkit', metaToolkitRoutes);

const DBX = 'Bearer oauth-dbx';
const CLAUDE = 'Bearer oauth-claude';
/** Anything that offers or describes making a change. */
const CHANGE_OFFER = /or a change|ask for a change|every change is previewed|preview → confirm|pausing or changing ads/;

const metaAccount = {
  platform: 'meta',
  account_id: 'act_111',
  account_name: 'Phoenix Shop',
  config: { account_type: 'ad_account', access_token: 'EAAG-secret-token', ad_account_id: '111', currency: 'USD', granted_scopes: ['ads_management'] },
};

let rpcId = 0;
const rpc = (auth: string, method: string, params: Record<string, unknown> = {}) =>
  request(app).post('/api/meta-toolkit/mcp').set('Authorization', auth).send({ jsonrpc: '2.0', id: ++rpcId, method, params });
const texts = (res: request.Response): string[] => res.body.result.content.map((c: any) => c.text);

const fetchMock = jest.fn();
beforeEach(() => {
  users.clear();
  users.set('u1', { userId: 'u1', email: 'reader@example.com', zomaAdsExperience: 'runs_ads' });
  accounts = [metaAccount];
  fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: [] }) });
  (global as any).fetch = fetchMock;
});

/** Wording that offers spend-raising or destructive changes. */
const SPEND_OFFER = /pausing or changing ads, budgets|every change is previewed before it runs/;
/** The Databricks wording names what it cannot do. */
const NAMES_LIMITS = /[Tt]urning ads on, (changing a )?budget, bid or schedule( changes)?,? and delet/;

describe('Databricks stage 1: a Databricks connection is offered only changes that cannot raise spend', () => {
  it('initialize: the connect instructions name the allowed changes and the ones that are not available', async () => {
    const dbx = (await rpc(DBX, 'initialize').expect(200)).body.result.instructions;
    expect(dbx).toContain('makes changes that cannot raise spend');
    expect(dbx).toMatch(NAMES_LIMITS);
    expect(dbx).toMatch(/preview → confirm/);
    expect(dbx).not.toMatch(SPEND_OFFER);
    expect(dbx).not.toContain('read-only');

    const claude = (await rpc(CLAUDE, 'initialize').expect(200)).body.result.instructions;
    expect(claude).toMatch(/preview → confirm/);
    expect(claude).toMatch(/pausing or changing ads, budgets/);
    expect(claude).not.toMatch(NAMES_LIMITS);
  });

  it('a successful read ends with the Databricks change note there, and the plain change offer elsewhere', async () => {
    const dbx = await rpc(DBX, 'tools/call', { name: 'zoma_ads_report', arguments: {} }).expect(200);
    expect(dbx.body.result.isError).toBe(false);
    const dbxNext = texts(dbx)[1];
    expect(dbxNext).toMatch(/^Next step: \S/);
    expect(dbxNext).toMatch(NAMES_LIMITS);
    expect(dbxNext).not.toMatch(SPEND_OFFER);

    const claude = await rpc(CLAUDE, 'tools/call', { name: 'zoma_ads_report', arguments: {} }).expect(200);
    expect(texts(claude)[1]).toMatch(/every change is previewed/);
  });

  it('the REST call route gives a Databricks caller the same note', async () => {
    const call = (auth: string) =>
      request(app).post('/api/meta-toolkit/tools/zoma_ads_report/call').set('Authorization', auth).send({ args: {} }).expect(200);
    const dbx = (await call(DBX)).body.next_step;
    expect(dbx).toMatch(NAMES_LIMITS);
    expect(dbx).not.toMatch(SPEND_OFFER);
    expect((await call(CLAUDE)).body.next_step).toMatch(/every change is previewed/);
  });

  it('a refused activation answers with the Databricks reason and next step, before any Graph call', async () => {
    const res = await rpc(DBX, 'tools/call', {
      name: 'meta_ads_write', arguments: { action: 'UPDATE', entity_type: 'CAMPAIGN', campaign_id: '1', params: { status: 'ACTIVE' } },
    }).expect(200);
    const [body, next] = texts(res);
    expect(body).toContain('Not available from Databricks yet');
    expect(next).toMatch(/^Next step: Tell the user this change is not available from Databricks yet/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Databricks stage 1: zoma_status for a Databricks connection', () => {
  const status = async (auth: string) => {
    const res = await rpc(auth, 'tools/call', { name: 'zoma_status', arguments: {} }).expect(200);
    expect(res.body.result.isError).toBe(false);
    return JSON.parse(texts(res)[0]);
  };
  afterEach(() => { delete process.env.ZOMA_REQUIRE_PAYMENT_METHOD; });

  it('all set: writes are on, and the summary names what is not available from Databricks', async () => {
    const dbx = await status(DBX);
    expect(dbx.databricks).toBe(true);
    expect(dbx.read_only).toBeUndefined();
    expect(dbx.writes_enabled).toBe(true);
    expect(dbx.summary).toContain('From Databricks, Zoma reads and reports, and makes changes that cannot raise spend');
    expect(dbx.summary).toMatch(NAMES_LIMITS);
    expect(dbx.summary).toContain('All set.');

    const claude = await status(CLAUDE);
    expect(claude.databricks).toBeUndefined();
    expect(claude.writes_enabled).toBe(true);
    expect(claude.summary).not.toContain('From Databricks');
  });

  it('with a payment method required and none on file, Databricks writes stay on and no payment step or plan is shown', async () => {
    // Stage-1 changes never go live, so they are free (zomaBilling.ts gates only going live).
    process.env.ZOMA_REQUIRE_PAYMENT_METHOD = 'true';
    const dbx = await status(DBX);
    expect(dbx.writes_enabled).toBe(true);
    expect(dbx.payment).toEqual({ ready: false, required: false });
    expect(dbx.plan).toBeUndefined();
    expect(dbx.summary).not.toMatch(/payment method|checkout|trial/i);

    const claude = await status(CLAUDE);
    expect(claude.writes_enabled).toBe(false);
  });

  it('a missing Facebook Page is a step for Databricks too, since it can now create ads', async () => {
    accounts = [{ ...metaAccount, config: { ...metaAccount.config, has_meta_pages: false, meta_page_count: 0 } }];
    for (const auth of [DBX, CLAUDE]) {
      const s = await status(auth);
      expect(s.blocker).not.toBeNull();
      expect(s.next_step).toContain('Creating new ads is blocked');
    }
  });
});

describe('zomaNextStep databricks option', () => {
  const reads: Array<[string, unknown]> = [
    ['zoma_ads_report', { rows: [] }],
    ['google_ads_read', { data: [] }],
    ['call_google_ads_reporting_api', { data: [] }],
    ['x_ads_read', { data: [] }],
    ['meta_ads_read', { data: [] }],
    ['linkedin_ads_read', { data: [] }],
  ];

  it.each(reads)('%s: Databricks names the changes it cannot make; otherwise unchanged', (tool, result) => {
    const dbx = zomaNextStep(tool, {}, result, { databricks: true });
    expect(dbx).toMatch(NAMES_LIMITS);
    expect(dbx).not.toMatch(SPEND_OFFER);
    expect(zomaNextStep(tool, {}, result)).toMatch(/every change is previewed/);
  });
});

describe('zomaErrorNextStep databricks option', () => {
  it('the Databricks gate refusal gets the Databricks step; the same text for another caller does not', () => {
    const refusal = 'Not available from Databricks yet: this call could raise spend or delete something.';
    expect(zomaErrorNextStep(refusal, { databricks: true })).toMatch(/^Tell the user this change is not available from Databricks yet/);
    expect(zomaErrorNextStep(refusal)).not.toMatch(/Databricks/);
  });

  it('a Meta validation error tells Databricks to retry the corrected call, a change previewed again first', () => {
    const message = 'Meta refused the request: (#100) Invalid parameter (code 100, subcode 1487534)';
    expect(zomaErrorNextStep(message, { databricks: true })).toMatch(/retry the corrected call \(a change is previewed again first\)/);
    expect(zomaErrorNextStep(message)).toMatch(/preview the corrected call again/);
  });

  it('setup and account-choice steps are the same for Databricks callers', () => {
    for (const message of ['No usable Meta ad account is connected. Connect or reconnect Meta.', 'Multiple Meta ad accounts are connected.']) {
      expect(zomaErrorNextStep(message, { databricks: true })).toBe(zomaErrorNextStep(message));
    }
  });
});
