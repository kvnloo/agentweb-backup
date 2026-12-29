/**
 * ENG-3226: where product catalogs are not on for a caller (a directory still reviewing Zoma, or
 * ZOMA_META_CATALOGS=off), and for the Ad Library always, the tools are not listed and a direct call is
 * refused with the reason, before any Meta call or metering. Everything else is unchanged.
 */
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../mcp/oauth/oauthService', () => ({
  mcpOAuthService: { validateAccessToken: jest.fn(), getClient: jest.fn() },
}));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn(), recordMcpWriteExecuted: jest.fn(), recordMcpToolFailed: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));

import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import { getMetaToolkitManifest, MetaToolkitRefusal } from '../mcp/metaToolkitManifest';
import { ZOMA_UNAVAILABLE_TOOLS, zomaUnavailableToolMessage } from '../mcp/zomaUnavailableTools';
import { zomaNextStep } from '../mcp/zomaNextStep';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { toolkitManifest, zomaMcpInstructions } = require('../routes/metaToolkit');

const PLATFORM_FLAGS = { ZOMA_GOOGLE_ENABLED: 'true', ZOMA_X_ADS_ENABLED: 'true', ZOMA_LINKEDIN_ADS_ENABLED: 'true' };

function makeDeps(redirectUris: string[] = ['https://claude.ai/api/mcp/auth_callback']) {
  const raw = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }),
    validateOAuthToken: jest.fn().mockResolvedValue({ userId: 'u1', clientId: 'c1' }),
    listAccounts: jest.fn().mockResolvedValue([
      { platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 'x' } },
    ]),
    execute: jest.fn().mockResolvedValue({ rows: [] }),
    recordUsage: jest.fn().mockResolvedValue(undefined),
    recordWrite: jest.fn().mockResolvedValue(undefined),
    recordFailure: jest.fn().mockResolvedValue(undefined),
    reportBillableCall: jest.fn().mockResolvedValue(undefined),
    now: () => Date.parse('2026-12-04T00:00:00Z'),
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
    executeWrite: jest.fn().mockResolvedValue({ preview: true }),
    executeLifecycle: jest.fn().mockResolvedValue({ ok: true }),
    executeAudience: jest.fn().mockResolvedValue({ ok: true }),
    prepareUpload: jest.fn().mockResolvedValue({ url: 'u' }),
    runZomaTool: jest.fn().mockResolvedValue({ ok: true }),
    // Claude's redirect: not a Databricks caller, so only the new gate can refuse.
    getOAuthClientRedirectUris: jest.fn().mockResolvedValue(redirectUris),
    // A customer: catalogs are not on for this caller (zomaCatalogAccess.ts), and no user read is made.
    metaCatalogsEnabledFor: jest.fn().mockResolvedValue(false),
  };
  return { deps: raw as unknown as MetaToolkitGatewayDeps, raw };
}

