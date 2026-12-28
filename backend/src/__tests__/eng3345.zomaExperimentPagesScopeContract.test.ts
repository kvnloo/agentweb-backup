// ENG-3345: gateway contract for Zoma experiment writes and Pages / IG / Ad Library reads —
// aw_ key scope boundary (tools:read vs tools:execute), foreign-account refusal, and structured
// refusals for malformed read inputs. No live Meta calls: every tool runner is a mock.
jest.mock('../config/jwt', () => ({ getJwtSecret: () => 'test-secret' }));
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn(), recordMcpWriteExecuted: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));

import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import { META_EXPERIMENT_WRITE_TOOL_NAMES, isMetaExperimentWrite } from '../mcp/metaToolkitExperimentWrites';
import { META_PAGES_TOOL_NAMES, runMetaPagesTool } from '../mcp/metaToolkitPages';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { ZOMA_UNAVAILABLE_TOOLS } from '../mcp/zomaUnavailableTools';

const grantedAccount = {
  platform: 'meta', account_id: '123',
  config: { account_type: 'ad_account', ad_account_id: '123', access_token: 'x', granted_scopes: ['ads_management', 'ads_read'] },
};

function gateway(scopes: string[], result: any = { status: 'PREVIEW' }) {
  const raw = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1', scopes }),
    validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue([grantedAccount]),
    execute: jest.fn(),
    recordUsage: jest.fn().mockResolvedValue(undefined),
    recordWrite: jest.fn().mockResolvedValue(undefined),
    // A customer catalogs are not on for (a directory still reviewing Zoma, or ZOMA_META_CATALOGS=off).
    metaCatalogsEnabledFor: jest.fn().mockResolvedValue(false),
    now: () => Date.parse('2026-12-10T00:00:00Z'),
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
    runExperimentWriteTool: jest.fn().mockResolvedValue(result),
    runPagesTool: jest.fn().mockResolvedValue({ account_id: '123', pages: [] }),
  };
  return { deps: raw as unknown as MetaToolkitGatewayDeps, raw };
}
const call = (toolName: string, args: any = { account_id: '123' }) => ({ authorization: 'Bearer aw_fixture', toolName, args });

// Pages tools Zoma currently refuses outright (Ad Library, business Pages) are covered separately.
const LIVE_PAGES = META_PAGES_TOOL_NAMES.filter((t) => !ZOMA_UNAVAILABLE_TOOLS.has(t));
const GATED_PAGES = META_PAGES_TOOL_NAMES.filter((t) => ZOMA_UNAVAILABLE_TOOLS.has(t));

const WRITES = META_EXPERIMENT_WRITE_TOOL_NAMES.filter((t) => isMetaExperimentWrite(t));

describe('ENG-3345 experiment writes: aw_ scope boundary', () => {
  it('classifies exactly the three study-mutating tools as writes; eligibility is a read', () => {
    expect([...WRITES].sort()).toEqual(['ads_experiment_abtest_create_test', 'ads_experiment_abtest_update_test', 'ads_experiment_lift_create_test']);
    expect(isMetaExperimentWrite('ads_experiment_check_eligibility')).toBe(false);
  });

  it.each(WRITES)('%s: a read-only key gets 403 naming tools:execute, with no tool run and no metering', async (tool) => {
    const { deps, raw } = gateway(['tools:read']);
    await expect(handleMetaToolkitCall(call(tool), deps)).rejects.toMatchObject({ status: 403, message: expect.stringContaining('tools:execute') });
    expect(raw.runExperimentWriteTool).not.toHaveBeenCalled();
    expect(raw.recordUsage).not.toHaveBeenCalled();
    expect(raw.recordWrite).not.toHaveBeenCalled();
  });

  it('eligibility runs on a read-only key and is never recorded as a write', async () => {
    const { deps, raw } = gateway(['tools:read'], { eligible: [] });
    await handleMetaToolkitCall(call('ads_experiment_check_eligibility'), deps);
    expect(raw.runExperimentWriteTool).toHaveBeenCalledWith('ads_experiment_check_eligibility', 'u1', '123', expect.any(Object));
    expect(raw.recordWrite).not.toHaveBeenCalled();
  });

  it('a foreign ad account is refused 403 before any experiment tool runs', async () => {
    const { deps, raw } = gateway(['tools:read', 'tools:execute']);
    await expect(handleMetaToolkitCall(call('ads_experiment_abtest_create_test', { account_id: '999' }), deps)).rejects.toMatchObject({ status: 403 });
    expect(raw.runExperimentWriteTool).not.toHaveBeenCalled();
  });

  it('a preview is not recorded as a write; a CONFIRMED create is recorded once as AD_STUDY CREATE', async () => {
    const p = gateway(['tools:read', 'tools:execute']);
    await handleMetaToolkitCall(call('ads_experiment_lift_create_test'), p.deps);
    expect(p.raw.recordWrite).not.toHaveBeenCalled();
    const w = gateway(['tools:read', 'tools:execute'], { success: true, verification: 'CONFIRMED', id: '900' });
    await handleMetaToolkitCall(call('ads_experiment_abtest_create_test'), w.deps);
    expect(w.raw.recordWrite).toHaveBeenCalledTimes(1);
    expect(w.raw.recordWrite).toHaveBeenCalledWith(expect.objectContaining({ entityType: 'AD_STUDY', action: 'CREATE', verification: 'CONFIRMED', objectId: '900' }));
  });
});

