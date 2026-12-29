/**
 * Databricks stage 2 (Harsha, 2026-12-16; parity, Manan, 2026-12-21): OAuth clients registered from a Databricks
 * workspace get every Zoma tool, like every other client. Confirming a change that can raise spend also needs the
 * approval code the signed-in user gets from the preview's approval link (zomaDatabricksApproval.ts); without it the
 * confirm is refused before any upstream call or metering. Everyone else is unaffected.
 */
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
const mockGetClient = jest.fn();
jest.mock('../mcp/oauth/oauthService', () => ({
  mcpOAuthService: { validateAccessToken: jest.fn(), getClient: (...a: unknown[]) => mockGetClient(...a) },
}));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn(), recordMcpWriteExecuted: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));

import { authenticateMetaToolkitCaller, handleMetaToolkitCall, MetaToolkitAuthError, MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import { getMetaToolkitManifest, MetaToolkitRefusal } from '../mcp/metaToolkitManifest';
import { getGoogleToolkitManifest } from '../mcp/googleToolkitManifest';
import { getLinkedInAdsToolkitManifest } from '../mcp/linkedInAdsToolkitManifest';
import { annotateToolkitTools, READ_ONLY_TOOLKIT_TOOLS } from '../mcp/toolkitToolAnnotations';
import { databricksToolView, isDatabricksClient, isDatabricksRedirectUri } from '../mcp/zomaDatabricksOrigin';
import {
  approvalCode,
  approvalCodeMatches,
  beginApproval,
  completeApprovalSignIn,
  DATABRICKS_APPROVAL_REQUIRED_MESSAGE,
  decideApproval,
  isConfirmingCall,
  needsDatabricksApproval,
  openApprovalRequest,
  sealApprovalRequest,
  withDatabricksApprovalLink,
  ZOMA_APPROVAL_CLIENT_ID,
  type ApprovalPageDeps,
} from '../mcp/zomaDatabricksApproval';
import { getJwtSecret } from '../config/jwt';
import { ZOMA_UNAVAILABLE_TOOLS } from '../mcp/zomaUnavailableTools';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { zomaMcpInstructions } = require('../routes/metaToolkit');

const DATABRICKS_REDIRECT = 'https://dbc-519ea225-682e.cloud.databricks.com/login/oauth/http.html';
const CLAUDE_REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

const accounts = [
  { platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 'x' } },
];

function makeDeps(redirectUris: (() => Promise<string[] | null>) | string[] | null) {
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }),
    validateOAuthToken: jest.fn().mockResolvedValue({ userId: 'u1', clientId: 'c1' }),
    listAccounts: jest.fn().mockResolvedValue(accounts),
    execute: jest.fn().mockResolvedValue({ rows: [] }),
    recordUsage: jest.fn().mockResolvedValue(undefined),
    recordWrite: jest.fn().mockResolvedValue(undefined),
    now: () => Date.parse('2026-11-12T00:00:00Z'),
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
    executeWrite: jest.fn().mockResolvedValue({ preview: true }),
    executeLifecycle: jest.fn().mockResolvedValue({ ok: true }),
    executeAudience: jest.fn().mockResolvedValue({ ok: true }),
    prepareUpload: jest.fn().mockResolvedValue({ url: 'u' }),
    runZomaTool: jest.fn().mockResolvedValue({ ok: true }),
    getOAuthClientRedirectUris:
      typeof redirectUris === 'function' ? jest.fn(redirectUris) : jest.fn().mockResolvedValue(redirectUris),
    // Nothing kept for the Approve click: these cases cover the approval-code flow (Approve makes the change:
    // eng2747.approveMakesChange.test.ts).
    approvalStore: () => ({ putPending: async () => false, get: async () => null, claim: async () => null, finish: async () => undefined }),
  };
  return { deps: deps as unknown as MetaToolkitGatewayDeps, raw: deps };
}


const OAUTH = 'Bearer oauth_fixture';
const createCampaign = {
  toolName: 'call_meta_marketing_api',
  args: { entity_type: 'CAMPAIGN', action: 'CREATE', account_id: '123', name: 'x' },
};

