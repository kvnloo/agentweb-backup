/**
 * ENG-3344 (slice of ENG-2912) — cross-module guard contract for Zoma catalog, product,
 * product-set, feed, feed-rule and event-source mutations. Pure/mocked: no live Meta calls.
 *
 * Invariants pinned here across ALL guarded tools at once (eng2925/2926/2927 cover each
 * module's happy path one tool at a time):
 *  - no confirm  -> PREVIEW with a preview_token and zero Graph writes;
 *  - confirm with a missing, forged, or another tool's token -> PREVIEW_MISMATCH, zero writes;
 *  - a valid token writes exactly once; replaying it never writes again;
 *  - a write whose outcome is unknown is reported UNCONFIRMED, never success.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { runMetaCatalogWriteTool } from '../mcp/metaToolkitCatalogWrites';
import { runMetaCatalogFeedTool } from '../mcp/metaToolkitCatalogFeeds';
import { runMetaEventSourceTool } from '../mcp/metaToolkitEventSources';

const NOW = Date.parse('2026-12-11T12:00:00Z');
const notFound = () => Object.assign(new Error('not found'), { metaError: { code: 100, message: 'not found' } });

function harness(writeError?: Error) {
  const nodes: Record<string, any> = {
    act_111: { business: { id: '900' } },
    '900/owned_product_catalogs': { data: [{ id: '501', name: 'Main' }, { id: '502', name: 'Second' }] },
    '900/client_product_catalogs': { data: [] },
    '601': { id: '601', retailer_id: 'sku1', name: 'Shoe', product_catalog: { id: '501' } },
    '701': { id: '701', name: 'All shoes', filter: '{"brand":{"i_contains":"acme"}}', product_catalog: { id: '501' } },
    'act_111/adsets': { data: [] },
    '501/product_feeds': { data: [{ id: '71', name: 'Daily' }] },
    '502/product_feeds': { data: [] },
    '71/rules': { data: [{ id: '9001', attribute: 'price', rule_type: 'fallback_rule' }] },
    'act_111/adspixels': { data: [{ id: '41', name: 'Live', last_fired_time: '2026-12-11T10:00:00Z' }] },
    '501/external_event_sources': { data: [{ id: '41', name: 'Live' }] },
    '502/external_event_sources': { data: [] },
  };
  const writes: string[] = [];
  const deleted = new Set<string>();
  const readGraph = jest.fn(async (_u: string, _a: string, path: string) => {
    if (deleted.has(path) || nodes[path] === undefined) throw notFound();
    return nodes[path];
  });
  const writeGraph = jest.fn(async (_u: string, _a: string, method: 'POST' | 'DELETE', path: string, params: Record<string, string>) => {
    writes.push(`${method} ${path}`);
    if (writeError) throw writeError;
    if (params.external_event_sources) {
      const ids: string[] = JSON.parse(params.external_event_sources);
      const cur = nodes[path].data as any[];
      nodes[path] = { data: method === 'POST' ? [...cur, ...ids.map((id) => ({ id }))] : cur.filter((s) => !ids.includes(s.id)) };
      return { success: true };
    }
    if (method === 'DELETE') {
      deleted.add(path);
      for (const k of Object.keys(nodes)) if (Array.isArray(nodes[k]?.data)) nodes[k] = { data: nodes[k].data.filter((x: any) => x.id !== path) };
    }
    return { success: true };
  });
  const deps = { readGraph, writeGraph, secret: () => 'test-secret', now: () => NOW, consumedTokens: new Map(), tokenOutcomes: new Map(), shadowClassify: () => undefined };
  return { deps, writes };
}

type Run = (deps: any, args: Record<string, unknown>) => Promise<any>;
const GUARDED: Array<[string, Run, Record<string, unknown>]> = [
  ['meta_delete_product', (d, a) => runMetaCatalogWriteTool('meta_delete_product', 'u', '111', a, d), { product_id: '601' }],
  ['meta_product_set_delete', (d, a) => runMetaCatalogWriteTool('meta_product_set_delete', 'u', '111', a, d), { product_set_id: '701' }],
  ['meta_product_feed_delete', (d, a) => runMetaCatalogFeedTool('meta_product_feed_delete', 'u', '111', a, d), { catalog_id: '501', feed_id: '71' }],
  ['meta_feed_rule_delete', (d, a) => runMetaCatalogFeedTool('meta_feed_rule_delete', 'u', '111', a, d), { catalog_id: '501', feed_id: '71', rule_id: '9001' }],
  ['meta_event_source_connect', (d, a) => runMetaEventSourceTool('meta_event_source_connect', 'u', '111', a, d), { catalog_id: '502', pixel_id: '41' }],
  ['meta_event_source_disconnect', (d, a) => runMetaEventSourceTool('meta_event_source_disconnect', 'u', '111', a, d), { catalog_id: '501', pixel_id: '41' }],
];

describe('ENG-3344 Zoma catalog/feed/event-source guard contract', () => {
  it.each(GUARDED)('%s: no confirm returns PREVIEW and never writes', async (_n, run, args) => {
    const h = harness();
    const out = await run(h.deps, args);
    expect(out).toMatchObject({ status: 'PREVIEW' });
    expect(typeof out.preview_token).toBe('string');
    expect(h.writes).toEqual([]);
  });

  it.each(GUARDED)('%s: missing or forged token is PREVIEW_MISMATCH and never writes', async (_n, run, args) => {
    const h = harness();
    const preview = await run(h.deps, args);
    await expect(run(h.deps, { ...args, confirm: true })).resolves.toMatchObject({ status: 'PREVIEW_MISMATCH' });
    const forged = `${preview.preview_token.slice(0, -2)}${preview.preview_token.endsWith('AA') ? 'BB' : 'AA'}`;
    await expect(run(h.deps, { ...args, confirm: true, preview_token: forged })).resolves.toMatchObject({ status: 'PREVIEW_MISMATCH' });
    expect(h.writes).toEqual([]);
  });

  it.each(GUARDED)('%s: another tool\'s preview token is rejected', async (name, run, args) => {
    const h = harness();
    const [, otherRun, otherArgs] = GUARDED.find(([n]) => n !== name)!;
    const other = await otherRun(h.deps, otherArgs);
    await expect(run(h.deps, { ...args, confirm: true, preview_token: other.preview_token })).resolves.toMatchObject({ status: 'PREVIEW_MISMATCH' });
    expect(h.writes).toEqual([]);
  });

  it.each(GUARDED)('%s: a valid token writes once, is CONFIRMED by read-back, and replay never re-writes', async (_n, run, args) => {
    const h = harness();
    const preview = await run(h.deps, args);
    const done = await run(h.deps, { ...args, confirm: true, preview_token: preview.preview_token });
    expect(done).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(h.writes).toHaveLength(1);
    await run(h.deps, { ...args, confirm: true, preview_token: preview.preview_token }).catch(() => undefined);
    expect(h.writes).toHaveLength(1);
  });

  it.each(GUARDED)('%s: an outcome-unknown write failure is UNCONFIRMED, never success', async (_n, run, args) => {
    const h = harness(Object.assign(new Error('socket hang up'), { outcomeUnknown: true }));
    const preview = await run(h.deps, args);
    const out = await run(h.deps, { ...args, confirm: true, preview_token: preview.preview_token });
    expect(out.success).toBe(false);
    expect(out.verification).toBe('UNCONFIRMED');
    expect(h.writes).toHaveLength(1);
  });
});