describe('ENG-3345 Pages / IG / Ad Library reads: scope and malformed input', () => {
  it.each(LIVE_PAGES)('%s runs on a read-only key, metered as usage, never as a write', async (tool) => {
    const { deps, raw } = gateway(['tools:read']);
    await handleMetaToolkitCall(call(tool), deps);
    expect(raw.runPagesTool).toHaveBeenCalledWith(tool, 'u1', '123', expect.any(Object));
    expect(raw.recordWrite).not.toHaveBeenCalled();
  });

  it.each(LIVE_PAGES)('%s: a key without tools:read is refused 403 before the tool runs', async (tool) => {
    const { deps, raw } = gateway([]);
    await expect(handleMetaToolkitCall(call(tool), deps)).rejects.toMatchObject({ status: 403 });
    expect(raw.runPagesTool).not.toHaveBeenCalled();
  });

  it.each(LIVE_PAGES)('%s: a foreign ad account is refused 403 before the tool runs', async (tool) => {
    const { deps, raw } = gateway(['tools:read']);
    await expect(handleMetaToolkitCall(call(tool, { account_id: '999' }), deps)).rejects.toMatchObject({ status: 403 });
    expect(raw.runPagesTool).not.toHaveBeenCalled();
  });

  it('the unavailable-gated tools are a known, non-empty subset', () => {
    expect(GATED_PAGES.length).toBeGreaterThan(0);
    expect(LIVE_PAGES).toEqual(expect.arrayContaining(['ads_get_ad_account_pages', 'ads_get_ig_media']));
  });

  it.each(GATED_PAGES)('%s is refused with a structured not-available refusal for any key and never runs', async (tool) => {
    for (const scopes of [[], ['tools:read'], ['tools:read', 'tools:execute']]) {
      const { deps, raw } = gateway(scopes);
      const err = await handleMetaToolkitCall(call(tool), deps).then(() => null, (e) => e);
      expect(err).toBeTruthy();
      expect(err.status === 403 || err instanceof MetaToolkitRefusal).toBe(true);
      expect(raw.runPagesTool).not.toHaveBeenCalled();
      expect(raw.recordWrite).not.toHaveBeenCalled();
    }
  });

  it('malformed read inputs are structured refusals with no Meta call', async () => {
    const readGraph = jest.fn();
    const d = { readGraph } as any;
    const bad: Array<[any, any]> = [
      ['ads_get_ig_media', {}],
      ['ads_get_ig_media', { ig_account_id: 'not-a-number' }],
      ['ads_library_search', { search_terms: 'x' }],
      ['ads_library_search', { ad_reached_countries: 'US', search_terms: 'x' }],
      ['ads_library_search', { ad_reached_countries: ['US'] }],
    ];
    for (const [tool, args] of bad) {
      const err = await runMetaPagesTool(tool, 'u', '123', args, d).then(() => null, (e) => e);
      expect(err).toBeInstanceOf(MetaToolkitRefusal);
      expect(typeof err.message).toBe('string');
      expect(err.message.length).toBeGreaterThan(0);
    }
    expect(readGraph).not.toHaveBeenCalled();
  });
});