describe('ENG-2747 Databricks host detection', () => {
  it.each([
    DATABRICKS_REDIRECT,
    'https://adb-1234567890123456.7.azuredatabricks.net/login/oauth/http.html',
    'https://1234567890123456.7.gcp.databricks.com/login/oauth/http.html',
    'https://acme.cloud.databricks.com/some/other/path',
    'https://dbc-1.cloud.databricks.us/login/oauth/http.html',
    'https://adb-1.2.databricks.azure.cn/login/oauth/http.html',
    'https://myapp-123.aws.databricksapps.com/oauth/callback',
    'https://acme.cloud.databricks.com./login/oauth/http.html',
  ])('recognises %s', (uri) => expect(isDatabricksRedirectUri(uri)).toBe(true));

  it.each([
    CLAUDE_REDIRECT,
    'https://databricks.com.evil.example/login/oauth/http.html',
    'https://evildatabricks.com/login/oauth/http.html',
    'http://localhost:3334/callback',
    'not a url',
  ])('does not recognise %s', (uri) => expect(isDatabricksRedirectUri(uri)).toBe(false));

  it('a client is Databricks-origin if any of its redirect URIs is', () => {
    expect(isDatabricksClient([CLAUDE_REDIRECT, DATABRICKS_REDIRECT])).toBe(true);
    expect(isDatabricksClient([CLAUDE_REDIRECT])).toBe(false);
    expect(isDatabricksClient(null)).toBe(false);
  });
});

