/**
 * ENG-3225: Zoma on Databricks is read-only, but its connect instructions and every next step
 * offered "a change", so over a Databricks connection the model offered to activate, re-budget and
 * delete campaigns (Manan's 2026-11-27 install test). A Databricks-origin caller is told about
 * reads only; every other caller keeps the change offer. Runs through the real MCP endpoint and
 * gateway; only persistence, the OAuth token/client lookups and Graph HTTP are faked.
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

describe('ENG-3225 a Databricks connection is never offered a change', () => {
  it('initialize: the connect instructions say read-only and never describe changes', async () => {
    const dbx = (await rpc(DBX, 'initialize').expect(200)).body.result.instructions;
    expect(dbx).toContain('Hey, welcome to Zoma.');
    expect(dbx).toContain('read-only');
    expect(dbx).not.toMatch(CHANGE_OFFER);

    const claude = (await rpc(CLAUDE, 'initialize').expect(200)).body.result.instructions;
    expect(claude).toMatch(/preview → confirm/);
    expect(claude).toMatch(/pausing or changing ads/);
  });

  it('a successful read ends with a read-only next step for Databricks, and the change offer elsewhere', async () => {
    const dbx = await rpc(DBX, 'tools/call', { name: 'zoma_ads_report', arguments: {} }).expect(200);
    expect(dbx.body.result.isError).toBe(false);
    const dbxNext = texts(dbx)[1];
    expect(dbxNext).toMatch(/^Next step: \S/);
    expect(dbxNext).toContain('read-only');
    expect(dbxNext).not.toMatch(CHANGE_OFFER);

    const claude = await rpc(CLAUDE, 'tools/call', { name: 'zoma_ads_report', arguments: {} }).expect(200);
    expect(texts(claude)[1]).toMatch(/ask for a change/);
  });

  it('a write action sent to the read tool is never answered with "preview / confirm"', async () => {
    // The read tool's refusal lists its actions, PREVIEW among them; that must not become a preview-and-confirm step.
    const res = await rpc(DBX, 'tools/call', { name: 'meta_ads_read', arguments: { action: 'UPDATE', entity_type: 'CAMPAIGN', id: '1', params: { status: 'PAUSED' } } }).expect(200);
    const [body, next] = texts(res);
    expect(body).toMatch(/success.*false/);
    expect(next).toBe('Next step: Use a read tool here (e.g. zoma_ads_report), or make this change from Claude, ChatGPT, Codex or Cursor.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the REST call route gives a Databricks caller the read-only next step too', async () => {
    const call = (auth: string) =>
      request(app).post('/api/meta-toolkit/tools/zoma_ads_report/call').set('Authorization', auth).send({ args: {} }).expect(200);
    const dbx = (await call(DBX)).body.next_step;
    expect(dbx).toContain('read-only');
    expect(dbx).not.toMatch(CHANGE_OFFER);
    expect((await call(CLAUDE)).body.next_step).toMatch(/ask for a change/);
  });

  it('a refused write still answers with the read-only reason and a read-only next step', async () => {
    const res = await rpc(DBX, 'tools/call', { name: 'meta_ads_write', arguments: { action: 'UPDATE', entity_type: 'CAMPAIGN' } }).expect(200);
    const [body, next] = texts(res);
    expect(body).toContain('Zoma on Databricks is read-only');
    expect(next).toMatch(/^Next step: Use a read tool here/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('ENG-3225 zoma_status for a Databricks connection', () => {
  const status = async (auth: string) => {
    const res = await rpc(auth, 'tools/call', { name: 'zoma_status', arguments: {} }).expect(200);
    expect(res.body.result.isError).toBe(false);
    return JSON.parse(texts(res)[0]);
  };
  /** Wording that offers or describes making changes in zoma_status. */
  const STATUS_CHANGE = /Creating new ads|before it changes anything|payment method|preview|Going live|trial/i;

  it('all set: writes are reported off and the summary says the connection is read-only', async () => {
    const dbx = await status(DBX);
    expect(dbx.read_only).toBe(true);
    expect(dbx.writes_enabled).toBe(false);
    expect(dbx.google_ads.writes_enabled).toBe(false);
    expect(dbx.summary).toContain('This connection is read-only');
    expect(dbx.summary).toContain('All set.');
    expect(dbx.summary).not.toMatch(STATUS_CHANGE);

    const claude = await status(CLAUDE);
    expect(claude.read_only).toBeUndefined();
    expect(claude.writes_enabled).toBe(true);
    expect(claude.summary).not.toContain('read-only');
  });

  it('a missing Facebook Page is not a step for Databricks (it only blocks creating ads); unchanged for others', async () => {
    accounts = [{ ...metaAccount, config: { ...metaAccount.config, has_meta_pages: false, meta_page_count: 0 } }];
    const dbx = await status(DBX);
    expect(dbx.blocker).toBeNull();
    expect(dbx.next_step).toBeNull();
    expect(dbx.summary).not.toMatch(STATUS_CHANGE);
    expect(dbx.summary).not.toContain('Facebook Page');

    const claude = await status(CLAUDE);
    expect(claude.blocker).not.toBeNull();
    expect(claude.next_step).toContain('Creating new ads is blocked');
  });
});

describe('ENG-3225 zomaNextStep read-only option', () => {
  const reads: Array<[string, unknown]> = [
    ['zoma_ads_report', { rows: [] }],
    ['google_ads_read', { data: [] }],
    ['call_google_ads_reporting_api', { data: [] }],
    ['x_ads_read', { data: [] }],
    ['meta_ads_read', { data: [] }],
    ['linkedin_ads_read', { data: [] }],
  ];

  it.each(reads)('%s: read-only offers questions only; otherwise unchanged', (tool, result) => {
    const readOnly = zomaNextStep(tool, {}, result, { readOnly: true });
    expect(readOnly).toContain('read-only');
    expect(readOnly).not.toMatch(CHANGE_OFFER);
    expect(zomaNextStep(tool, {}, result)).toMatch(/or a change|ask for a change/);
  });
});

describe('ENG-3225 zomaErrorNextStep read-only option', () => {
  const PREVIEW_STEP = /PREVIEW|preview|confirm/;
  it.each([
    ['a write action sent to a read tool', 'meta_ads_read accepts LIST, GET, PREVIEW, SEARCH or GET_MATCH_QUALITY; UPDATE is done with meta_ads_write.'],
    ['a stray preview_token', 'preview_token is not accepted by meta_ads_read.'],
    ['a Meta validation error on a read', 'Meta refused the request: (#100) Invalid parameter (code 100, subcode 1487534)'],
  ])('%s: read-only never says preview or confirm; otherwise unchanged', (_label, message) => {
    expect(zomaErrorNextStep(message, { readOnly: true })).not.toMatch(PREVIEW_STEP);
    expect(zomaErrorNextStep(message)).toMatch(PREVIEW_STEP);
  });

  it('setup and account-choice steps are the same for read-only callers', () => {
    for (const message of ['No usable Meta ad account is connected. Connect or reconnect Meta.', 'Multiple Meta ad accounts are connected.']) {
      expect(zomaErrorNextStep(message, { readOnly: true })).toBe(zomaErrorNextStep(message));
    }
  });
});
