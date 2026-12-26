/**
 * ENG-3225: over a Databricks connection the model offered changes Databricks could not make (Manan's 2026-11-27
 * install test). Databricks stage 2 (parity, 2026-12-21) gives Databricks every change, so a Databricks-origin
 * caller is now told the same as everyone, plus the approval step: a change that can raise spend needs the user's
 * approval at the preview's approval_url, where Approve makes the change itself. Runs through
 * the real MCP endpoint and gateway; only persistence, the OAuth token/client lookups and Graph HTTP are faked.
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
const CHANGE_OFFER = /or a change|ask for a change|are previewed before they run|preview → confirm|pausing or changing ads/;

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

/** The Databricks wording explains the approval step. */
const NAMES_APPROVAL = /approval_url/;
/** Stage-1 wording that must be gone everywhere. */
const STAGE1 = /cannot raise spend|not available from Databricks|Not available from Databricks/;

describe('Databricks stage 2: a Databricks connection is offered every change, with the approval step', () => {
  it('initialize: the connect instructions offer every change and explain the approval step', async () => {
    const dbx = (await rpc(DBX, 'initialize').expect(200)).body.result.instructions;
    expect(dbx).toMatch(/pausing or changing ads, budgets/);
    expect(dbx).toMatch(/preview → confirm/);
    expect(dbx).toMatch(NAMES_APPROVAL);
    expect(dbx).toMatch(/click Approve there, Zoma makes the change itself/);
    expect(dbx).not.toMatch(STAGE1);

    const claude = (await rpc(CLAUDE, 'initialize').expect(200)).body.result.instructions;
    expect(claude).toMatch(/preview → confirm/);
    expect(claude).toMatch(/pausing or changing ads, budgets/);
    expect(claude).not.toMatch(NAMES_APPROVAL);
  });

  it('a successful read ends with the change offer and the approval step there, and the plain change offer elsewhere', async () => {
    const dbx = await rpc(DBX, 'tools/call', { name: 'zoma_ads_report', arguments: {} }).expect(200);
    expect(dbx.body.result.isError).toBe(false);
    const dbxNext = texts(dbx)[1];
    expect(dbxNext).toMatch(/^\nNext step: \S/);
    expect(dbxNext).toMatch(/are previewed before they run/);
    expect(dbxNext).toMatch(NAMES_APPROVAL);

    const claude = await rpc(CLAUDE, 'tools/call', { name: 'zoma_ads_report', arguments: {} }).expect(200);
    expect(texts(claude)[1]).toMatch(/are previewed before they run/);
    expect(texts(claude)[1]).not.toMatch(NAMES_APPROVAL);
  });

  it('the REST call route gives a Databricks caller the same note', async () => {
    const call = (auth: string) =>
      request(app).post('/api/meta-toolkit/tools/zoma_ads_report/call').set('Authorization', auth).send({ args: {} }).expect(200);
    expect((await call(DBX)).body.next_step).toMatch(NAMES_APPROVAL);
    expect((await call(CLAUDE)).body.next_step).not.toMatch(NAMES_APPROVAL);
  });

  it('confirming an activation without an approval code answers with the reason and the approval steps, before any Graph call', async () => {
    const res = await rpc(DBX, 'tools/call', {
      name: 'meta_ads_write',
      arguments: { action: 'UPDATE', entity_type: 'CAMPAIGN', campaign_id: '1', params: { status: 'ACTIVE' }, confirm: true, preview_token: 'v1.1.x' },
    }).expect(200);
    const [body, next] = texts(res);
    expect(body).toContain("needs the user's approval in their browser");
    expect(next).toMatch(/^\nNext step: Call again without confirm to get a fresh preview with an approval_url/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Databricks stage 2: zoma_status for a Databricks connection', () => {
  const status = async (auth: string) => {
    const res = await rpc(auth, 'tools/call', { name: 'zoma_status', arguments: {} }).expect(200);
    expect(res.body.result.isError).toBe(false);
    return JSON.parse(texts(res)[0]);
  };
  afterEach(() => { delete process.env.ZOMA_REQUIRE_PAYMENT_METHOD; });

  it('all set: writes are on, and the summary explains the approval step', async () => {
    const dbx = await status(DBX);
    expect(dbx.databricks).toBe(true);
    expect(dbx.read_only).toBeUndefined();
    expect(dbx.writes_enabled).toBe(true);
    expect(dbx.summary).toContain('From Databricks, Zoma works as it does everywhere');
    expect(dbx.summary).toMatch(NAMES_APPROVAL);
    expect(dbx.summary).not.toMatch(STAGE1);
    expect(dbx.summary).toContain('All set.');

    const claude = await status(CLAUDE);
    expect(claude.databricks).toBeUndefined();
    expect(claude.writes_enabled).toBe(true);
    expect(claude.summary).not.toContain('From Databricks');
  });

  it('billing is the same as everywhere: with a payment method required and none on file, writes wait for it on both', async () => {
    process.env.ZOMA_REQUIRE_PAYMENT_METHOD = 'true';
    const dbx = await status(DBX);
    const claude = await status(CLAUDE);
    expect(dbx.writes_enabled).toBe(false);
    expect(claude.writes_enabled).toBe(false);
    expect(dbx.payment).toEqual(claude.payment);
    expect(dbx.payment.ready).toBe(false);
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

  it.each(reads)('%s: Databricks adds the approval step to the change offer; otherwise unchanged', (tool, result) => {
    const dbx = zomaNextStep(tool, {}, result, { databricks: true });
    expect(dbx).toMatch(/are previewed before they run/);
    expect(dbx).toMatch(NAMES_APPROVAL);
    expect(zomaNextStep(tool, {}, result)).toMatch(/are previewed before they run/);
    expect(zomaNextStep(tool, {}, result)).not.toMatch(NAMES_APPROVAL);
  });
});

describe('zomaErrorNextStep databricks option', () => {
  it('a missing approval gets the approval steps for Databricks; the same text for another caller does not', () => {
    const refusal = "This change needs the user's approval in their browser because it can raise spend, and it has not been approved for this exact call.";
    expect(zomaErrorNextStep(refusal, { databricks: true })).toMatch(/^Call again without confirm to get a fresh preview with an approval_url/);
    expect(zomaErrorNextStep(refusal)).not.toMatch(/approval_url/);
  });

  it('a Meta validation error gets the same step for Databricks as everywhere', () => {
    const message = 'Meta refused the request: (#100) Invalid parameter (code 100, subcode 1487534)';
    expect(zomaErrorNextStep(message, { databricks: true })).toBe(zomaErrorNextStep(message));
    expect(zomaErrorNextStep(message)).toMatch(/preview the corrected call again/);
  });

  it('setup and account-choice steps are the same for Databricks callers', () => {
    for (const message of ['No usable Meta ad account is connected. Connect or reconnect Meta.', 'Multiple Meta ad accounts are connected.']) {
      expect(zomaErrorNextStep(message, { databricks: true })).toBe(zomaErrorNextStep(message));
    }
  });
});