describe('ENG-2747 gateway enforcement', () => {
  const activate = { action: 'UPDATE', entity_type: 'CAMPAIGN', account_id: '123', campaign_id: '1', params: { status: 'ACTIVE' } };
  const raiseBudget = { action: 'UPDATE', entity_type: 'CAMPAIGN', account_id: '123', campaign_id: '1', params: { daily_budget: 5000 } };
  const token = `v1.${Date.parse('2026-11-12T00:15:00Z')}.mac`;
  const previewResult = { status: 'PREVIEW', preview: 'Turn on campaign "Spring sale"', preview_token: token };

  it('a spend-raising preview from Databricks carries the approval link and the steps', async () => {
    const { deps, raw } = makeDeps([DATABRICKS_REDIRECT]);
    raw.executeWrite.mockResolvedValue(previewResult);
    (deps as any).assertPublishAllowed = jest.fn().mockResolvedValue(undefined);
    const result: any = await handleMetaToolkitCall({ authorization: OAUTH, toolName: 'meta_ads_write', args: activate }, deps);
    expect(result.approval_required).toBe(true);
    expect(result.approval_url).toMatch(/\/api\/zoma\/approve\?d=[\w-]+$/);
    expect(result.next_step).toMatch(/approval_code/);
    // The link carries the server's own preview, encrypted (not readable in the URL).
    expect(result.approval_url).not.toContain('Spring');
    const sealed = new URL(result.approval_url).searchParams.get('d');
    expect(openApprovalRequest(getJwtSecret(), sealed, Date.parse('2026-11-12T00:00:00Z'))).toMatchObject({
      userId: 'u1', previewToken: token, preview: previewResult.preview, toolName: 'meta_ads_write',
    });
  });

  it('refuses a Databricks confirm of a spend-raising change without a valid approval code, before any upstream call or metering', async () => {
    const { deps, raw } = makeDeps([DATABRICKS_REDIRECT]);
    (deps as any).assertPublishAllowed = jest.fn().mockResolvedValue(undefined);
    const cases: Array<[Record<string, unknown>, string | undefined]> = [
      [activate, undefined],
      [raiseBudget, undefined],
      [activate, 'ZA-00000-00000'], // wrong code
      [activate, approvalCode(getJwtSecret(), 'u2', token)], // another user's code
      [activate, approvalCode(getJwtSecret(), 'u1', `${token}x`)], // another preview's code
    ];
    for (const [args, code] of cases) {
      // Databricks replaces the text of any MCP tool error with a generic line, so the refusal comes back as a
      // normal result that carries the reason (still refused, still not executed or metered).
      await expect(
        handleMetaToolkitCall({ authorization: OAUTH, toolName: 'meta_ads_write', args: { ...args, confirm: true, preview_token: token, ...(code ? { approval_code: code } : {}) } }, deps),
      ).resolves.toEqual({ success: false, message: DATABRICKS_APPROVAL_REQUIRED_MESSAGE });
    }
    // A legacy write needs it too (deny-by-default).
    await expect(
      handleMetaToolkitCall({ authorization: OAUTH, toolName: 'call_meta_marketing_api', args: { action: 'UPDATE', confirm: true, preview_token: token } }, deps),
    ).resolves.toEqual({ success: false, message: DATABRICKS_APPROVAL_REQUIRED_MESSAGE });
    expect(raw.executeWrite).not.toHaveBeenCalled();
    expect(raw.listAccounts).not.toHaveBeenCalled();
    expect(raw.recordUsage).not.toHaveBeenCalled();
  });

  it("runs a Databricks confirm that carries the user's approval code, without passing the code on", async () => {
    const { deps, raw } = makeDeps([DATABRICKS_REDIRECT]);
    (deps as any).assertPublishAllowed = jest.fn().mockResolvedValue(undefined);
    const code = approvalCode(getJwtSecret(), 'u1', token);
    // Typed back by a person: lower case and spaces are fine.
    await handleMetaToolkitCall(
      { authorization: OAUTH, toolName: 'meta_ads_write', args: { ...activate, confirm: true, preview_token: token, approval_code: ` ${code.toLowerCase()} ` } },
      deps,
    );
    expect(raw.executeWrite).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(raw.executeWrite.mock.calls[0])).not.toContain('approval_code');
  });

  it('returns a refusal raised after the gate (Meta rejecting a read) to Databricks as a result, and keeps throwing it for everyone else', async () => {
    const { deps, raw } = makeDeps([DATABRICKS_REDIRECT]);
    raw.execute.mockRejectedValueOnce(new MetaToolkitRefusal('Meta rejected this read'));
    await expect(
      handleMetaToolkitCall({ authorization: OAUTH, toolName: 'list_meta_ads_campaigns', args: {} }, deps),
    ).resolves.toEqual({ success: false, message: 'Meta rejected this read' });
    expect(raw.recordUsage).not.toHaveBeenCalled();

    const other = makeDeps([CLAUDE_REDIRECT]);
    other.raw.execute.mockRejectedValueOnce(new MetaToolkitRefusal('Meta rejected this read'));
    await expect(
      handleMetaToolkitCall({ authorization: OAUTH, toolName: 'list_meta_ads_campaigns', args: {} }, other.deps),
    ).rejects.toThrow('Meta rejected this read');
  });

  it('tells a Databricks caller with no usable Meta account why (403), but keeps 429 and plain errors as errors', async () => {
    const noAccount = makeDeps([DATABRICKS_REDIRECT]);
    noAccount.raw.listAccounts.mockResolvedValue([]);
    await expect(
      handleMetaToolkitCall({ authorization: OAUTH, toolName: 'list_meta_ads_campaigns', args: {} }, noAccount.deps),
    ).resolves.toMatchObject({ success: false, message: expect.stringMatching(/No usable .* is connected/) });
    expect(noAccount.raw.execute).not.toHaveBeenCalled();
    expect(noAccount.raw.recordUsage).not.toHaveBeenCalled();

    // Everyone else still gets the thrown 403, and rate limits / unexpected failures stay protocol errors.
    const other = makeDeps([CLAUDE_REDIRECT]);
    other.raw.listAccounts.mockResolvedValue([]);
    await expect(
      handleMetaToolkitCall({ authorization: OAUTH, toolName: 'list_meta_ads_campaigns', args: {} }, other.deps),
    ).rejects.toMatchObject({ status: 403 });

    const limited = makeDeps([DATABRICKS_REDIRECT]);
    limited.raw.execute.mockRejectedValueOnce(new MetaToolkitAuthError('slow down', 429, 5));
    await expect(
      handleMetaToolkitCall({ authorization: OAUTH, toolName: 'list_meta_ads_campaigns', args: {} }, limited.deps),
    ).rejects.toMatchObject({ status: 429 });

    const broken = makeDeps([DATABRICKS_REDIRECT]);
    broken.raw.execute.mockRejectedValueOnce(new Error('boom'));
    await expect(
      handleMetaToolkitCall({ authorization: OAUTH, toolName: 'list_meta_ads_campaigns', args: {} }, broken.deps),
    ).rejects.toThrow('boom');
  });

  it('logs a missing approval with the tool name and action only, never the arguments', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { deps } = makeDeps([DATABRICKS_REDIRECT]);
      await handleMetaToolkitCall(
        { authorization: OAUTH, toolName: 'call_meta_marketing_api', args: { action: 'UPDATE', confirm: true, params: { name: 'secret campaign copy' } } },
        deps,
      );
      expect(warn).toHaveBeenCalledWith('[meta-toolkit] databricks approval missing', { tool: 'call_meta_marketing_api', action: 'UPDATE' });
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret campaign copy');
    } finally {
      warn.mockRestore();
    }
  });

  it('lets a Databricks-origin OAuth client make a change that cannot raise spend (pause, create) with no approval code', async () => {
    const { deps, raw } = makeDeps([DATABRICKS_REDIRECT]);
    raw.executeWrite.mockResolvedValue(previewResult);
    const pause: any = await handleMetaToolkitCall(
      { authorization: OAUTH, toolName: 'meta_ads_write', args: { action: 'UPDATE', entity_type: 'CAMPAIGN', account_id: '123', campaign_id: '1', params: { status: 'PAUSED' }, confirm: true, preview_token: token } },
      deps,
    );
    expect(raw.executeWrite).toHaveBeenCalledTimes(1);
    expect(pause.approval_url).toBeUndefined();
    await handleMetaToolkitCall({ authorization: OAUTH, ...createCampaign }, deps);
    expect(raw.executeWrite).toHaveBeenCalledTimes(2);
  });

  it('leaves every other client unchanged: no approval link and no approval code needed', async () => {
    const { deps, raw } = makeDeps([CLAUDE_REDIRECT]);
    raw.executeWrite.mockResolvedValue(previewResult);
    (deps as any).assertPublishAllowed = jest.fn().mockResolvedValue(undefined);
    const preview: any = await handleMetaToolkitCall({ authorization: OAUTH, toolName: 'meta_ads_write', args: activate }, deps);
    expect(preview.approval_url).toBeUndefined();
    await handleMetaToolkitCall({ authorization: OAUTH, toolName: 'meta_ads_write', args: { ...activate, confirm: true, preview_token: token } }, deps);
    expect(raw.executeWrite).toHaveBeenCalledTimes(2);
  });

  it('lets a Databricks-origin OAuth client read', async () => {
    const { deps, raw } = makeDeps([DATABRICKS_REDIRECT]);
    await handleMetaToolkitCall({ authorization: OAUTH, toolName: 'list_meta_ads_campaigns', args: {} }, deps);
    expect(raw.execute).toHaveBeenCalledTimes(1);
    // Usage analytics tag the call as Databricks traffic.
    expect(raw.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ clientType: 'databricks' }));
  });

  it('does not tag non-Databricks OAuth callers as Databricks in usage', async () => {
    const { deps, raw } = makeDeps([CLAUDE_REDIRECT]);
    await handleMetaToolkitCall({ authorization: OAUTH, toolName: 'list_meta_ads_campaigns', args: {} }, deps);
    expect(raw.recordUsage).toHaveBeenCalledWith(expect.not.objectContaining({ clientType: 'databricks' }));
  });

  it('leaves non-Databricks OAuth clients, aw_ keys and unknown clients able to write', async () => {
    for (const uris of [[CLAUDE_REDIRECT], null]) {
      const { deps, raw } = makeDeps(uris);
      await handleMetaToolkitCall({ authorization: OAUTH, ...createCampaign }, deps);
      expect(raw.executeWrite).toHaveBeenCalledTimes(1);
    }
    const { deps, raw } = makeDeps([DATABRICKS_REDIRECT]);
    await handleMetaToolkitCall({ authorization: 'Bearer aw_fixture', ...createCampaign }, deps);
    expect(raw.executeWrite).toHaveBeenCalledTimes(1);
    expect(raw.getOAuthClientRedirectUris).not.toHaveBeenCalled();
  });

  it('fails closed: a client lookup error refuses the call with a retryable 503, never lets it through', async () => {
    const { deps, raw } = makeDeps(() => Promise.reject(new Error('dynamo down')));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(handleMetaToolkitCall({ authorization: OAUTH, ...createCampaign }, deps)).rejects.toMatchObject({ status: 503 });
    await expect(authenticateMetaToolkitCaller(OAUTH, deps)).rejects.toMatchObject({ status: 503 });
    expect(raw.executeWrite).not.toHaveBeenCalled();
    expect(raw.recordUsage).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('uses the real client record and caches the answer per client', async () => {
    const { deps } = makeDeps(null);
    delete (deps as Partial<MetaToolkitGatewayDeps>).getOAuthClientRedirectUris;
    (deps.validateOAuthToken as jest.Mock).mockResolvedValue({ userId: 'u1', clientId: 'dbx-client' });
    mockGetClient.mockResolvedValue({ clientId: 'dbx-client', redirectUris: [DATABRICKS_REDIRECT] });
    expect((await authenticateMetaToolkitCaller(OAUTH, deps)).databricksOrigin).toBe(true);
    expect((await authenticateMetaToolkitCaller(OAUTH, deps)).databricksOrigin).toBe(true);
    expect(mockGetClient).toHaveBeenCalledTimes(1);

    (deps.validateOAuthToken as jest.Mock).mockResolvedValue({ userId: 'u1', clientId: 'claude-client' });
    mockGetClient.mockResolvedValue({ clientId: 'claude-client', redirectUris: [CLAUDE_REDIRECT] });
    expect((await authenticateMetaToolkitCaller(OAUTH, deps)).databricksOrigin).toBe(false);

    (deps.validateOAuthToken as jest.Mock).mockResolvedValue({ userId: 'u1', clientId: 'zoma-device-setup' });
    mockGetClient.mockResolvedValue(null);
    expect((await authenticateMetaToolkitCaller(OAUTH, deps)).databricksOrigin).toBe(false);
  });
});

