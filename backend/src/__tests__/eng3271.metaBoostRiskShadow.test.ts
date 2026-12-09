// ENG-3033: ads_boost_ig_post — guarded write (preview + token), every entity created PAUSED.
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

import { runMetaBoostTool, isMetaBoostTool, META_BOOST_TOOL_DEFINITIONS, type MetaBoostDeps } from '../mcp/metaToolkitBoost';
// ENG-3271: shadow-only risk classification of ads_boost_ig_post previews.
import { runMetaBoostTool, metaBoostToCampaignChanges, type MetaBoostDeps } from '../mcp/metaToolkitBoost';

const account = { platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 'x', granted_scopes: ['ads_management', 'ads_read'] } };
function makeDeps(shadowClassify?: MetaBoostDeps['shadowClassify'], ceiling: any = null) {
  const dispatch = jest.fn(async (_u: string, d: any) => ({ result: { success: true }, createdId: ({ CAMPAIGN: '1001', AD_SET: '2001', AD: '4001' } as any)[d.entity_type] }));
  const deps: MetaBoostDeps = {
    assertReady: async () => undefined,
    listAccounts: async () => [account] as any,
    readGraph: (async (_u: string, _a: string, path: string) => {
      if (path === 'act_123/instagram_accounts') return { data: [{ id: '555', username: 'shop' }] };
      if (path === 'act_123/promote_pages') return { data: [{ id: '777', name: 'Shop Page' }] };
      if (path === '555/media') return { data: [{ id: '9001', permalink: 'https://instagram.com/p/x' }] };
      throw new Error(path);
    }) as any,
    previewMoney: async (_u, _a, p) => ({ params: { daily_budget: Math.round(p.daily_budget * 100) }, currency: 'USD', confirmation: '' }),
    preview: (async (_u: string, entity: string, action: string, accountId: string, c?: string, s?: string, _a?: string, params?: any) => ({ awaitingUserConfirmation: true, metaWriteDispatch: { entity_type: entity, action, account_id: accountId, campaign_id: c, ad_set_id: s, params } })) as any,
    dispatch: dispatch as any,
    createCreative: (async () => ({ id: '3001' })) as any,
    readBack: (async (_u: string, _a: string, entity: string, id: string) => ({ id, status: 'PAUSED', ...(entity === 'AD_SET' ? { daily_budget: '2000' } : {}) })) as any,
    spendCeilingPolicy: () => ceiling,
    secret: () => 'test-secret', now: () => 1_800_000_000_000,
    consumedTokens: new Map(), tokenOutcomes: new Map(),
    ...(shadowClassify ? { shadowClassify } : {}),
  };
  return { deps, dispatch };
}
const args = { ig_account_id: '555', ig_media_id: '9001', page_id: '777', daily_budget: 20, countries: ['US'] };
const run = (a: any, deps: MetaBoostDeps) => runMetaBoostTool('ads_boost_ig_post', 'u1', '123', a, deps) as Promise<any>;

describe('ENG-3271 boost preview shadow risk', () => {
  it('maps a boost to budget_increase + targeting, reversible, audience not logged', () => {
    const c = metaBoostToCampaignChanges('u1', 'act_123', '9001', 2000);
    expect(c).toEqual([
      { orgId: 'u1', provider: 'meta_ads', objectId: '123:boost:9001', reversible: true, kind: 'budget_increase', field: 'daily_budget', value: 2000 },
      { orgId: 'u1', provider: 'meta_ads', objectId: '123:boost:9001', reversible: true, kind: 'targeting', field: 'targeting', value: null },
    ]);
  });

  it('classifies both changes on PREVIEW as high / reject (no standing auth) and leaves the response unchanged', async () => {
    const seen: any[] = [];
    const { deps, dispatch } = makeDeps((ch, cl) => { seen.push({ kind: ch.kind, value: ch.value, ...cl }); });
    const withShadow = await run(args, deps);
    const without = await run(args, makeDeps(() => undefined).deps);
    expect(withShadow).toEqual(without);
    expect(seen.map((s) => [s.kind, s.value, s.risk, s.decision])).toEqual([
      ['budget_increase', 2000, 'high', 'reject'],
      ['targeting', null, 'high', 'reject'],
    ]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('swallows a throwing or rejecting classifier', async () => {
    const a = await run(args, makeDeps(() => { throw new Error('boom'); }).deps);
    const b = await run(args, makeDeps(() => Promise.reject(new Error('boom'))).deps);
    expect(a.preview_token).toBeTruthy();
    expect(b.preview_token).toBeTruthy();
  });

  it('emits nothing on confirm or on a refused preview', async () => {
    const shadow = jest.fn();
    const { deps } = makeDeps(shadow);
    const p = await run(args, deps);
    shadow.mockClear();
    const done = await run({ ...args, confirm: true, preview_token: p.preview_token }, deps);
    expect(done.success).toBe(true);
    expect(shadow).not.toHaveBeenCalled();
    const refused = makeDeps(shadow, { maxDailyBudget: 1000 });
    await run(args, refused.deps).catch(() => undefined);
    expect(shadow).not.toHaveBeenCalled();
  });

  it('default emitter logs one campaign_change_risk_shadow line per change', async () => {
    const spy = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    await run(args, makeDeps().deps);
    const lines = spy.mock.calls.map((c) => JSON.parse(String(c[0]))).filter((l) => l.event === 'campaign_change_risk_shadow');
    expect(lines.map((l) => l.kind)).toEqual(['budget_increase', 'targeting']);
    expect(JSON.stringify(lines)).not.toContain('US');
    spy.mockRestore();
  });
});
