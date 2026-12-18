/**
 * ENG-3338 (child of ENG-2912): Zoma MCP aw_ key scope + usage-metering contract (mocked, zero network).
 *   read-only aw_ key (tools:read)          → every Zoma write/delete tool is refused 403 with a
 *                                             structured scope error, before any executor or metering.
 *   write-scoped aw_ key (tools:execute)    → reaches the write-guard preview/confirm executor.
 *   read and write calls                    → metered once with the advertised tool name and the
 *                                             caller's user (tenant) id; a write also records its verification.
 */
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn(), recordMcpWriteExecuted: jest.fn(), recordMcpToolFailed: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));

import { handleMetaToolkitCall, MetaToolkitAuthError, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import { ZOMA_SPLIT_ADS_TOOLS } from '../mcp/zomaSplitAdsTools';

const accounts = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 'x' } }];

function gateway(scopes: string[]) {
  const raw = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'org-user-1', keyId: 'k1', scopes }),
    validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue(accounts),
    execute: jest.fn().mockResolvedValue({ success: true, data: [] }),
    recordUsage: jest.fn().mockResolvedValue(undefined),
    recordWrite: jest.fn().mockResolvedValue(undefined),
    recordFailure: jest.fn().mockResolvedValue(undefined),
    reportBillableCall: jest.fn().mockResolvedValue(undefined),
    unavailableToolMessage: () => null,
    metaCatalogsEnabledFor: jest.fn().mockResolvedValue(true),
    now: () => Date.parse('2026-12-10T00:00:00Z'),
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
    executeWrite: jest.fn().mockResolvedValue({ status: 'PREVIEW', success: true, preview_token: 'tok' }),
    executeLifecycle: jest.fn().mockResolvedValue({ status: 'PREVIEW', success: true, preview_token: 'tok' }),
    executeAudience: jest.fn().mockResolvedValue({ status: 'PREVIEW', success: true, preview_token: 'tok' }),
  };
  return { raw, deps: raw as unknown as MetaToolkitGatewayDeps };
}

const call = (toolName: string, args: any) => ({ authorization: 'Bearer aw_fixture', toolName, args: { account_id: '123', ...args } });
const executors = (raw: ReturnType<typeof gateway>['raw']) =>
  raw.execute.mock.calls.length + raw.executeWrite.mock.calls.length + raw.executeLifecycle.mock.calls.length + raw.executeAudience.mock.calls.length;

// Every advertised Meta-side split write/delete tool and each of its actions (Google is dark here; see eng2865 for its gate).
const META_MUTATING = ZOMA_SPLIT_ADS_TOOLS
  .filter((t) => t.kind !== 'read' && t.legacy !== 'call_google_ads_api')
  .flatMap((t) => t.actions.map((action) => [t.name, action] as const));

const SAMPLE_ARGS: Record<string, any> = {
  meta_ads_write: { entity_type: 'CAMPAIGN', campaign_id: '900', params: { name: 'x' } },
  meta_ads_write_creative: { entity_type: 'AD_CREATIVE' },
  meta_ads_delete: { entity_type: 'CAMPAIGN', campaign_id: '900' },
  zoma_audiences_write: { audience_id: '55', params: { name: 'x' } },
  zoma_audiences_delete: { audience_id: '55' },
};