describe('ENG-2747 Databricks tools/list view', () => {
  const all = annotateToolkitTools([...getMetaToolkitManifest(), ...getGoogleToolkitManifest(), ...getLinkedInAdsToolkitManifest(true)]);
  const view = databricksToolView(all);

  it('lists the same tools as every client (parity), including deletes, catalogs and the legacy tool', () => {
    const names = view.map((t) => t.name);
    expect(names).toEqual(all.map((t) => t.name));
    for (const listed of ['meta_ads_write', 'google_ads_write', 'linkedin_ads_write', 'meta_ads_delete', 'google_ads_remove', 'list_meta_ads_campaigns']) {
      expect(names).toContain(listed);
    }
  });

  it('adds approval_code to every tool that confirms changes, and to no other tool', () => {
    for (const t of view as any[]) {
      const props = t.inputSchema?.properties ?? {};
      expect('approval_code' in props).toBe('confirm' in props);
    }
    expect((view as any[]).some((t) => 'approval_code' in (t.inputSchema?.properties ?? {}))).toBe(true);
    // The other clients' schemas are untouched.
    expect((all as any[]).some((t) => 'approval_code' in (t.inputSchema?.properties ?? {}))).toBe(false);
  });

  it('keeps catalog tools when this user has them: the list it gets is already filtered per user (zomaUnavailableTools.ts)', () => {
    // On env1 an admin (catalogs on) lost the catalog tools on Databricks only; the view must not filter again.
    const withCatalogs = databricksToolView([{ name: 'meta_catalog_create', inputSchema: { type: 'object', properties: { confirm: {} } } }, { name: 'meta_list_catalogs' }]);
    expect(withCatalogs.map((t) => t.name)).toEqual(['meta_catalog_create', 'meta_list_catalogs']);
    expect(ZOMA_UNAVAILABLE_TOOLS.has('meta_catalog_create')).toBe(true);
    expect(zomaMcpInstructions(true, true, true)).not.toMatch(/competitor/i);
  });

  it('tells a Databricks agent about the approval step and offers the same things as everywhere else', () => {
    const dbx = zomaMcpInstructions(true, true, true);
    const other = zomaMcpInstructions(true, true, false);
    expect(dbx).toMatch(/approval_url/);
    expect(dbx).toMatch(/click Approve there, Zoma makes the change itself/);
    expect(other).not.toMatch(/approval_url/);
    expect(dbx).not.toMatch(/cannot raise spend|not available on this connection/);
    expect(dbx).toContain('zoma_support_ticket');
    expect(dbx.replace(/On this connection a change that can raise spend[^]*?to get the result\. /, '')).toBe(other);
  });
});

