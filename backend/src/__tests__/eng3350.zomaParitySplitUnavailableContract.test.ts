/**
 * ENG-3350 (child of ENG-2912): pure contract tests for the Meta parity matrix, the split ads
 * tools and the unavailable-tools refusals. No provider calls, no persistence.
 */
import { ZOMA_META_PARITY_MATRIX, summarizeParity, formatParitySummary } from '../mcp/zomaMetaParityMatrix';
import {
  ZOMA_SPLIT_ADS_TOOLS,
  splitAdsTool,
  resolveSplitAdsToolCall,
  splitAdsToolDefinition,
} from '../mcp/zomaSplitAdsTools';
import {
  ZOMA_UNAVAILABLE_TOOLS,
  isCatalogGatedTool,
  zomaUnavailableToolMessage,
  isZomaUnavailableRefusal,
  withoutUnavailableTools,
} from '../mcp/zomaUnavailableTools';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';

describe('ENG-3350 parity matrix contract', () => {
  it('has no duplicate Meta tool rows', () => {
    const names = ZOMA_META_PARITY_MATRIX.map((r) => r.metaTool);
    expect(new Set(names).size).toBe(names.length);
  });

  it('every row is covered with a tool, a gap with an ENG owner, or n/a with a reason', () => {
    for (const r of ZOMA_META_PARITY_MATRIX) {
      expect(['covered', 'gap', 'not_applicable']).toContain(r.status);
      expect(r.source).toMatch(/^ENG-\d+$/);
      if (r.status === 'covered') {
        expect(r.zoma?.tool).toMatch(/^[a-z][a-z0-9_]*$/);
      } else if (r.status === 'gap') {
        expect(r.owner).toMatch(/^ENG-\d+$/);
        expect(r.zoma).toBeUndefined();
      } else {
        expect((r.reason ?? '').trim().length).toBeGreaterThan(0);
        expect(r.zoma).toBeUndefined();
      }
    }
  });

  it('covered rows never point at a legacy multiplexed tool that is advertised split', () => {
    const legacy = new Set(ZOMA_SPLIT_ADS_TOOLS.map((t) => t.legacy));
    for (const r of ZOMA_META_PARITY_MATRIX) {
      if (r.status === 'covered') expect(legacy.has(r.zoma!.tool as any)).toBe(false);
    }
  });

  it('covered rows on a split tool name an action that tool owns', () => {
    for (const r of ZOMA_META_PARITY_MATRIX) {
      if (r.status !== 'covered' || !r.zoma?.action) continue;
      const split = splitAdsTool(r.zoma.tool);
      if (split) expect(split.actions).toContain(r.zoma.action);
    }
  });

  it('summary totals reconcile with the matrix', () => {
    const sums = summarizeParity();
    expect(sums.reduce((a, s) => a + s.total, 0)).toBe(ZOMA_META_PARITY_MATRIX.length);
    for (const s of sums) expect(s.covered + s.gap + s.not_applicable).toBe(s.total);
    expect(formatParitySummary()).toContain(`(of ${ZOMA_META_PARITY_MATRIX.length})`);
  });
});

