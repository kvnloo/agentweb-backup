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

import { isMetaCatalogWrite, runMetaCatalogWriteTool } from '../mcp/metaToolkitCatalogWrites';
import { isMetaCatalogFeedWrite, runMetaCatalogFeedTool } from '../mcp/metaToolkitCatalogFeeds';
import { isMetaEventSourceWrite, runMetaEventSourceTool } from '../mcp/metaToolkitEventSources';
import { getMetaToolkitManifest } from '../mcp/metaToolkitManifest';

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
    '502/product_sets': { data: [] },
    'act_111/campaigns': { data: [] },
    '71/uploads': { data: [] },
    '71/rules': { data: [{ id: '9001', attribute: 'price', rule_type: 'fallback_rule' }] },
    'act_111/adspixels': { data: [{ id: '41', name: 'Live', last_fired_time: '2026-12-11T10:00:00Z' }] },
    '501/external_event_sources': { data: [{ id: '41', name: 'Live' }] },
    '502/external_event_sources': { data: [] },
  };
  const writes: string[] = [];
  const deleted = new Set<string>();
  let nextId = 8000;
  const readGraph = jest.fn(async (_u: string, _a: string, path: string) => {
    if (deleted.has(path) || nodes[path] === undefined) throw notFound();
    return nodes[path];
  });
  const writeGraph = jest.fn(async (_u: string, _a: string, method: 'POST' | 'DELETE', path: string, params: Record<string, string>) => {
    writes.push(`${method} ${path}`);
    if (writeError) throw writeError;
    if (path === '41/events') return { events_received: 1 }; // a test event has no node to read back
    if (params.external_event_sources) {
      const ids: string[] = JSON.parse(params.external_event_sources);
      const cur = nodes[path].data as any[];
      nodes[path] = { data: method === 'POST' ? [...cur, ...ids.map((id) => ({ id }))] : cur.filter((s) => !ids.includes(s.id)) };
      return { success: true };
    }
    if (method === 'DELETE') {
      deleted.add(path);
      for (const k of Object.keys(nodes)) if (Array.isArray(nodes[k]?.data)) nodes[k] = { data: nodes[k].data.filter((x: any) => x.id !== path) };
      return { success: true };
    }
    const [node, edge] = path.split('/');
    if (edge) { // create under a parent: on the parent's edge, and readable by its own id
      const row = { id: String((nextId += 1)), ...params, ...(params.schedule ? { schedule: JSON.parse(params.schedule) } : {}), product_catalog: { id: node } };
      nodes[path] = { data: [...(nodes[path]?.data ?? []), row] };
      nodes[row.id] = row;
      return { id: row.id };
    }
    if (nodes[node]) nodes[node] = { ...nodes[node], ...params };
    for (const k of Object.keys(nodes)) if (Array.isArray(nodes[k]?.data)) nodes[k] = { data: nodes[k].data.map((x: any) => (x.id === node ? { ...x, ...params } : x)) };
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
  ['meta_product_create', (d, a) => runMetaCatalogWriteTool('meta_product_create', 'u', '111', a, d), { catalog_id: '501', retailer_id: 'sku9', name: 'Boot', price: 1299, currency: 'USD', url: 'https://x.test/boot', image_url: 'https://x.test/boot.png' }],
  ['meta_update_product', (d, a) => runMetaCatalogWriteTool('meta_update_product', 'u', '111', a, d), { product_id: '601', name: 'Shoe v2' }],
  ['meta_product_set_create', (d, a) => runMetaCatalogWriteTool('meta_product_set_create', 'u', '111', a, d), { catalog_id: '501', name: 'Hero', filter: { retailer_id: { is_any: ['sku1'] } } }],
  ['meta_product_set_update', (d, a) => runMetaCatalogWriteTool('meta_product_set_update', 'u', '111', a, d), { product_set_id: '701', name: 'Renamed' }],
  ['meta_catalog_create', (d, a) => runMetaCatalogFeedTool('meta_catalog_create', 'u', '111', a, d), { name: 'New shop' }],
  ['meta_catalog_update', (d, a) => runMetaCatalogFeedTool('meta_catalog_update', 'u', '111', a, d), { catalog_id: '501', name: 'Main 2' }],
  ['meta_product_feed_create', (d, a) => runMetaCatalogFeedTool('meta_product_feed_create', 'u', '111', a, d), { catalog_id: '501', name: 'Hourly', url: 'https://x.test/f.csv?token=s3cret', interval: 'HOURLY' }],
  ['meta_product_feed_update', (d, a) => runMetaCatalogFeedTool('meta_product_feed_update', 'u', '111', a, d), { catalog_id: '501', feed_id: '71', name: 'Nightly' }],
  ['meta_feed_upload_create', (d, a) => runMetaCatalogFeedTool('meta_feed_upload_create', 'u', '111', a, d), { catalog_id: '501', feed_id: '71', url: 'https://x.test/f.csv?token=s3cret' }],
  ['meta_feed_rule_create', (d, a) => runMetaCatalogFeedTool('meta_feed_rule_create', 'u', '111', a, d), { catalog_id: '501', feed_id: '71', attribute: 'brand', rule_type: 'fallback_rule', params: { value: 'Acme' } }],
  ['meta_catalog_delete', (d, a) => runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', a, d), { catalog_id: '502' }],
  ['meta_event_source_connect', (d, a) => runMetaEventSourceTool('meta_event_source_connect', 'u', '111', a, d), { catalog_id: '502', pixel_id: '41' }],
  ['meta_event_source_disconnect', (d, a) => runMetaEventSourceTool('meta_event_source_disconnect', 'u', '111', a, d), { catalog_id: '501', pixel_id: '41' }],
  ['meta_send_test_event', (d, a) => runMetaEventSourceTool('meta_send_test_event', 'u', '111', a, d), { pixel_id: '41', test_event_code: 'TEST123', event_name: 'Lead', action_source: 'system_generated', user_data: { email: 'a@x.test' } }],
];

describe('ENG-3344 Zoma catalog/feed/event-source guard contract', () => {
  it('covers every catalog tool that changes something, and each takes confirm + preview_token', () => {
    const writes = getMetaToolkitManifest().filter((t: any) => isMetaCatalogWrite(t.name) || isMetaCatalogFeedWrite(t.name) || isMetaEventSourceWrite(t.name));
    expect(GUARDED.map(([n]) => n).sort()).toEqual(writes.map((t: any) => t.name).sort());
    expect(writes).toHaveLength(18);
    for (const t of writes as any[]) expect(Object.keys(t.inputSchema.properties)).toEqual(expect.arrayContaining(['confirm', 'preview_token']));
  });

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
