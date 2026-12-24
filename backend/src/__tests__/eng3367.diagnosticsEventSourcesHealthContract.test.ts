// ENG-3367 (ENG-2912.ai): pure/mockable contract for Zoma Meta diagnostics, event sources and health.
// No network: every Graph call is a jest mock. Asserts deterministic structured payloads, safe handling
// of empty/malformed/partial Meta responses, write guards (preview + token) and structured refusals
// for missing or invalid account/catalog/pixel ids.
jest.mock('../config/jwt', () => ({ getJwtSecret: () => 'test-secret' }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { executeActivityLogRead, explainMetaError, metaReadFailureResult } from '../mcp/metaToolkitDiagnostics';
import { runMetaEventSourceTool, type MetaEventSourceDeps } from '../mcp/metaToolkitEventSources';
import { runMetaHealthTool, summarizeAccountHealth, summarizeLearningPhase, summarizeOpportunityScore } from '../mcp/metaToolkitHealth';
import { runMetaCatalogTool } from '../mcp/metaToolkitCatalogs';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';

const NOW = Date.parse('2026-12-11T12:00:00Z');

// ---------------------------------------------------------------- diagnostics
describe('ENG-3367 diagnostics', () => {
  const creds = { accountId: 'act_123', accessToken: 'tok' };

  it('explains known, unknown and page-permission codes deterministically', () => {
    expect(explainMetaError({ code: '190' })).toEqual(explainMetaError({ code: '190' }));
    expect(explainMetaError({ code: '190' })).toMatchObject({ code: '190', known: true });
    expect(explainMetaError({ code: '999999' })).toMatchObject({ code: '999999', known: false });
    expect(explainMetaError({ code: '283' })).toMatchObject({ known: true, page_access: 'missing' });
    expect(explainMetaError({ code: '10', message: 'ad account denied' })).not.toHaveProperty('page_access');
  });

  it.each([[{}], [{ code: 'abc' }], [{ code: '1', extra: 1 }], [{ code: '1', message: 5 }], [undefined]])(
    'refuses malformed explainer args %j with a structured refusal', (args) => {
      expect(() => explainMetaError(args)).toThrow(MetaToolkitRefusal);
    });

  it('refuses an invalid account id before any Graph call', async () => {
    const graph = { get: jest.fn() };
    await expect(executeActivityLogRead({}, { accountId: 'act_abc', accessToken: 't' }, graph as any)).rejects.toBeInstanceOf(MetaToolkitRefusal);
    await expect(executeActivityLogRead({}, { accountId: '', accessToken: 't' }, graph as any)).rejects.toBeInstanceOf(MetaToolkitRefusal);
    expect(graph.get).not.toHaveBeenCalled();
  });

  it.each([[{ limit: 0 }], [{ limit: 101 }], [{ since: 'yesterday' }], [{ bogus: '1' }], [{ since: '2026-12-10', until: '2026-12-01' }]])(
    'refuses invalid activity-log args %j without calling Graph', async (args) => {
      const graph = { get: jest.fn() };
      await expect(executeActivityLogRead(args, creds, graph as any)).rejects.toBeInstanceOf(MetaToolkitRefusal);
      expect(graph.get).not.toHaveBeenCalled();
    });

  it('strips token-bearing paging URLs and passes empty pages through', async () => {
    const graph = { get: jest.fn().mockResolvedValue({ data: { data: [], paging: { cursors: { after: 'c' }, next: 'https://x?access_token=tok' } } }) };
    const out: any = await executeActivityLogRead({ limit: 5 }, creds, graph as any);
    expect(out).toEqual({ data: [], paging: { cursors: { after: 'c' }, has_next: true, has_previous: false } });
    expect(JSON.stringify(out)).not.toContain('tok');
    expect(graph.get.mock.calls[0][0]).toMatch(/\/act_123\/activities$/);
  });

  it('turns a Graph failure into a structured result instead of throwing', async () => {
    const err = Object.assign(new Error('boom'), { response: { status: 500, data: { error: { message: 'Service down', code: 2 } } } });
    const graph = { get: jest.fn().mockRejectedValue(err) };
    const out: any = await executeActivityLogRead({}, creds, graph as any);
    expect(out).toMatchObject({ success: false });
    expect(typeof out.message).toBe('string');
    expect(metaReadFailureResult({})).toMatchObject({ success: false });
  });
});

// ---------------------------------------------------------------- health
describe('ENG-3367 health', () => {
  it('summarizes account health deterministically, including malformed/empty payloads', () => {
    expect(summarizeAccountHealth({ id: 'act_1', currency: 'usd', account_status: 1, spend_cap: '10000', amount_spent: '9500' }))
      .toMatchObject({ can_deliver: true, account_status: 'ACTIVE', spend_cap: 100, amount_spent: 95, remaining: 5, currency: 'USD' });
    const empty = summarizeAccountHealth(undefined);
    expect(empty).toMatchObject({ account_id: '', can_deliver: false, spend_cap: null, amount_spent: null, remaining: null });
    expect(empty.account_status).toMatch(/^UNKNOWN_/);
    expect(summarizeAccountHealth({ account_status: 2, disable_reason: 3, spend_cap: 'NaN' }))
      .toMatchObject({ can_deliver: false, disable_reason: 'RISK_PAYMENT', spend_cap: null });
    expect(summarizeAccountHealth({ account_status: 9, currency: 'JPY', spend_cap: '500', amount_spent: '500' }).warnings.length).toBe(2);
  });

  it('learning-phase summary tolerates missing / partial rows', () => {
    const out: any = summarizeLearningPhase([null, {}, { id: 7, learning_stage_info: { status: 'learning', conversions: '3' } }] as any);
    expect(out.ad_sets.map((r: any) => r.learning_status)).toEqual(['UNKNOWN', 'UNKNOWN', 'LEARNING']);
    expect(out.ad_sets[2]).toMatchObject({ ad_set_id: '7', conversions_in_window: 3 });
    expect((summarizeLearningPhase(undefined as any) as any).ad_sets).toEqual([]);
  });

  it('opportunity score handles malformed edges and grouped scores', () => {
    expect(summarizeOpportunityScore('1', null, { data: 'oops' }, 50)).toMatchObject({ opportunity_score: null, recommendations: [] });
    const out = summarizeOpportunityScore('1', {}, { data: [{ opportunity_score: 72, recommendations: [{ type: 'X', object_ids: [5] }, 'junk'] }] }, 50);
    expect(out).toMatchObject({ opportunity_score: 72, recommendations: [{ type: 'X', object_ids: ['5'] }] });
  });

  it('runMetaHealthTool: invalid campaign_id / limit refuse before reading; Graph errors become refusals', async () => {
    const readAccountGraph = jest.fn();
    await expect(runMetaHealthTool('meta_learning_phase', 'u', '123', { campaign_id: 'x1' }, { readAccountGraph })).rejects.toBeInstanceOf(MetaToolkitRefusal);
    await expect(runMetaHealthTool('ads_get_opportunity_score', 'u', '123', { limit: 0 }, { readAccountGraph })).rejects.toBeInstanceOf(MetaToolkitRefusal);
    expect(readAccountGraph).not.toHaveBeenCalled();
    readAccountGraph.mockRejectedValue({ metaError: { message: 'Invalid OAuth' } });
    await expect(runMetaHealthTool('meta_account_health', 'u', '123', {}, { readAccountGraph })).rejects.toThrow(/Invalid OAuth/);
  });

  it('runMetaHealthTool: an empty adsets list returns an empty structured summary', async () => {
    const readAccountGraph = jest.fn().mockResolvedValue({ data: [] });
    const out: any = await runMetaHealthTool('meta_learning_phase', 'u', '123', {}, { readAccountGraph });
    expect(out).toMatchObject({ account_id: '123', ad_sets: [] });
    expect(JSON.parse(readAccountGraph.mock.calls[0][3].filtering)).toEqual([{ field: 'effective_status', operator: 'IN', value: ['ACTIVE'] }]);
  });
});

// ---------------------------------------------------------------- event sources
function esDeps(overrides: Record<string, any> = {}) {
  const nodes: Record<string, any> = {
    act_111: { business: { id: '900' } },
    '900/owned_product_catalogs': { data: [{ id: '501', name: 'Main' }] },
    '900/client_product_catalogs': { data: [] },
    'act_111/adspixels': { data: [{ id: '41', name: 'Live', last_fired_time: '2026-12-11T10:00:00Z' }, { id: '42', name: 'Stale', last_fired_time: '2026-12-01T10:00:00Z' }] },
    '501/external_event_sources': { data: [] },
    '501/diagnostics': { data: 'malformed' },
    '42/stats': { data: [] },
    ...overrides,
  };
  const readGraph = jest.fn(async (_u: string, _a: string, path: string) => {
    if (nodes[path] === undefined) throw Object.assign(new Error('not found'), { metaError: { code: 100, message: 'not found' } });
    return nodes[path];
  });
  const writeGraph = jest.fn(async (_u: string, _a: string, method: 'POST' | 'DELETE', path: string, params: Record<string, string>) => {
    const ids: string[] = JSON.parse(params.external_event_sources);
    const cur = nodes[path].data as any[];
    nodes[path] = { data: method === 'POST' ? [...cur, ...ids.map((id) => ({ id }))] : cur.filter((s) => !ids.includes(s.id)) };
    return { success: true };
  });
  const deps: MetaEventSourceDeps = { readGraph, writeGraph, secret: () => 's', now: () => NOW, consumedTokens: new Map(), tokenOutcomes: new Map(), shadowClassify: () => undefined };
  return { deps, nodes, writeGraph };
}
const run = (name: any, args: any, deps: MetaEventSourceDeps) => runMetaEventSourceTool(name, 'u1', '111', args, deps) as Promise<any>;

describe('ENG-3367 event sources', () => {
  it.each([['meta_event_source_get', { catalog_id: 'abc' }], ['meta_event_source_get', { catalog_id: '999' }], ['meta_event_source_get', {}],
    ['meta_event_source_get_health', { pixel_id: 'x' }], ['meta_event_source_get_health', { pixel_id: '77' }], ['meta_event_source_get', { catalog_id: '501', foo: 1 }]])(
    '%s refuses invalid ids/args %j with a structured refusal', async (name, args) => {
      const { deps, writeGraph } = esDeps();
      await expect(run(name, args, deps)).rejects.toBeInstanceOf(MetaToolkitRefusal);
      expect(writeGraph).not.toHaveBeenCalled();
    });

  it('refuses when the account has no business portfolio', async () => {
    const { deps } = esDeps({ act_111: {} });
    await expect(run('meta_event_source_get', { catalog_id: '501' }, deps)).rejects.toThrow(/Business portfolio/);
  });

  it('recommendations: malformed diagnostics are ignored; empty connections recommend the active pixel', async () => {
    const { deps } = esDeps();
    const out = await run('meta_event_source_get_recommendations', { catalog_id: '501' }, deps);
    expect(out.event_sources).toEqual([]);
    expect(out.recommendations).toEqual([expect.objectContaining({ type: 'NO_EVENT_SOURCE', severity: 'MUST_FIX', message: expect.stringContaining('41') })]);
  });

  it('health: business read failure keeps firing state and returns healthy=null', async () => {
    const { deps } = esDeps({ act_111: undefined });
    const out = await run('meta_event_source_get_health', { pixel_id: '42' }, deps);
    expect(out).toMatchObject({ pixel_id: '42', state: 'NOT_FIRING', events_last_24h: 0, connected_catalogs: null, healthy: null });
    expect(out.connected_catalogs_reason).toEqual(expect.any(String));
  });

  it('connect: preview first, no write without a matching token, confirmed by read-back', async () => {
    const { deps, writeGraph } = esDeps();
    const preview = await run('meta_event_source_connect', { catalog_id: '501', pixel_id: '41' }, deps);
    expect(preview.preview_token).toEqual(expect.any(String));
    expect(writeGraph).not.toHaveBeenCalled();
    const noToken = await run('meta_event_source_connect', { catalog_id: '501', pixel_id: '41', confirm: true }, deps);
    expect(noToken.status).toBe('PREVIEW_MISMATCH');
    const bad = await run('meta_event_source_connect', { catalog_id: '501', pixel_id: '41', confirm: true, preview_token: 'forged' }, deps);
    expect(bad.status).toBe('PREVIEW_MISMATCH');
    expect(writeGraph).not.toHaveBeenCalled();
    const ok = await run('meta_event_source_connect', { catalog_id: '501', pixel_id: '41', confirm: true, preview_token: preview.preview_token }, deps);
    expect(ok).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(writeGraph).toHaveBeenCalledTimes(1);
  });

  it('disconnect: preview token bound to the pixel cannot confirm a different pixel', async () => {
    const { deps, writeGraph } = esDeps({ '501/external_event_sources': { data: [{ id: '41' }, { id: '42' }] } });
    const preview = await run('meta_event_source_disconnect', { catalog_id: '501', pixel_id: '41' }, deps);
    const swapped = await run('meta_event_source_disconnect', { catalog_id: '501', pixel_id: '42', confirm: true, preview_token: preview.preview_token }, deps);
    expect(swapped.status).toBe('PREVIEW_MISMATCH');
    expect(writeGraph).not.toHaveBeenCalled();
  });

  it('connect: a definite Meta refusal is FAILED, an unknown outcome is UNCONFIRMED', async () => {
    for (const [err, expected] of [[{ metaError: { message: 'nope' }, message: 'nope' }, { status: 'FAILED', success: false }], [new Error('socket hang up'), { verification: 'UNCONFIRMED', success: false }]] as const) {
      const { deps } = esDeps();
      (deps as any).writeGraph = jest.fn().mockRejectedValue(err);
      const p = await run('meta_event_source_connect', { catalog_id: '501', pixel_id: '41' }, deps);
      const out = await run('meta_event_source_connect', { catalog_id: '501', pixel_id: '41', confirm: true, preview_token: p.preview_token }, deps);
      expect(out).toMatchObject(expected);
    }
  });
});

// ---------------------------------------------------------------- catalog diagnostics and dynamic ads health
describe('ENG-3367 catalog diagnostics and dynamic ads health', () => {
  const MUST_FIX = { type: 'IMAGE', severity: 'must_fix', title: 'Image missing' };
  const call = (name: 'meta_get_catalog_diagnostics' | 'meta_get_dynamic_ads_health', overrides: Record<string, any>) => {
    const nodes: Record<string, any> = {
      act_111: { business: { id: '900' } },
      '900/owned_product_catalogs': { data: [{ id: '501', name: 'Main', product_count: 3 }] },
      '900/client_product_catalogs': { data: [] },
      '501/product_sets': { data: [{ id: 's1' }] },
      '501/product_feeds': { data: [{ id: 'f1', name: 'Daily', latest_upload: { error_count: 0 } }] },
      '501/external_event_sources': { data: [{ id: '41' }] },
      '501/diagnostics': { data: [] },
      ...overrides,
    };
    return runMetaCatalogTool(name, 'u1', '111', { catalog_id: '501' }, { readGraph: async (_u, _a, path) => nodes[path] }) as Promise<any>;
  };
  const healthy = {
    account_id: '111', catalog_id: '501', ready: true, product_count: 3, product_set_count: 1, feed_count: 1,
    event_source_count: 1, feed_errors: [], must_fix_diagnostics: [], blocking_issues: [], warnings: [],
  };

  it.each([
    ['empty', [], [], healthy],
    ['partial', [{}], [{}], healthy],
    ['mixed with rows that are not objects', [null, 'x', MUST_FIX], [MUST_FIX],
      { ...healthy, must_fix_diagnostics: [MUST_FIX], warnings: ['1 must-fix diagnostic(s) reported by Meta.'] }],
  ])('diagnostics rows that are %s give an exact result from both tools', async (_case, data, diagnostics, health) => {
    const overrides = { '501/diagnostics': { data } };
    expect(await call('meta_get_catalog_diagnostics', overrides)).toEqual({ account_id: '111', catalog_id: '501', diagnostics });
    expect(await call('meta_get_dynamic_ads_health', overrides)).toEqual(health);
  });

  it.each([[undefined], [null], [{}], ['<html>'], [{ data: 'bad' }], [{ data: null }]])(
    'a diagnostics response of %j is refused, not reported as no problems', async (response) => {
      for (const name of ['meta_get_catalog_diagnostics', 'meta_get_dynamic_ads_health'] as const) {
        const result = call(name, { '501/diagnostics': response });
        await expect(result).rejects.toBeInstanceOf(MetaToolkitRefusal);
        await expect(result).rejects.toThrow('Could not read catalogs from Meta: Meta request failed.');
      }
    });

  it.each(['product_sets', 'product_feeds', 'external_event_sources'])(
    'health refuses when the %s response has no row list', async (edge) => {
      await expect(call('meta_get_dynamic_ads_health', { [`501/${edge}`]: { data: 'bad' } })).rejects.toBeInstanceOf(MetaToolkitRefusal);
    });
});