describe('ENG-3338 aw_ key scope enforcement on Zoma write/delete tools', () => {
  it('covers the Meta write and delete tools', () => {
    expect(new Set(META_MUTATING.map(([n]) => n))).toEqual(new Set(['meta_ads_write', 'meta_ads_delete', 'zoma_audiences_write', 'zoma_audiences_delete']));
  });

  it.each(META_MUTATING)('read-only key: %s %s is refused 403 with a structured scope error, nothing runs or is metered', async (tool, action) => {
    const { raw, deps } = gateway(['tools:read']);
    const sample = tool === 'meta_ads_write' && /^(UPLOAD_|BULK_)/.test(action) ? SAMPLE_ARGS.meta_ads_write_creative : SAMPLE_ARGS[tool];
    const err: any = await handleMetaToolkitCall(call(tool, { ...sample, action }), deps).then((r) => ({ resolved: r }), (e) => e);
    expect(err).toBeInstanceOf(MetaToolkitAuthError);
    expect(err.status).toBe(403);
    expect(err.message).toContain('tools:execute');
    expect(err.message).toContain(tool);
    expect(executors(raw)).toBe(0);
    expect(raw.recordUsage).not.toHaveBeenCalled();
    expect(raw.recordWrite).not.toHaveBeenCalled();
    expect(raw.listAccounts).not.toHaveBeenCalled();
  });

  it.each([
    ['meta_ads_write', 'UPDATE', 'executeWrite'],
    ['meta_ads_delete', 'ARCHIVE', 'executeLifecycle'],
    ['meta_ads_delete', 'DELETE', 'executeLifecycle'],
    ['zoma_audiences_delete', 'DELETE', 'executeAudience'],
  ] as const)('write-scoped key: %s %s reaches the preview/confirm executor', async (tool, action, executor) => {
    const { raw, deps } = gateway(['tools:read', 'tools:execute']);
    const r: any = await handleMetaToolkitCall(call(tool, { ...SAMPLE_ARGS[tool], action }), deps);
    expect(r.status).toBe('PREVIEW');
    expect(raw[executor]).toHaveBeenCalledTimes(1);
    expect(raw[executor]).toHaveBeenCalledWith('org-user-1', expect.objectContaining({ action }));
    expect(raw.recordWrite).not.toHaveBeenCalled(); // a preview is not an executed write
  });

  it('read-only key can still read (meta_ads_read LIST)', async () => {
    const { raw, deps } = gateway(['tools:read']);
    await handleMetaToolkitCall(call('meta_ads_read', { entity_type: 'CAMPAIGN', action: 'LIST' }), deps);
    expect(raw.execute).toHaveBeenCalledTimes(1);
  });
});

describe('ENG-3338 usage metering on Zoma tool calls', () => {
  it('a read is metered once with the advertised tool name and the caller tenant', async () => {
    const { raw, deps } = gateway(['tools:read']);
    await handleMetaToolkitCall(call('meta_ads_read', { entity_type: 'CAMPAIGN', action: 'LIST' }), deps);
    expect(raw.recordUsage).toHaveBeenCalledTimes(1);
    expect(raw.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'meta_ads_read', userId: 'org-user-1', authMethod: 'api_key', apiKeyId: 'k1' }));
    expect(raw.reportBillableCall).toHaveBeenCalledWith('org-user-1', expect.stringMatching(/^zoma-/));
  });

  it.each([
    ['meta_ads_write', 'UPDATE', 'executeWrite'],
    ['meta_ads_delete', 'ARCHIVE', 'executeLifecycle'],
  ] as const)('an executed %s %s is metered with tool name + tenant and recorded as a write with its verification', async (tool, action, executor) => {
    const { raw, deps } = gateway(['tools:read', 'tools:execute']);
    raw[executor].mockResolvedValue({ success: true, verification: 'CONFIRMED', id: '900' });
    await handleMetaToolkitCall(call(tool, { ...SAMPLE_ARGS[tool], action, confirm: true, preview_token: 'tok' }), deps);
    expect(raw.recordUsage).toHaveBeenCalledTimes(1);
    expect(raw.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ toolName: tool, userId: 'org-user-1', apiKeyId: 'k1' }));
    expect(raw.recordWrite).toHaveBeenCalledWith(expect.objectContaining({ platform: 'meta', action, verification: 'CONFIRMED', objectId: '900' }));
  });

  it('a refused (403) call is neither metered nor billed', async () => {
    const { raw, deps } = gateway(['tools:read']);
    await handleMetaToolkitCall(call('meta_ads_delete', { ...SAMPLE_ARGS.meta_ads_delete, action: 'DELETE' }), deps).catch(() => undefined);
    expect(raw.recordUsage).not.toHaveBeenCalled();
    expect(raw.reportBillableCall).not.toHaveBeenCalled();
  });
});