describe('ENG-3226 a list without catalogs', () => {
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => {
    for (const [k, v] of Object.entries(PLATFORM_FLAGS)) { saved[k] = process.env[k]; process.env[k] = v; }
  });
  afterAll(() => {
    for (const k of Object.keys(PLATFORM_FLAGS)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  it('pins the 33 names (32 + meta_catalog_delete), each a real Meta toolkit tool, so a rename cannot bring one back', () => {
    expect(ZOMA_UNAVAILABLE_TOOLS.size).toBe(33);
    const known = getMetaToolkitManifest(undefined, { measurementReports: true }).map((t: any) => t.name);
    for (const name of ZOMA_UNAVAILABLE_TOOLS) expect(known).toContain(name);
  });

  it('has none of them, and keeps pixel health', () => {
    const tools: any[] = toolkitManifest(true, false);
    const names = tools.map((t) => t.name);
    for (const name of ZOMA_UNAVAILABLE_TOOLS) expect(names).not.toContain(name);
    expect(names).toContain('meta_event_source_get_health');
    expect(names).toContain('meta_ads_read');
    // No listed tool may point the agent at a tool that is not listed.
    for (const t of tools) {
      for (const gone of ZOMA_UNAVAILABLE_TOOLS) expect(JSON.stringify(t)).not.toMatch(new RegExp(`\\b${gone}\\b`));
    }
  });

  it('the connect instructions no longer offer competitor ads, on any connection', () => {
    expect(zomaMcpInstructions(true, true, false)).not.toMatch(/competitor/i);
    expect(zomaMcpInstructions(true, true, true)).not.toMatch(/competitor/i);
    expect(zomaMcpInstructions(true, true, false)).toMatch(/audiences and retargeting\./);
  });
});

describe('ENG-3226 a direct call is refused with the reason, before any Meta call or metering', () => {
  it.each([
    ['meta_list_catalogs', { account_id: '123' }, /Product catalogs, product feeds and business Pages are not available in this app yet/],
    ['meta_catalog_create', { account_id: '123', name: 'Shop' }, /Product catalogs, product feeds and business Pages are not available in this app yet/],
    ['ads_get_pages_for_business', { account_id: '123' }, /business Pages are not available in this app yet/],
    ['ads_library_search', { search_terms: 'shoes', ad_reached_countries: ['US'] }, /Meta Ad Library search \(competitor ads\) is not available in Zoma yet/],
  ])('%s', async (toolName, args, message) => {
    const { deps, raw } = makeDeps();
    const call = handleMetaToolkitCall({ authorization: 'Bearer oauth_fixture', toolName, args }, deps);
    await expect(call).rejects.toBeInstanceOf(MetaToolkitRefusal);
    await expect(handleMetaToolkitCall({ authorization: 'Bearer oauth_fixture', toolName, args }, deps)).rejects.toThrow(message);
    for (const fn of [raw.execute, raw.executeWrite, raw.executeLifecycle, raw.executeAudience, raw.runZomaTool, raw.recordUsage, raw.recordWrite, raw.reportBillableCall]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it('says nothing was read or changed, and what still works', () => {
    expect(zomaUnavailableToolMessage('meta_product_feed_delete')).toMatch(/Nothing was read or changed\. Campaigns, ad sets, ads, audiences, pixels and reports work as usual\./);
    expect(zomaUnavailableToolMessage('ads_library_search')).toMatch(/Nothing was searched\./);
  });

  it('an available tool is not refused by this gate', async () => {
    expect(zomaUnavailableToolMessage('meta_event_source_get_health')).toBeNull();
    expect(zomaUnavailableToolMessage('zoma_status')).toBeNull();
    const { deps, raw } = makeDeps();
    await expect(handleMetaToolkitCall({ authorization: 'Bearer oauth_fixture', toolName: 'zoma_status', args: {} }, deps)).resolves.toEqual({ ok: true });
    expect(raw.runZomaTool).toHaveBeenCalledTimes(1);
  });
});

describe('ENG-3226 the next step after the refusal is a dead end for retries, not a setup fix', () => {
  it.each(['meta_list_catalogs', 'meta_catalog_create', 'ads_get_pages_for_business', 'ads_library_search'])('%s, normal and Databricks', (toolName) => {
    const refused = { success: false, message: zomaUnavailableToolMessage(toolName) };
    for (const databricks of [false, true]) {
      const step = zomaNextStep(toolName, {}, refused, { databricks }) ?? '';
      expect(step).toMatch(/^Tell the user this is not available in Zoma yet\. Do not retry it, do not call zoma_status and do not suggest reconnecting/);
      expect(step).not.toMatch(/then retry|Call zoma_status/);
    }
  });

  it('feed rule delete: says the rule stays, and offers deleting the feed only if the user asks', () => {
    const step = zomaNextStep('meta_feed_rule_delete', {}, { success: false, message: zomaUnavailableToolMessage('meta_feed_rule_delete', true) }, {}) ?? '';
    expect(step).toMatch(/^Tell the user this rule cannot be removed on its own, and do not retry\. Only if they ask for it, preview meta_product_feed_delete/);
  });

  it('a message that only quotes the phrase (e.g. an echoed field name) keeps its normal next step', () => {
    for (const message of [
      'Unsupported campaign field(s): not available in Zoma yet. Supported fields: id, name.',
      'Not allowed: not available in Zoma yet.',
    ]) {
      const step = zomaNextStep('meta_ads_read', {}, { success: false, message }, {}) ?? '';
      expect(step).not.toMatch(/^Tell the user this is not available in Zoma yet/);
    }
  });
});

describe('ENG-3226 a Databricks caller gets the same refusal, not the switch-clients advice', () => {
  it.each(['meta_catalog_create', 'meta_list_catalogs', 'ads_library_search'])('%s', async (toolName) => {
    const { deps, raw } = makeDeps(['https://dbc-519ea225-682e.cloud.databricks.com/login/oauth/http.html']);
    const r: any = await handleMetaToolkitCall({ authorization: 'Bearer oauth_fixture', toolName, args: { account_id: '123' } }, deps);
    expect(r).toEqual({ success: false, message: zomaUnavailableToolMessage(toolName) });
    expect(r.message).not.toMatch(/read-only|Claude, ChatGPT/);
    for (const fn of [raw.execute, raw.executeWrite, raw.recordUsage, raw.recordWrite, raw.reportBillableCall]) expect(fn).not.toHaveBeenCalled();
  });
});