describe('Databricks stage 2: which changes need the user\'s approval', () => {
  const noApproval: Array<[string, Record<string, unknown>]> = [
    ['meta_ads_write', { action: 'CREATE', entity_type: 'CAMPAIGN', params: { name: 'x', daily_budget: 5000 } }],
    ['meta_ads_write', { action: 'CREATE', entity_type: 'AD_SET', params: { name: 'x', status: 'PAUSED' } }],
    ['meta_ads_write', { action: 'COPY', entity_type: 'AD', ad_id: '1' }],
    ['meta_ads_write', { action: 'BULK_CREATE', entity_type: 'AD_CREATIVE' }],
    ['meta_ads_write', { action: 'UPLOAD_IMAGE', entity_type: 'AD_CREATIVE' }],
    ['meta_ads_write', { action: 'UPDATE', entity_type: 'AD', params: { status: 'PAUSED' } }],
    ['meta_ads_write', { action: 'UPDATE', entity_type: 'AD_SET', params: { name: 'y', targeting: { geo_locations: { countries: ['US'] } } } }],
    ['google_ads_write', { action: 'CREATE', entity_type: 'CAMPAIGN', amount: 50, status: 'PAUSED' }],
    ['google_ads_write', { action: 'ADD', entity_type: 'KEYWORD' }],
    ['google_ads_write', { action: 'UPDATE', entity_type: 'CAMPAIGN', status: 'PAUSED' }],
    ['x_ads_write', { action: 'CREATE', entity_type: 'CAMPAIGN', daily_budget: 10 }],
    ['x_ads_write', { action: 'CREATE', entity_type: 'LINE_ITEM', daily_budget: 10 }],
    ['x_ads_write', { action: 'CREATE', entity_type: 'AD_POST' }],
    ['x_ads_write', { action: 'PAUSE', entity_type: 'LINE_ITEM' }],
    ['linkedin_ads_write', { action: 'CREATE', entity_type: 'CAMPAIGN' }],
    ['linkedin_ads_write', { action: 'PAUSE', entity_type: 'CAMPAIGN' }],
    ['linkedin_ads_write', { action: 'UPDATE', entity_type: 'CREATIVE', name: 'y' }],
    // Spend-neutral tools on every action (parity: deletes work as on every client, previewed and confirmed).
    ['zoma_audiences_write', { action: 'DELETE' }],
    ['zoma_audiences_delete', { action: 'DELETE' }],
    ['meta_ads_delete', { action: 'DELETE' }],
    ['zoma_prepare_upload', {}],
    ['zoma_support_ticket', {}],
    ['meta_catalog_create', {}],
    ['meta_product_feed_update', {}],
    ['meta_delete_product', {}],
    ['meta_event_source_connect', {}],
  ];
  const approval: Array<[string, Record<string, unknown>]> = [
    // turning anything on
    ['meta_ads_write', { action: 'UPDATE', entity_type: 'CAMPAIGN', params: { status: 'ACTIVE' } }],
    ['meta_ads_write', { action: 'CREATE', entity_type: 'AD', params: { status: 'ACTIVE' } }],
    ['google_ads_write', { action: 'UPDATE', entity_type: 'CAMPAIGN', status: 'ENABLED' }],
    ['x_ads_write', { action: 'ACTIVATE', entity_type: 'CAMPAIGN' }],
    // ENG-3814: live at once on a running line item, which the arguments don't show
    ['x_ads_write', { action: 'CREATE', entity_type: 'PROMOTED_TWEET', line_item_id: 'l1' }],
    ['x_ads_write', { action: 'CREATE', entity_type: ['PROMOTED_TWEET'] }],
    ['x_ads_write', { action: 'CREATE' }],
    ['linkedin_ads_write', { action: 'ACTIVATE', entity_type: 'CAMPAIGN' }],
    // budget, bid, cost, spend cap or schedule on an update (a raise cannot be told from a cut without a read)
    ['meta_ads_write', { action: 'UPDATE', entity_type: 'CAMPAIGN', params: { daily_budget: 100 } }],
    ['meta_ads_write', { action: 'UPDATE', entity_type: 'CAMPAIGN', params: { spend_cap: 100 } }],
    ['meta_ads_write', { action: 'UPDATE', entity_type: 'AD_SET', params: { bid_strategy: 'LOWEST_COST_WITHOUT_CAP' } }],
    ['meta_ads_write', { action: 'UPDATE', entity_type: 'AD_SET', params: { end_time: '2027-01-01' } }],
    ['meta_ads_write', { action: 'UPDATE', entity_type: 'AD_SET', params: { Daily_Budget: 100 } }],
    ['google_ads_write', { action: 'UPDATE', entity_type: 'BUDGET', amount: 100 }],
    ['google_ads_write', { action: 'UPDATE', entity_type: 'AD_GROUP', cpc_bid: 2 }],
    ['x_ads_write', { action: 'UPDATE', entity_type: 'LINE_ITEM', bid_amount: 1 }],
    ['linkedin_ads_write', { action: 'UPDATE', entity_type: 'CAMPAIGN', unit_cost: 10 }],
    ['linkedin_ads_write', { action: 'UPDATE', entity_type: 'CAMPAIGN_GROUP', run_schedule_end: '2027-01-01' }],
    // tools and actions not known to be spend-neutral (deny-by-default)
    ['ads_boost_ig_post', {}],
    ['ads_experiment_abtest_create_test', {}],
    ['youtube_ads_write', { action: 'CREATE' }],
    ['call_meta_marketing_api', { action: 'UPDATE' }],
    ['brand_new_tool', {}],
    ['google_ads_write', { action: 'REMOVE', entity_type: 'KEYWORD' }],
    // ENG-3969: a negative keyword limits spend, and the arguments don't show whether it is one
    ['google_ads_remove', { action: 'REMOVE', entity_type: 'KEYWORD' }],
    ['meta_ads_write', { action: 'ARCHIVE', entity_type: 'AD' }],
    ['meta_ads_write', {}],
    ['meta_ads_write', { action: 'UPDATE', entity_type: 'AD', params: 'status=ACTIVE' }],
  ];

  it.each(noApproval)('no approval: %s %j', (tool, args) => expect(needsDatabricksApproval(tool, args)).toBe(false));
  it.each(approval)('approval: %s %j', (tool, args) => expect(needsDatabricksApproval(tool, args)).toBe(true));

  it('never throws on odd input, and needs an approval when it cannot read the arguments', () => {
    const throwingGetter = Object.defineProperty({}, 'action', { enumerable: true, get() { throw new Error('boom'); } });
    for (const args of [undefined, null, 'x', 42, [], { action: { toString: () => { throw new Error('boom'); } } }, throwingGetter]) {
      expect(() => needsDatabricksApproval('meta_ads_write', args)).not.toThrow();
      expect(needsDatabricksApproval('meta_ads_write', args)).toBe(true);
    }
  });

  it('treats any confirm other than false as a confirm', () => {
    for (const c of [true, 'true', 1, 'yes']) expect(isConfirmingCall({ confirm: c })).toBe(true);
    for (const c of [undefined, null, false, 'false', 0, '']) expect(isConfirmingCall({ confirm: c })).toBe(false);
    expect(isConfirmingCall(undefined)).toBe(false);
  });
});

