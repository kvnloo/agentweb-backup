import { runMetaCatalogTool, CATALOG_PATH_RE, META_CATALOG_TOOL_DEFINITIONS, META_CATALOG_TOOL_NAMES } from '../mcp/metaToolkitCatalogs';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';

function deps(overrides: Record<string, any> = {}) {
  const calls: Array<{ path: string; params: Record<string, string> }> = [];
  const responses: Record<string, any> = {
    act_111: { business: { id: '900' } },
    '900/owned_product_catalogs': { data: [{ id: '501', name: 'Main', product_count: 3 }, { id: '503', name: 'Empty', product_count: 0 }] },
    '900/client_product_catalogs': { data: [{ id: '502', name: 'NoSets', product_count: 9 }] },
    '501/product_sets': { data: [{ id: 's1', name: 'All' }] },
    '502/product_sets': { data: [] },
    '501/product_feeds': { data: [{ id: 'f1', name: 'Daily', latest_upload: { error_count: 2 } }, { id: 'f2', latest_upload: { error_count: 0 } }] },
    '501/external_event_sources': { data: [{ id: 'px1', name: 'Pixel' }] },
    '501/diagnostics': { data: [{ type: 'X', severity: 'MUST_FIX' }, { type: 'Y', severity: 'OPPORTUNITY' }] },
    ...overrides,
  };
  const readGraph = jest.fn(async (_u: string, _a: string, path: string, params: Record<string, string>) => {
    calls.push({ path, params });
    if (!(path in responses)) throw new Error(`unexpected ${path}`);
    return responses[path];
  });
  return { d: { readGraph }, calls };
}

describe('ENG-2924 meta catalog health reads', () => {
  it('registers all four tools read-only with closed schemas', () => {
    for (const n of ['meta_list_dpa_eligible_catalogs', 'meta_get_catalog_diagnostics', 'meta_get_dynamic_ads_health', 'meta_get_catalog_data_sources']) {
      expect(META_CATALOG_TOOL_NAMES).toContain(n);
      const def: any = META_CATALOG_TOOL_DEFINITIONS.find((x) => x.name === n);
      expect(def.inputSchema.additionalProperties).toBe(false);
      expect(def.description).toMatch(/^Read-only/);
    }
    expect(CATALOG_PATH_RE.test('501/diagnostics')).toBe(true);
    expect(CATALOG_PATH_RE.test('501/external_event_sources')).toBe(true);
    expect(CATALOG_PATH_RE.test('501/batch')).toBe(false);
  });

  it('splits catalogs into DPA-eligible and ineligible with reasons', async () => {
    const { d, calls } = deps();
    const out: any = await runMetaCatalogTool('meta_list_dpa_eligible_catalogs', 'u', '111', {}, d);
    expect(out.eligible.map((c: any) => c.catalog_id)).toEqual(['501']);
    expect(out.ineligible.map((c: any) => [c.catalog_id, c.reason])).toEqual([
      ['503', 'Catalog has no products.'],
      ['502', expect.stringMatching(/no product set/)],
    ]);
    expect(calls.map((c) => c.path)).not.toContain('503/product_sets');
  });

  it('reads diagnostics and data sources only for an owned catalog', async () => {
    const { d, calls } = deps();
    const diag: any = await runMetaCatalogTool('meta_get_catalog_diagnostics', 'u', '111', { catalog_id: '501' }, d);
    expect(diag.diagnostics).toHaveLength(2);
    const src: any = await runMetaCatalogTool('meta_get_catalog_data_sources', 'u', '111', { catalog_id: '501' }, d);
    expect(src.product_feeds).toHaveLength(2);
    expect(src.event_sources[0].id).toBe('px1');
    await expect(runMetaCatalogTool('meta_get_catalog_diagnostics', 'u', '111', { catalog_id: '777' }, d)).rejects.toThrow(MetaToolkitRefusal);
    await expect(runMetaCatalogTool('meta_get_dynamic_ads_health', 'u', '111', { catalog_id: '1/../me' }, d)).rejects.toThrow(/numeric/);
    expect(calls.some((c) => c.path.startsWith('777/'))).toBe(false);
  });

  it('summarizes dynamic-ads health with blocking issues and warnings', async () => {
    const { d } = deps();
    const ok: any = await runMetaCatalogTool('meta_get_dynamic_ads_health', 'u', '111', { catalog_id: '501' }, d);
    expect(ok.ready).toBe(true);
    expect(ok.feed_errors).toEqual([{ feed_id: 'f1', name: 'Daily', error_count: 2 }]);
    expect(ok.must_fix_diagnostics).toHaveLength(1);
    expect(ok.warnings).toHaveLength(2);

    const { d: d2 } = deps({ '502/product_feeds': { data: [] }, '502/external_event_sources': { data: [] }, '502/diagnostics': { data: [] } });
    const bad: any = await runMetaCatalogTool('meta_get_dynamic_ads_health', 'u', '111', { catalog_id: '502' }, d2);
    expect(bad.ready).toBe(false);
    expect(bad.blocking_issues).toEqual(['Catalog has no product set.']);
    expect(bad.warnings[0]).toMatch(/event source/);
  });
});

