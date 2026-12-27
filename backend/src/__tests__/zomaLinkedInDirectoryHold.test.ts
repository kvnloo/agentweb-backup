/**
 * LinkedIn Ads is held back from the app directories still reviewing Zoma (zomaToolDefinitions.ts
 * LINKEDIN_HIDDEN_DIRECTORY_CLIENTS): with ZOMA_LINKEDIN_ADS_ENABLED=true, a client registered from
 * ChatGPT or claude.ai sees exactly the tool list and instructions it saw before LinkedIn, while
 * every other client (here Claude Code, a loopback redirect) gets LinkedIn. Runs through the real
 * MCP endpoint and gateway; only persistence and the OAuth token/client lookups are faked.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'linkedin-directory-hold-secret';
process.env.BACKEND_URL = 'https://api.agentweb.pro';
process.env.ZOMA_LINKEDIN_ADS_ENABLED = 'true';
delete process.env.ZOMA_REQUIRE_PAYMENT_METHOD;
delete process.env.ZOMA_GOOGLE_ENABLED;
delete process.env.ZOMA_X_ADS_ENABLED;

const users = new Map<string, Record<string, any>>();
let accounts: any[] = [];

jest.mock('../utils/secretsManager', () => ({
  getMetaCredentials: jest.fn().mockResolvedValue({ clientId: 'meta-app-id' }),
  getInstagramCredentials: jest.fn(),
}));
jest.mock('../services/db', () => ({
  userDb: {
    getUserById: jest.fn(async (id: string) => users.get(id) ?? null),
    getUserByIdConsistent: jest.fn(async (id: string) => users.get(id) ?? null),
    updateUser: jest.fn(async (id: string, patch: Record<string, unknown>) => { users.set(id, { ...users.get(id), ...patch }); }),
  },
}));
jest.mock('../services/connectedAccountsDb', () => ({
  getAccountsByUserIdIncludingOrgShared: jest.fn(async () => accounts),
  createAccount: jest.fn(),
  updateAccountTokens: jest.fn(),
}));
jest.mock('../services/stripeService', () => ({ stripeService: {} }));
const REDIRECTS: Record<string, string[]> = {
  'chatgpt-client': ['https://chatgpt.com/connector/oauth/AymfhyoHiI15'],
  'claude-ai-client': ['https://claude.ai/api/mcp/auth_callback'],
  'claude-code-client': ['http://localhost:33418/callback'],
};
jest.mock('../mcp/oauth/oauthService', () => ({
  mcpOAuthService: {
    validateAccessToken: jest.fn(async (t: string) => (t.startsWith('oauth-') ? { userId: 'u1', clientId: t.slice('oauth-'.length) } : null)),
    getClient: jest.fn(async (clientId: string) => ({ redirectUris: REDIRECTS[clientId] ?? [] })),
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
jest.mock('../services/linkedInAdsService', () => ({
  listAdAccounts: jest.fn(), listCampaignGroups: jest.fn(), listCampaigns: jest.fn(), listCreatives: jest.fn(),
  listTargetingFacets: jest.fn(), searchTargetingEntities: jest.fn(), getAudienceCount: jest.fn(), getAdAnalytics: jest.fn(),
  resolveTargetingCriteria: jest.fn(),
}));

import express from 'express';
import request from 'supertest';
import metaToolkitRoutes from '../routes/metaToolkit';
import { isCatalogGatedTool } from '../mcp/zomaUnavailableTools';
import * as linkedInAdsService from '../services/linkedInAdsService';

const app = express();
app.use(express.json());
app.use('/api/meta-toolkit', metaToolkitRoutes);

const NOW = Date.now();
const LINKEDIN = /linkedin/i;
const HELD = { ChatGPT: 'Bearer oauth-chatgpt-client', 'claude.ai': 'Bearer oauth-claude-ai-client' };
const CLAUDE_CODE = 'Bearer oauth-claude-code-client';

const metaAccount = {
  platform: 'meta', account_id: 'act_111', account_name: 'Phoenix Shop',
  config: { account_type: 'ad_account', access_token: 'EAAG-secret-token', ad_account_id: '111', currency: 'USD', granted_scopes: ['ads_management'] },
};
const linkedInAccount = {
  platform: 'linkedin_ads', account_id: '5001', account_name: 'Acme',
  config: {
    account_type: 'ad_account', currency: 'USD', status: 'ACTIVE', access_token: 'LI-ACCESS-SECRET', refresh_token: 'LI-REFRESH-SECRET',
    token_expires_at: NOW + 40 * 24 * 3600 * 1000, scopes: ['r_ads', 'r_ads_reporting', 'rw_ads'],
  },
};

let rpcId = 0;
const rpc = (auth: string, method: string, params: Record<string, unknown> = {}) =>
  request(app).post('/api/meta-toolkit/mcp').set('Authorization', auth).send({ jsonrpc: '2.0', id: ++rpcId, method, params });
const toolNames = async (auth: string): Promise<string[]> => (await rpc(auth, 'tools/list').expect(200)).body.result.tools.map((t: any) => t.name);

beforeEach(() => {
  users.clear();
  users.set('u1', { userId: 'u1', email: 'reader@example.com', zomaAdsExperience: 'runs_ads' });
  accounts = [metaAccount, linkedInAccount];
  (global as any).fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: [] }) });
  jest.clearAllMocks();
});

describe('LinkedIn is held back from directories still reviewing Zoma', () => {
  it.each(Object.entries(HELD))('%s: tools/list and initialize are what they were before LinkedIn', async (_name, auth) => {
    const held = await toolNames(auth);
    const open = await toolNames(CLAUDE_CODE);
    expect(open).toEqual(expect.arrayContaining(['linkedin_ads_read', 'linkedin_ads_write']));
    // Product catalogs are held back too: they were added after the submission (zomaMetaCatalogToolsList.test.ts).
    expect(open).toContain('meta_list_catalogs');
    expect(held).toEqual(open.filter((n) => !n.startsWith('linkedin_ads_') && !isCatalogGatedTool(n)));
    expect(JSON.stringify((await rpc(auth, 'tools/list')).body)).not.toMatch(LINKEDIN);

    expect((await rpc(auth, 'initialize').expect(200)).body.result.instructions).not.toMatch(LINKEDIN);
    expect((await rpc(CLAUDE_CODE, 'initialize').expect(200)).body.result.instructions).toMatch(LINKEDIN);
  });

  it.each(Object.entries(HELD))('%s: a LinkedIn call never reaches LinkedIn, and zoma_status does not mention it', async (_name, auth) => {
    const res = await rpc(auth, 'tools/call', { name: 'linkedin_ads_read', arguments: { action: 'LIST_CAMPAIGNS' } });
    expect(JSON.stringify(res.body)).not.toContain('LI-ACCESS-SECRET');
    for (const fn of Object.values(linkedInAdsService).filter((f) => typeof f === 'function')) expect(fn).not.toHaveBeenCalled();

    const status = await rpc(auth, 'tools/call', { name: 'zoma_status', arguments: {} }).expect(200);
    expect(JSON.stringify(status.body.result)).not.toMatch(LINKEDIN);
    const openStatus = await rpc(CLAUDE_CODE, 'tools/call', { name: 'zoma_status', arguments: {} }).expect(200);
    expect(JSON.stringify(openStatus.body.result)).toMatch(LINKEDIN);
  });
});
