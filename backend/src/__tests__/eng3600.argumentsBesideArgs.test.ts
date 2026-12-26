/**
 * ENG-3600: over plain HTTPS, a tool argument sent beside `args` was dropped without a word, so a confirm there
 * returned a new preview each time (Opslane run 3437) and an account_id there read the default account.
 * Real route -> gateway -> write guard; only the logins, the accounts and Meta are faked.
 */
import request from 'supertest';
import express from 'express';

const mockDispatch = jest.fn();

jest.mock('../services/agentApiKeyService', () => ({
  agentApiKeyService: { validateKey: jest.fn().mockResolvedValue({ userId: 'fixture-user', keyId: 'fixture-key' }) },
}));
jest.mock('../mcp/oauth/oauthService', () => ({
  mcpOAuthService: {
    validateAccessToken: jest.fn().mockResolvedValue({ userId: 'fixture-user', clientId: 'dbx-client' }),
    getClient: jest.fn().mockResolvedValue({ clientId: 'dbx-client', redirectUris: ['https://acme.cloud.databricks.com/login/oauth/http.html'] }),
  },
}));
jest.mock('../mcp/zomaApprovalStore', () => ({
  ...jest.requireActual('../mcp/zomaApprovalStore'),
  defaultZomaApprovalStore: () => ({ putPending: async () => false, get: async () => null }),
}));
jest.mock('../services/connectedAccountsDb', () => ({
  getAccountsByUserIdIncludingOrgShared: jest.fn().mockResolvedValue(['111', '222'].map((id) => (
    { platform: 'meta', account_id: id, config: { account_type: 'ad_account', ad_account_id: id, access_token: 'fixture-meta-token', granted_scopes: ['ads_read', 'ads_management'] } }
  ))),
}));
jest.mock('../services/mcpUsageEventsService', () => ({
  recordMcpToolUse: jest.fn().mockResolvedValue(undefined),
  recordMcpToolFailed: jest.fn().mockResolvedValue(undefined),
  recordMcpWriteExecuted: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/agentModeService', () => ({
  agentModeService: { callMetaMarketingApi: jest.fn().mockResolvedValue({ success: true, rows: [] }) },
}));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../mcp/metaToolkitWrites', () => {
  const actual = jest.requireActual('../mcp/metaToolkitWrites');
  const consumedTokens = new Map();
  const deps = {
    assertReady: async () => undefined,
    listAccounts: async () => [{ platform: 'meta', account_id: '111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } }],
    previewMoney: async (_u: string, _a: string, params: unknown) => ({ params, currency: 'USD', confirmation: '' }),
    preview: async (_u: string, entity_type: string, action: string, account_id: string, campaign_id?: string, ad_set_id?: string, ad_id?: string, params?: unknown) => ({
      success: true, awaitingUserConfirmation: true, summary: `${action} ${entity_type}`, metaWriteManifestDigest: 'd',
      metaWriteDispatch: { entity_type, action, account_id, resolvedAccountId: account_id, campaign_id, ad_set_id, ad_id, params },
    }),
    dispatch: mockDispatch,
    readBack: async () => ({ id: '999', status: 'PAUSED', effective_status: 'PAUSED' }),
    assertCreativeOwned: async () => undefined,
    spendCeilingPolicy: () => null,
    secret: () => 'test-secret',
    now: () => Date.now(),
    consumedTokens,
  };
  return { ...actual, executeMetaToolkitWrite: (userId: string, args: unknown) => actual.executeMetaToolkitWrite(userId, args, deps) };
});

import router from '../routes/metaToolkit';
import { agentModeService } from '../services/agentModeService';
import { approvalCode, defaultDatabricksApprovalDeps } from '../mcp/zomaDatabricksApproval';

const app = express();
app.use(express.json());
app.use('/api/meta-toolkit', router);

const call = (tool: string, body: object) =>
  request(app).post(`/api/meta-toolkit/tools/${tool}/call`).set('Authorization', 'Bearer aw_fixture').send(body);
const pause = { entity_type: 'CAMPAIGN', action: 'UPDATE', account_id: '111', campaign_id: '999', params: { status: 'PAUSED' } };
const metaCall = agentModeService.callMetaMarketingApi as jest.Mock;