describe('ENG-3765 catalog reads past the first page', () => {
  /** Edges of catalog 501 served in pages of the asked size; `emptyNext` adds the link to an empty page that Meta sends. */
  const paged = (edges: Record<string, any[]>, emptyNext = false) => {
    const { d } = deps();
    return {
      readGraph: async (u: string, a: string, path: string, params: Record<string, string>) => {
        const rows = edges[path];
        if (!rows) return d.readGraph(u, a, path, params);
        const from = Number(params.after ?? 0);
        const to = from + Number(params.limit);
        const next = to < rows.length || (emptyNext && from < rows.length);
        return { data: rows.slice(from, to), paging: next ? { cursors: { after: String(to) }, next: `https://graph.facebook.com/x?after=${to}` } : {} };
      },
    };
  };
  const rows = (n: number, row: (i: number) => any = (i) => ({ id: String(i) })) => Array.from({ length: n }, (_, i) => row(i));
  const run = (name: any, d: any, args: any = {}) => runMetaCatalogTool(name, 'u', '111', { catalog_id: '501', ...args }, d) as Promise<any>;

  it('diagnostics say when there are more issues than were returned', async () => {
    const d = paged({ '501/diagnostics': rows(40) });
    const cut = await run('meta_get_catalog_diagnostics', d);
    expect(cut.diagnostics).toHaveLength(25);
    expect(cut).toMatchObject({ truncated: true, note: 'Only the first 25 rows were read.' });
    const all = await run('meta_get_catalog_diagnostics', d, { limit: 40 });
    expect(all.diagnostics).toHaveLength(40);
    expect(all).not.toHaveProperty('truncated');
    expect(await run('meta_get_catalog_diagnostics', paged({ '501/diagnostics': rows(3) }, true))).not.toHaveProperty('truncated');
  });

  it('health counts every page and finds a failed feed and a must-fix issue past the first 100', async () => {
    const out = await run('meta_get_dynamic_ads_health', paged({
      '501/product_sets': rows(140),
      '501/product_feeds': rows(130, (i) => ({ id: `f${i}`, name: `Feed ${i}`, latest_upload: { error_count: i === 120 ? 7 : 0 } })),
      '501/external_event_sources': rows(101),
      '501/diagnostics': rows(110, (i) => ({ type: 'T', severity: i === 105 ? 'MUST_FIX' : 'OPPORTUNITY' })),
    }));
    expect(out).toMatchObject({
      ready: true, product_set_count: 140, feed_count: 130, event_source_count: 101,
      feed_errors: [{ feed_id: 'f120', name: 'Feed 120', error_count: 7 }], must_fix_diagnostics: [{ type: 'T', severity: 'MUST_FIX' }],
    });
    expect(out).not.toHaveProperty('truncated');
  });

  it('data sources return every feed, and a list that cannot be read to the end is named', async () => {
    const out = await run('meta_get_catalog_data_sources', paged({ '501/product_feeds': rows(130), '501/external_event_sources': rows(2) }, true));
    expect(out.product_feeds).toHaveLength(130);
    expect(out).not.toHaveProperty('truncated');
    // A next link without a cursor: the rest cannot be asked for.
    const { d } = deps({ '501/product_feeds': { data: rows(100), paging: { next: 'https://graph.facebook.com/x' } } });
    expect(await run('meta_get_catalog_data_sources', d)).toMatchObject({
      truncated: true, note: 'Not everything was read, so counts can be too low: product_feeds (first 100).',
    });
  });
});
