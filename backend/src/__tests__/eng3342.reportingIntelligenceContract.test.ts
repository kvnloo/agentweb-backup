/**
 * ENG-3342 (ENG-2912.k) — Zoma reporting-intelligence read tools contract tests.
 * Complements eng3030 (opportunity score), eng3156 (industry benchmark) with the gaps in
 * the ENG-3342 contract:
 *  1. complete AND partial/empty Meta responses normalize without throwing
 *     (opportunity score, learning phase, account health, industry benchmark);
 *  2. malformed upstream payloads give deterministic fallback shapes, never a TypeError;
 *  3. the read tools need no write-guard token, run on a tools:read `aw_` key, are never
 *     write-metered, and are refused without a tools scope;
 *  4. no live network: global fetch is never touched.
 * There is no separate anomaly read tool on main; anomaly signals surface through
 * meta_account_health warnings, which are covered here.
 */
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

import {
  runMetaHealthTool,
  summarizeAccountHealth,
  summarizeLearningPhase,
  summarizeOpportunityScore,
} from '../mcp/metaToolkitHealth';
import { BENCHMARK_NA, runZomaIndustryBenchmark } from '../mcp/zomaIndustryBenchmark';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { handleMetaToolkitCall, MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import type { ZomaAdsReport } from '../mcp/zomaAdsReport';

let fetchSpy: jest.SpyInstance | undefined;
beforeEach(() => {
  if (typeof (globalThis as any).fetch === 'function') {
    fetchSpy = jest.spyOn(globalThis as any, 'fetch').mockImplementation(() => { throw new Error('live network call attempted'); });
  }
});
afterEach(() => {
  if (fetchSpy) expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy?.mockRestore();
});

const MALFORMED: Array<[string, any]> = [
  ['undefined', undefined],
  ['null', null],
  ['a string', 'oops'],
  ['a number', 42],
  ['an array', [1, 2]],
  ['data not an array', { data: 'nope' }],
  ['data of junk', { data: [null, 7, 'x', [], {}] }],
];

describe('ENG-3342 opportunity score: complete, partial and malformed responses', () => {
  it.each(MALFORMED)('edge = %s → empty, deterministic shape, no throw', (_l, edge) => {
    const a = summarizeOpportunityScore('9', undefined, edge, 50);
    const b = summarizeOpportunityScore('9', undefined, edge, 50);
    expect(a).toEqual(b);
    expect(a.account_id).toBe('9');
    expect(a.opportunity_score).toBeNull();
    expect(Array.isArray(a.recommendations)).toBe(true);
    expect(a.summary.returned).toBe(a.recommendations.length);
    for (const r of a.recommendations) expect(r).toEqual({ type: 'UNKNOWN', object_ids: [], opportunity_score_lift: null });
  });

  it('a score-only account with no recommendations is complete, not truncated, no note', () => {
    const r = summarizeOpportunityScore('9', { opportunity_score: '88' }, { data: [] }, 50);
    expect(r).toEqual({ account_id: '9', opportunity_score: 88, recommendations: [], summary: { returned: 0 } });
  });

  it('missing nested recommendation_content fields are dropped, not crashed on', () => {
    const r = summarizeOpportunityScore('9', {}, { data: [{ recommendations: [{ type: 'X', recommendation_content: null, object_ids: [null] }] }] }, 50);
    expect(r.recommendations).toEqual([{ type: 'X', object_ids: ['null'], opportunity_score_lift: null }]);
  });

  it('the runner with empty Graph answers refuses instead of reporting no score (ENG-3608)', async () => {
    const readAccountGraph = jest.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(null);
    await expect(runMetaHealthTool('ads_get_opportunity_score', 'u', '9', {}, { readAccountGraph })).rejects.toBeInstanceOf(MetaToolkitRefusal);
  });
});

describe('ENG-3342 learning phase: complete, partial and malformed responses', () => {
  it('normalizes all three Meta statuses and counts them', () => {
    const r = summarizeLearningPhase([
      { id: 1, name: 'a', learning_stage_info: { status: 'learning' } },
      { id: '2', learning_stage_info: { status: 'SUCCESS' } },
      { id: '3', learning_stage_info: { status: 'FAIL' } },
    ]);
    expect(r.ad_sets.map((x: any) => [x.ad_set_id, x.learning_status])).toEqual([['1', 'LEARNING'], ['2', 'SUCCESS'], ['3', 'FAIL']]);
    expect(r.summary).toEqual({ total: 3, learning: 1, success: 1, learning_limited: 1, unknown: 0 });
  });

  it('missing learning_stage_info, junk rows and a null list fall back to UNKNOWN without a TypeError', () => {
    expect(() => summarizeLearningPhase(null as any)).not.toThrow();
    expect(summarizeLearningPhase(null as any).summary).toMatchObject({ total: 0, unknown: 0 });
    const r = summarizeLearningPhase([null, 5, {}, { id: '9', learning_stage_info: 'x' }, { learning_stage_info: { status: 'WEIRD' } }]);
    expect(r.summary).toMatchObject({ total: 5, unknown: 5, learning: 0 });
    for (const row of r.ad_sets as any[]) expect(row.learning_status).toBe('UNKNOWN');
    expect(summarizeLearningPhase([null, {}])).toEqual(summarizeLearningPhase([null, {}]));
  });

  it.each(MALFORMED)('runner with adsets edge = %s → every listed row is counted; without a list it is a refusal (ENG-3608)', async (_l, edge: any) => {
    const readAccountGraph = jest.fn().mockResolvedValue(edge);
    const run = runMetaHealthTool('meta_learning_phase', 'u', '9', {}, { readAccountGraph });
    if (Array.isArray(edge?.data)) await expect(run).resolves.toMatchObject({ account_id: '9', summary: { total: edge.data.length } });
    else await expect(run).rejects.toBeInstanceOf(MetaToolkitRefusal);
  });

  it('a Graph failure is a structured MetaToolkitRefusal, not a raw error', async () => {
    const readAccountGraph = jest.fn().mockRejectedValue(new TypeError("Cannot read properties of undefined (reading 'data')"));
    await expect(runMetaHealthTool('meta_learning_phase', 'u', '9', {}, { readAccountGraph })).rejects.toBeInstanceOf(MetaToolkitRefusal);
  });
});

describe('ENG-3342 account health (anomaly warnings): complete, partial and malformed', () => {
  it('a disabled account over its spend cap carries both warnings', () => {
    const r = summarizeAccountHealth({ id: 'act_1', currency: 'USD', account_status: 2, disable_reason: 1, spend_cap: '10000', amount_spent: '12000' });
    expect(r.can_deliver).toBe(false);
    expect(r.spend_cap).toBe(100);
    expect(r.warnings.length).toBe(2);
  });

  it.each(MALFORMED)('raw = %s → deterministic fallback shape, no throw', (_l, raw) => {
    const r = summarizeAccountHealth(raw);
    expect(r).toEqual(summarizeAccountHealth(raw));
    expect(r.spend_cap).toBeNull();
    expect(r.amount_spent).toBeNull();
    expect(r.remaining).toBeNull();
    expect(typeof r.account_status).toBe('string');
    expect(Array.isArray(r.warnings)).toBe(true);
  });

  it('non-numeric money fields are null, never NaN', () => {
    const r = summarizeAccountHealth({ account_status: 1, currency: 'USD', spend_cap: 'abc', amount_spent: {} });
    expect(r.spend_cap).toBeNull();
    expect(r.amount_spent).toBeNull();
    expect(JSON.stringify(r)).not.toMatch(/NaN/);
  });
});

describe('ENG-3342 industry benchmark: partial/empty report', () => {
  const account: any = { config: { access_token: 'tok' } };
  const report = (over: Partial<ZomaAdsReport>): ZomaAdsReport => ({
    account_id: '123', level: 'account', date_range: { preset: 'last_30d' }, conversion_event: null, rows: [],
    totals: { spend: 0, impressions: 0, clicks: 0, ctr: null, cpc: null, conversions: 0, conversion_value: 0, roas: null },
    summary: '', ...over,
  });

  it('an empty report with no conversion event and no classified industry is N/A with notes, not a throw', async () => {
    const r = await runZomaIndustryBenchmark(account, '123', 'u', {}, {
      runReport: jest.fn(async () => report({})),
      classifyIndustry: jest.fn(async () => ({ industry: null, basis: null })),
    });
    expect(r.industry).toBeNull();
    expect(r.customer.cpa).toBeNull();
    expect(r.customer.currency).toBeNull();
    expect(r.industry_benchmark).toBe(BENCHMARK_NA);
    expect(r.comparison).toBeNull();
    expect(r.industry_note).toMatch(/could not be determined/);
    expect(typeof r.summary).toBe('string');
  });

  it('a non-USD account is never compared against a USD benchmark', async () => {
    const r = await runZomaIndustryBenchmark(account, '123', 'u', { industry: 'real_estate', kpi: 'lead' }, {
      runReport: jest.fn(async () => report({ currency: 'EUR', conversion_event: 'lead', totals: { spend: 100, impressions: 1, clicks: 1, ctr: null, cpc: null, conversions: 4, conversion_value: 0, roas: null } })),
      classifyIndustry: jest.fn(),
    });
    expect(r.customer.cpa).toBe(25);
    expect(r.comparison).toBeNull();
    expect(r.comparison_note).toMatch(/EUR/);
  });

  it('bad args are refused before any report read', async () => {
    const runReport = jest.fn();
    await expect(runZomaIndustryBenchmark(account, '123', 'u', { industry: 'casinos' }, { runReport, classifyIndustry: jest.fn() }))
      .rejects.toBeInstanceOf(MetaToolkitRefusal);
    expect(runReport).not.toHaveBeenCalled();
  });
});

describe('ENG-3342 gateway: read tools need no write token, honour aw_ read scope', () => {
  const NOW = Date.parse('2026-12-10T00:00:00Z');
  const acct = (id: string) => ({ platform: 'meta', account_id: id, config: { account_type: 'ad_account', ad_account_id: id, access_token: 'tok', token_expires_at: NOW + 86_400_000 } });
  function makeDeps(scopes: string[]) {
    const raw = {
      validateApiKey: jest.fn().mockResolvedValue({ userId: 'user-1', keyId: 'k', scopes }),
      validateOAuthToken: jest.fn().mockResolvedValue(null),
      listAccounts: jest.fn().mockResolvedValue([acct('111')]),
      execute: jest.fn(),
      recordUsage: jest.fn().mockResolvedValue(true),
      recordWrite: jest.fn().mockResolvedValue(undefined),
      now: () => NOW,
      rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
      runHealthTool: jest.fn().mockResolvedValue({ ok: true }),
      runIndustryBenchmark: jest.fn().mockResolvedValue({ ok: true }),
      unavailableToolMessage: () => null,
      reportBillableCall: jest.fn().mockResolvedValue(undefined),
    };
    return { raw, deps: raw as unknown as MetaToolkitGatewayDeps };
  }
  const runner = (raw: ReturnType<typeof makeDeps>['raw'], tool: string) => (tool === 'zoma_industry_benchmark' ? raw.runIndustryBenchmark : raw.runHealthTool);

  it.each(['meta_learning_phase', 'meta_account_health', 'ads_get_opportunity_score', 'zoma_industry_benchmark'])(
    '%s runs on a tools:read key with no confirm token, never write-metered',
    async (tool) => {
      const { raw, deps } = makeDeps(['tools:read']);
      const res = await handleMetaToolkitCall({ authorization: 'Bearer aw_x', toolName: tool, args: {} }, deps);
      expect(res).toMatchObject({ ok: true });
      expect(runner(raw, tool)).toHaveBeenCalledTimes(1);
      expect(raw.recordWrite).not.toHaveBeenCalled();
      expect(raw.execute).not.toHaveBeenCalled();
    },
  );

  it.each(['meta_learning_phase', 'meta_account_health', 'ads_get_opportunity_score', 'zoma_industry_benchmark'])(
    '%s is 403 for a key without a tools scope, before any read',
    async (tool) => {
      const { raw, deps } = makeDeps(['email:read']);
      await expect(handleMetaToolkitCall({ authorization: 'Bearer aw_x', toolName: tool, args: {} }, deps)).rejects.toMatchObject({ status: 403 });
      expect(runner(raw, tool)).not.toHaveBeenCalled();
    },
  );
});
