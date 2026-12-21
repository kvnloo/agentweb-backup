/**
 * ENG-3339 (child of ENG-2912): Zoma delete/archive contract (mocked, zero network).
 *   no confirm / bad token          → PREVIEW (or PREVIEW_MISMATCH), zero mutating provider calls.
 *   entity with running spend       → refused unless confirm_recent_spend=true (separate approval).
 *   PAUSED entity + valid token     → exactly one provider call, structured verification status.
 * Covered surfaces: meta_ads_delete (ARCHIVE / DELETE for CAMPAIGN, AD_SET, AD) through the
 * gateway's split-tool routing, and google_ads_remove (KEYWORD REMOVE).
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../mcp/zomaOnboarding', () => {
  const actual = jest.requireActual('../mcp/zomaOnboarding');
  return { ...actual, assertZomaWriteReady: jest.fn() };
});
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn(), recordMcpWriteExecuted: jest.fn(), recordMcpToolFailed: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../emma/impl/adsCrmApis', () => ({
  handleCallGoogleAdsApi: jest.fn().mockResolvedValue({ success: true }),
  handleCallGoogleAdsReportingApi: jest.fn().mockResolvedValue({ success: true, results: [] }),
}));

import { executeMetaToolkitLifecycle, type MetaToolkitLifecycleDeps } from '../mcp/metaToolkitLifecycle';
import { executeGoogleToolkitWrite, type GoogleToolkitWriteDeps } from '../mcp/googleToolkitWrites';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';

const NOW = 1_800_000_000_000;
const ENTITY_ID: Record<string, string> = { CAMPAIGN: 'campaign_id', AD_SET: 'ad_set_id', AD: 'ad_id' };

function lifecycleDeps(status: string, spend: number) {
  const nodes: Record<string, any> = { '900': { id: '900', name: 'Spring', status, effective_status: status } };
  const deps: MetaToolkitLifecycleDeps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    listAccounts: jest.fn().mockResolvedValue([{ platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 't', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } }]),
    readNode: jest.fn(async (_u, _a, _e, id) => (nodes[id] ? { ...nodes[id] } : null)),
    recentSpend: jest.fn().mockResolvedValue(spend),
    archive: jest.fn(async (_u, _a, _e, id) => { nodes[id].status = 'ARCHIVED'; }),
    remove: jest.fn(async (_u, _a, _e, id) => { nodes[id].status = 'DELETED'; }),
    copy: jest.fn(),
    secret: () => 'test-secret',
    now: () => NOW,
    consumedTokens: new Map(),
    shadowClassify: jest.fn(),
  };
  return deps as MetaToolkitLifecycleDeps & Record<'archive' | 'remove', jest.Mock>;
}

const mutations = (d: ReturnType<typeof lifecycleDeps>) => d.archive.mock.calls.length + d.remove.mock.calls.length;
const CASES = (['CAMPAIGN', 'AD_SET', 'AD'] as const).flatMap((e) => (['ARCHIVE', 'DELETE'] as const).map((a) => [e, a] as const));
const metaArgs = (entity: string, action: string, extra: any = {}) => ({ entity_type: entity, action, account_id: '111', [ENTITY_ID[entity]]: '900', ...extra });

describe('ENG-3339 meta_ads_delete preview+confirm and running-spend guard', () => {
  it.each(CASES)('%s %s without confirm returns a PREVIEW and makes zero mutating calls', async (entity, action) => {
    const d = lifecycleDeps('PAUSED', 0);
    const r: any = await executeMetaToolkitLifecycle('u1', metaArgs(entity, action), d);
    expect(r.status).toBe('PREVIEW');
    expect(typeof r.preview_token).toBe('string');
    expect(mutations(d)).toBe(0);
  });

  it.each(CASES)('%s %s with confirm but a missing or forged token is PREVIEW_MISMATCH, zero mutating calls', async (entity, action) => {
    const d = lifecycleDeps('PAUSED', 0);
    for (const preview_token of [undefined, 'forged.token']) {
      const r: any = await executeMetaToolkitLifecycle('u1', metaArgs(entity, action, { confirm: true, preview_token }), d);
      expect(r.status).toBe('PREVIEW_MISMATCH');
    }
    expect(mutations(d)).toBe(0);
  });

  it.each(CASES)('%s %s of an entity with running spend is blocked without separate approval', async (entity, action) => {
    const d = lifecycleDeps('ACTIVE', 42.5);
    await expect(executeMetaToolkitLifecycle('u1', metaArgs(entity, action), d)).rejects.toThrow(/confirm_recent_spend/);
    await expect(executeMetaToolkitLifecycle('u1', metaArgs(entity, action, { confirm: true, preview_token: 'x' }), d)).rejects.toThrow(/spent 42\.50/);
    expect(mutations(d)).toBe(0);
  });

  it.each(CASES)('%s %s with unreadable spend fails closed the same way', async (entity, action) => {
    const d = lifecycleDeps('ACTIVE', 0);
    (d.recentSpend as jest.Mock).mockRejectedValue(new Error('insights down'));
    await expect(executeMetaToolkitLifecycle('u1', metaArgs(entity, action), d)).rejects.toThrow(/could not read the last 24 hours of spend/);
    expect(mutations(d)).toBe(0);
  });

  it.each(CASES)('%s %s on a spending entity proceeds only with confirm_recent_spend + its own preview token', async (entity, action) => {
    const d = lifecycleDeps('ACTIVE', 42.5);
    const a = metaArgs(entity, action, { confirm_recent_spend: true });
    const p: any = await executeMetaToolkitLifecycle('u1', a, d);
    expect(p.status).toBe('PREVIEW');
    expect(mutations(d)).toBe(0);
    const r: any = await executeMetaToolkitLifecycle('u1', { ...a, confirm: true, preview_token: p.preview_token }, d);
    expect(r).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(mutations(d)).toBe(1);
  });

  it.each(CASES)('%s %s on a PAUSED entity with a valid token calls the provider once and returns CONFIRMED', async (entity, action) => {
    const d = lifecycleDeps('PAUSED', 0);
    const p: any = await executeMetaToolkitLifecycle('u1', metaArgs(entity, action), d);
    const r: any = await executeMetaToolkitLifecycle('u1', { ...metaArgs(entity, action), confirm: true, preview_token: p.preview_token }, d);
    expect(r).toMatchObject({ success: true, verification: 'CONFIRMED', id: '900', status: action === 'ARCHIVE' ? 'ARCHIVED' : 'DELETED' });
    expect((action === 'ARCHIVE' ? d.archive : d.remove)).toHaveBeenCalledTimes(1);
    expect(mutations(d)).toBe(1);
    // The token is single use: a replay never reaches the provider again.
    await executeMetaToolkitLifecycle('u1', { ...metaArgs(entity, action), confirm: true, preview_token: p.preview_token }, d).catch(() => undefined);
    expect(mutations(d)).toBe(1);
  });

  it('the advertised meta_ads_delete tool routes to the same guarded executor (preview first, no mutation)', async () => {
    const d = lifecycleDeps('PAUSED', 0);
    const gw = {
      validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1', scopes: ['tools:read', 'tools:execute'] }),
      validateOAuthToken: jest.fn(),
      listAccounts: jest.fn().mockResolvedValue([{ platform: 'meta', account_id: '111', config: { account_type: 'ad_account', ad_account_id: '111', access_token: 'x' } }]),
      execute: jest.fn(),
      recordUsage: jest.fn().mockResolvedValue(undefined),
      recordWrite: jest.fn().mockResolvedValue(undefined),
      recordFailure: jest.fn().mockResolvedValue(undefined),
      reportBillableCall: jest.fn().mockResolvedValue(undefined),
      unavailableToolMessage: () => null,
      now: () => NOW,
      rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
      executeWrite: jest.fn(),
      executeLifecycle: jest.fn((u: string, a: any) => executeMetaToolkitLifecycle(u, a, d)),
    } as unknown as MetaToolkitGatewayDeps & Record<string, jest.Mock>;
    const r: any = await handleMetaToolkitCall({ authorization: 'Bearer aw_fixture', toolName: 'meta_ads_delete', args: metaArgs('CAMPAIGN', 'DELETE') }, gw);
    expect(r.status).toBe('PREVIEW');
    expect(gw.executeLifecycle).toHaveBeenCalledTimes(1);
    expect(gw.executeWrite).not.toHaveBeenCalled();
    expect(gw.recordWrite).not.toHaveBeenCalled();
    expect(mutations(d)).toBe(0);
  });
});

describe('ENG-3339 google_ads_remove (KEYWORD REMOVE) preview+confirm', () => {
  const CID = '1234567890';
  const AD_GROUP = `customers/${CID}/adGroups/66`;
  const KEYWORD = `customers/${CID}/adGroupCriteria/66~501`;
  const args = { customer_id: CID, entity_type: 'KEYWORD', action: 'REMOVE', criterion_resource_name: KEYWORD };

  function googleDeps() {
    const state: Record<string, any> = {
      [`customers/${CID}/campaigns/77`]: { resourceName: `customers/${CID}/campaigns/77`, name: 'Search', status: 'PAUSED', channelType: 'SEARCH' },
      [AD_GROUP]: { resourceName: AD_GROUP, name: 'Shoes', status: 'PAUSED', campaign: `customers/${CID}/campaigns/77` },
      [KEYWORD]: { resourceName: KEYWORD, text: 'red shoes', matchType: 'EXACT', status: 'PAUSED', negative: false, adGroup: AD_GROUP },
    };
    const deps: GoogleToolkitWriteDeps = {
      assertReady: jest.fn().mockResolvedValue(undefined),
      read: jest.fn(async (_u: string, _c: string, _k: string, rn: string) => (state[rn] ? { ...state[rn] } : null)),
      dispatch: jest.fn(async (_u: string, a: any) => { delete state[a.criterion_resource_name]; return { success: true }; }),
      spendCeilingPolicy: () => null,
      secret: () => 'test-secret',
      now: () => NOW,
      consumedTokens: new Map(),
      shadowClassify: jest.fn(),
      youtubeRulesOn: () => false,
    };
    return deps as GoogleToolkitWriteDeps & { dispatch: jest.Mock };
  }

  it('without confirm, or with a forged token, nothing is dispatched', async () => {
    const d = googleDeps();
    const p: any = await executeGoogleToolkitWrite('u1', args, 'USD', d);
    expect(p.status).toBe('PREVIEW');
    const m: any = await executeGoogleToolkitWrite('u1', { ...args, confirm: true, preview_token: 'forged.token' }, 'USD', d);
    expect(m.status).toBe('PREVIEW_MISMATCH');
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it('a PAUSED keyword with a valid token is removed with exactly one dispatch and verified CONFIRMED', async () => {
    const d = googleDeps();
    const p: any = await executeGoogleToolkitWrite('u1', args, 'USD', d);
    const r: any = await executeGoogleToolkitWrite('u1', { ...args, confirm: true, preview_token: p.preview_token }, 'USD', d);
    expect(r).toMatchObject({ success: true, verification: 'CONFIRMED', id: KEYWORD });
    expect(d.dispatch).toHaveBeenCalledTimes(1);
  });
});