describe('ENG-3350 split ads tools contract', () => {
  it('names are unique and resolvable', () => {
    const names = ZOMA_SPLIT_ADS_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(splitAdsTool(n)?.name).toBe(n);
  });

  it('each legacy tool splits into exactly one read, one write and one delete with disjoint actions', () => {
    const byLegacy = new Map<string, typeof ZOMA_SPLIT_ADS_TOOLS[number][]>();
    for (const t of ZOMA_SPLIT_ADS_TOOLS) byLegacy.set(t.legacy, [...(byLegacy.get(t.legacy) ?? []), t]);
    expect(byLegacy.size).toBe(3);
    for (const tools of byLegacy.values()) {
      expect(tools.map((t) => t.kind).sort()).toEqual(['delete', 'read', 'write']);
      const actions = tools.flatMap((t) => [...t.actions]);
      expect(new Set(actions).size).toBe(actions.length);
    }
  });

  it('every owned action resolves to its legacy tool deterministically', () => {
    for (const t of ZOMA_SPLIT_ADS_TOOLS) {
      for (const action of t.actions) {
        expect(resolveSplitAdsToolCall(t.name, { action })).toBe(t.legacy);
        expect(resolveSplitAdsToolCall(t.name, { action })).toBe(t.legacy);
      }
    }
  });

  it('non-split names pass through unchanged', () => {
    expect(resolveSplitAdsToolCall('ads_get_errors', { action: 'LIST' })).toBeNull();
    expect(resolveSplitAdsToolCall('', undefined)).toBeNull();
  });

  it('a foreign action is a structured refusal naming the owning tool', () => {
    let err: unknown;
    try { resolveSplitAdsToolCall('meta_ads_read', { action: 'DELETE' }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(MetaToolkitRefusal);
    expect((err as Error).message).toContain('meta_ads_delete');
    expect(() => resolveSplitAdsToolCall('google_ads_read', {})).toThrow(MetaToolkitRefusal);
  });

  it('read tools refuse truthy write-only args but accept explicit no-op values', () => {
    expect(() => resolveSplitAdsToolCall('zoma_audiences_read', { action: 'LIST', confirm: true })).toThrow(MetaToolkitRefusal);
    expect(resolveSplitAdsToolCall('zoma_audiences_read', { action: 'LIST', confirm: false, preview_token: '' })).toBe('zoma_custom_audiences');
  });

  it('definition derivation refuses a mismatched base and narrows the action enum', () => {
    const base = { name: 'call_google_ads_api', inputSchema: { type: 'object', properties: { action: { type: 'string' }, confirm: {}, customer_id: {} }, required: ['action', 'confirm'] } };
    expect(() => splitAdsToolDefinition(base, 'meta_ads_read', 'x')).toThrow();
    const def = splitAdsToolDefinition(base, 'google_ads_read', 'read');
    expect(def.inputSchema.properties.action.enum).toEqual(['LIST', 'SEARCH']);
    expect(def.inputSchema.properties.confirm).toBeUndefined();
    expect(def.inputSchema.required).toEqual(['action']);
    expect(base.inputSchema.properties.confirm).toBeDefined(); // base not mutated
  });
});

describe('ENG-3350 unavailable tools contract', () => {
  it('every unavailable tool returns an actionable refusal string, never throws', () => {
    for (const name of ZOMA_UNAVAILABLE_TOOLS) {
      let msg: string | null = null;
      expect(() => { msg = zomaUnavailableToolMessage(name); }).not.toThrow();
      expect(typeof msg).toBe('string');
      expect(msg!).toMatch(/not available in (this app|Zoma) yet/);
      expect(msg!).toMatch(/Nothing was (read or changed|searched)/);
      expect(isZomaUnavailableRefusal(msg!)).toBe(true);
    }
  });

  it('catalog tools open when catalogs are enabled; ad library and feed rule delete never do', () => {
    for (const name of ZOMA_UNAVAILABLE_TOOLS) {
      const open = zomaUnavailableToolMessage(name, true) === null;
      expect(open).toBe(isCatalogGatedTool(name) && name !== 'meta_feed_rule_delete');
    }
    expect(zomaUnavailableToolMessage('ads_library_search', true)).not.toBeNull();
  });

  it('available tools and junk input yield null without throwing', () => {
    for (const n of ['meta_ads_read', 'meta_event_source_get_health', '', 'unknown_tool']) {
      expect(zomaUnavailableToolMessage(n)).toBeNull();
    }
    expect(isZomaUnavailableRefusal('')).toBe(false);
  });

  it('refusal detection is exact, not substring', () => {
    const msg = zomaUnavailableToolMessage('meta_list_catalogs')!;
    expect(isZomaUnavailableRefusal(`${msg} extra`)).toBe(false);
  });

  it('split ads tools are never unavailable, and filtering keeps order', () => {
    for (const t of ZOMA_SPLIT_ADS_TOOLS) expect(ZOMA_UNAVAILABLE_TOOLS.has(t.name)).toBe(false);
    const tools = [{ name: 'meta_ads_read' }, { name: 'meta_list_catalogs' }, { name: 'ads_library_search' }, { name: 'ads_get_errors' }];
    expect(withoutUnavailableTools(tools).map((t) => t.name)).toEqual(['meta_ads_read', 'ads_get_errors']);
    expect(withoutUnavailableTools(tools, true).map((t) => t.name)).toEqual(['meta_ads_read', 'meta_list_catalogs', 'ads_get_errors']);
  });
});