describe('Databricks stage 2: approval code and link', () => {
  const secret = 'test-secret';
  const now = Date.parse('2026-12-21T10:00:00Z');

  it('binds the code to the user and the preview, and accepts it typed back loosely', () => {
    const code = approvalCode(secret, 'u1', 'v1.1.a');
    expect(code).toMatch(/^ZA-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    expect(approvalCodeMatches(secret, 'u1', 'v1.1.a', code)).toBe(true);
    expect(approvalCodeMatches(secret, 'u1', 'v1.1.a', code.toLowerCase().replace(/-/g, ' '))).toBe(true);
    expect(approvalCodeMatches(secret, 'u2', 'v1.1.a', code)).toBe(false);
    expect(approvalCodeMatches(secret, 'u1', 'v1.1.b', code)).toBe(false);
    expect(approvalCodeMatches('other-secret', 'u1', 'v1.1.a', code)).toBe(false);
    for (const bad of [undefined, 42, '', 'x'.repeat(65)]) expect(approvalCodeMatches(secret, 'u1', 'v1.1.a', bad)).toBe(false);
    expect(approvalCodeMatches(secret, 'u1', undefined, code)).toBe(false);
  });

  it('seals the request so it cannot be read, altered or used after the preview expires', () => {
    const sealed = sealApprovalRequest(secret, { userId: 'u1', previewToken: 'v1.1.a', preview: 'Raise budget to $90', toolName: 'meta_ads_write', exp: now + 60_000 });
    expect(sealed).not.toContain('Raise');
    expect(openApprovalRequest(secret, sealed, now)).toEqual({ userId: 'u1', previewToken: 'v1.1.a', preview: 'Raise budget to $90', review: null, toolName: 'meta_ads_write', exp: now + 60_000 });
    expect(openApprovalRequest(secret, sealed, now + 60_000)).toBeNull();
    expect(openApprovalRequest('other-secret', sealed, now)).toBeNull();
    const flipped = sealed.slice(0, 30) + (sealed[30] === 'A' ? 'B' : 'A') + sealed.slice(31);
    expect(openApprovalRequest(secret, flipped, now)).toBeNull();
    for (const bad of [undefined, 42, 'short', 'x'.repeat(3001)]) expect(openApprovalRequest(secret, bad, now)).toBeNull();
  });

  it('adds the link only to a preview, and leaves other results alone', () => {
    const deps = { now: () => now, backendUrl: () => 'https://api.example.test/', secret: () => secret };
    const result: any = withDatabricksApprovalLink({ status: 'PREVIEW', preview: 'x', preview_token: `v1.${now + 1000}.m` }, 'u1', 'meta_ads_write', deps);
    expect(result.approval_url.startsWith('https://api.example.test/api/zoma/approve?d=')).toBe(true);
    expect(openApprovalRequest(secret, new URL(result.approval_url).searchParams.get('d'), now)?.exp).toBe(now + 1000);
    const done = { verification: 'CONFIRMED' };
    expect(withDatabricksApprovalLink(done, 'u1', 'meta_ads_write', deps)).toBe(done);
    expect(withDatabricksApprovalLink(null, 'u1', 'meta_ads_write', deps)).toBeNull();
  });
});

describe('Databricks stage 2: the approval page', () => {
  const secret = 'test-secret';
  let clock = Date.parse('2026-12-21T10:00:00Z');
  const consumeAuthCode = jest.fn();
  const ensureClient = jest.fn().mockResolvedValue(undefined);
  const deps: ApprovalPageDeps = { now: () => clock, backendUrl: () => 'https://api.example.test', secret: () => secret, ensureClient, consumeAuthCode };
  const sealed = () => sealApprovalRequest(secret, { userId: 'u1', previewToken: 'v1.9.tok', preview: 'Turn on "Spring sale"', toolName: 'meta_ads_write', exp: clock + 15 * 60_000 });

  beforeEach(() => {
    clock = Date.parse('2026-12-21T10:00:00Z');
    consumeAuthCode.mockReset();
  });

  async function signIn(d: string) {
    const start = await beginApproval(d, deps);
    if (start.kind !== 'redirect') throw new Error('expected a redirect');
    const url = new URL(start.url);
    expect(url.pathname).toBe('/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe(ZOMA_APPROVAL_CLIENT_ID);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('redirect_uri')).toBe('https://api.example.test/api/zoma/approve/callback');
    return start;
  }

  it('the owner signs in, reviews the change and gets the code that the gateway accepts', async () => {
    const d = sealed();
    const start = await signIn(d);
    consumeAuthCode.mockResolvedValue({ userId: 'u1' });
    const review = await completeApprovalSignIn({ code: 'c', state: start.kind === 'redirect' ? start.state : '', cookieState: start.kind === 'redirect' ? start.state : '', cookieRequest: d }, deps);
    expect(review).toMatchObject({ kind: 'review', preview: 'Turn on "Spring sale"', toolName: 'meta_ads_write' });
    if (review.kind !== 'review') throw new Error('expected review');
    const approved = decideApproval({ d: review.sealed, s: review.session, decision: 'approve' }, deps);
    expect(approved).toEqual({ kind: 'approved', code: approvalCode(secret, 'u1', 'v1.9.tok') });
    expect(decideApproval({ d: review.sealed, s: review.session, decision: 'reject' }, deps)).toEqual({ kind: 'rejected' });
  });

  it('refuses another account, another browser, a cancelled or expired sign-in, and a forged review session', async () => {
    const d = sealed();
    const start = await signIn(d);
    const state = start.kind === 'redirect' ? start.state : '';
    consumeAuthCode.mockResolvedValue({ userId: 'someone-else' });
    expect(await completeApprovalSignIn({ code: 'c', state, cookieState: state, cookieRequest: d }, deps)).toMatchObject({ kind: 'page', status: 403 });
    consumeAuthCode.mockResolvedValue({ userId: 'u1' });
    expect(await completeApprovalSignIn({ code: 'c', state, cookieState: undefined, cookieRequest: d }, deps)).toMatchObject({ kind: 'page', status: 400 });
    expect(await completeApprovalSignIn({ error: 'access_denied', state, cookieState: state, cookieRequest: d }, deps)).toMatchObject({ kind: 'page', status: 200 });
    consumeAuthCode.mockResolvedValue(null);
    expect(await completeApprovalSignIn({ code: 'c', state, cookieState: state, cookieRequest: d }, deps)).toMatchObject({ kind: 'page', status: 400 });
    expect(decideApproval({ d, s: `${Math.floor(clock / 1000) + 600}.forged`, decision: 'approve' }, deps)).toMatchObject({ kind: 'page', status: 400 });
    expect(decideApproval({ d, s: undefined, decision: 'approve' }, deps)).toMatchObject({ kind: 'page', status: 400 });
    clock += 16 * 60_000;
    consumeAuthCode.mockResolvedValue({ userId: 'u1' });
    expect(await completeApprovalSignIn({ code: 'c', state, cookieState: state, cookieRequest: d }, deps)).toMatchObject({ kind: 'page', status: 400 });
  });

  it('refuses an altered or expired link before any sign-in', async () => {
    expect(await beginApproval('not-a-request', deps)).toMatchObject({ kind: 'page', status: 400 });
    const d = sealed();
    clock += 16 * 60_000;
    expect(await beginApproval(d, deps)).toMatchObject({ kind: 'page', status: 400 });
    expect(ensureClient).not.toHaveBeenCalledWith(expect.stringContaining('evil'));
  });
});