describe('ENG-3600 arguments beside `args`', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDispatch.mockResolvedValue({ result: { success: true, message: 'updated' }, createdId: '999' });
  });

  it('confirm and preview_token beside args make the previewed change', async () => {
    const preview = await call('meta_ads_write', { args: pause }).expect(200);
    expect(preview.body.result.status).toBe('PREVIEW');
    const res = await call('meta_ads_write', { args: pause, confirm: true, preview_token: preview.body.result.preview_token }).expect(200);
    expect(res.body.result).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(mockDispatch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no token', {}],
    ['a made-up token', { preview_token: 'nope' }],
  ])('confirm beside args with %s changes nothing', async (_name, extra) => {
    const res = await call('meta_ads_write', { args: pause, confirm: true, ...extra }).expect(200);
    expect(res.body.result).toMatchObject({ success: false, status: 'PREVIEW_MISMATCH' });
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it('a token for one change does not confirm another', async () => {
    const preview = await call('meta_ads_write', { args: pause }).expect(200);
    const res = await call('meta_ads_write', { args: { ...pause, campaign_id: '888' }, confirm: true, preview_token: preview.body.result.preview_token }).expect(200);
    expect(res.body.result.status).toBe('PREVIEW_MISMATCH');
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it.each([
    ['beside args', { args: { entity_type: 'CAMPAIGN', action: 'LIST' }, account_id: '222' }],
    ['with no args at all', { entity_type: 'CAMPAIGN', action: 'LIST', account_id: '222' }],
    ['in both places, where args wins', { args: { entity_type: 'CAMPAIGN', action: 'LIST', account_id: '222' }, account_id: '111' }],
  ])('a read uses the account sent %s', async (_name, body) => {
    await call('meta_ads_read', body).expect(200);
    expect(metaCall).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(metaCall.mock.calls[0])).toContain('222');
    expect(JSON.stringify(metaCall.mock.calls[0])).not.toContain('111');
  });

  it('fields the tool does not advertise are still not passed on', async () => {
    await call('meta_ads_read', { args: { entity_type: 'CAMPAIGN', action: 'LIST', account_id: '222' }, toString: 'odd-x', client_id: 'client-x' }).expect(200);
    expect(JSON.stringify(metaCall.mock.calls[0])).not.toMatch(/odd-x|client-x/);
  });

  // ENG-3603: only a Databricks caller is offered approval_code, so the plain tool list does not name it.
  describe('approval_code beside args, from Databricks', () => {
    const raise = { ...pause, params: { daily_budget: 5000 } };
    const databricks = (body: object) =>
      request(app).post('/api/meta-toolkit/tools/meta_ads_write/call').set('Authorization', 'Bearer dbx-token').send(body);
    const preview = async () => {
      const res = await databricks({ args: raise }).expect(200);
      expect(res.body.result).toMatchObject({ status: 'PREVIEW', approval_required: true });
      return res.body.result.preview_token as string;
    };

    it('a valid code sends the change', async () => {
      const token = await preview();
      const code = approvalCode(defaultDatabricksApprovalDeps.secret(), 'fixture-user', token);
      await databricks({ args: raise, confirm: true, preview_token: token, approval_code: code }).expect(200);
      expect(mockDispatch).toHaveBeenCalledTimes(1);
    });

    it.each([['no code', {}], ['a made-up code', { approval_code: 'ZA-0000-0000' }]])('%s changes nothing', async (_name, extra) => {
      const res = await databricks({ args: raise, confirm: true, preview_token: await preview(), ...extra });
      expect(JSON.stringify(res.body)).toContain('approval');
      expect(res.body.result?.success).not.toBe(true);
      expect(mockDispatch).not.toHaveBeenCalled();
    });
  });

  // ENG-3736 (Opslane run 3629): a filter the tool doesn't take was dropped here, so the answer covered the whole account.
  it.each([
    ['with no args at all', { campaign_ids: ['999'] }],
    ['with no args at all, under a name no tool takes', { campain: '999' }],
    ['beside args', { args: { account_id: '222' }, campaign_ids: ['999'] }],
  ])('an argument the tool does not take is refused by name, sent %s', async (_name, body) => {
    const res = await call('meta_learning_phase', body).expect(400);
    expect(res.body.error).toMatch(/^meta_learning_phase does not accept: (campaign_ids|campain)\.$/);
  });

  it.each([
    ['its own fields beside args', { args: {}, client_id: 'client-x', request_id: 'r1', session_id: 's1' }],
    ['the tool name', { name: 'ads_get_user_pages', tool: 'ads_get_user_pages' }],
  ])('a client that adds %s is not refused for them', async (_name, body) => {
    const res = await call('ads_get_user_pages', body);
    expect(JSON.stringify(res.body)).not.toContain('does not accept');
  });
});
