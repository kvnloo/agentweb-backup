// ENG-3365: contract tests for the gaps left by ENG-2925/2926 — catalog delete, product update/delete,
// product set delete, feed update, upload-session verdicts, and fail-closed deletes. Mocked Graph only.
import { runMetaCatalogWriteTool, MetaCatalogWriteDeps } from '../mcp/metaToolkitCatalogWrites';
import { runMetaCatalogFeedTool, MetaCatalogFeedDeps } from '../mcp/metaToolkitCatalogFeeds';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';

const NOW = Date.parse('2026-12-11T12:00:00Z');
const notFound = () => Object.assign(new Error('not found'), { metaError: { code: 100, message: 'not found' } });

function feedGraph() {
  const nodes: Record<string, any> = {
    act_111: { business: { id: '900' } },
    '900/owned_product_catalogs': { data: [{ id: '501', name: 'Main', product_count: 4 }] },
    '900/client_product_catalogs': { data: [{ id: '601', name: 'Shared' }] },
    '501/product_feeds': { data: [{ id: '71', name: 'Daily', product_count: 10 }] },
    '501/product_sets': { data: [{ id: '701', name: 'Hero' }] },
    'act_111/campaigns': { data: [] },
    'act_111/adsets': { data: [] },
    '71/uploads': { data: [] },
    '71/rules': { data: [{ id: '9001', attribute: 'price', rule_type: 'fallback_rule' }] },
  };
  let seq = 0;
  const writes: Array<{ method: string; path: string; params: Record<string, string> }> = [];
  const readGraph = jest.fn(async (_u: string, _a: string, path: string) => {
    const r = nodes[path];
    if (r === undefined) throw notFound();
    return r;
  });
  const writeGraph = jest.fn(async (_u: string, _a: string, method: 'POST' | 'DELETE', path: string, params: Record<string, string>) => {
    writes.push({ method, path, params });
    const id = String(5000 + ++seq);
    if (method === 'DELETE') {
      for (const k of Object.keys(nodes)) if (Array.isArray(nodes[k]?.data)) nodes[k] = { data: nodes[k].data.filter((x: any) => x.id !== path) };
      return { success: true };
    }
    const [node, edge] = path.split('/');
    if (!edge) {
      for (const k of Object.keys(nodes)) if (Array.isArray(nodes[k]?.data)) nodes[k] = { data: nodes[k].data.map((x: any) => (x.id === node ? { ...x, ...params } : x)) };
      return { success: true };
    }
    nodes[path] = { data: [...(nodes[path]?.data ?? []), { id, ...params }] };
    return { id };
  });
  const deps: MetaCatalogFeedDeps = { readGraph, writeGraph, secret: () => 's', now: () => NOW, consumedTokens: new Map(), tokenOutcomes: new Map(), shadowClassify: () => null } as any;
  return { deps, nodes, writes, writeGraph };
}

function writeGraphHarness() {
  const nodes: Record<string, any> = {
    act_111: { business: { id: '900' } },
    '900/owned_product_catalogs': { data: [{ id: '501', name: 'Main', product_count: 3 }] },
    '900/client_product_catalogs': { data: [] },
    '601': { id: '601', retailer_id: 'sku1', name: 'Shoe', price: '1000', currency: 'USD', product_catalog: { id: '501' } },
    '701': { id: '701', name: 'All shoes', filter: '{}', product_count: 3, product_catalog: { id: '501' } },
    'act_111/adsets': { data: [] },
  };
  const deleted = new Set<string>();
  const writes: Array<{ method: string; path: string; params: Record<string, string> }> = [];
  const readGraph = jest.fn(async (_u: string, _a: string, path: string) => {
    if (deleted.has(path)) throw notFound();
    const r = nodes[path];
    if (r === undefined) throw notFound();
    return r;
  });
  const writeGraph = jest.fn(async (_u: string, _a: string, method: 'POST' | 'DELETE', path: string, params: Record<string, string>) => {
    writes.push({ method, path, params });
    if (method === 'DELETE') { deleted.add(path); return { success: true }; }
    nodes[path] = { ...nodes[path], ...params };
    return { success: true };
  });
  const deps: MetaCatalogWriteDeps = { readGraph, writeGraph, secret: () => 'k', now: () => NOW, consumedTokens: new Map(), tokenOutcomes: new Map() } as any;
  return { deps, nodes, writes, writeGraph };
}

/** Previews a change, then confirms that preview, as an agent does after the user approves. */
async function approved(run: (...a: any[]) => Promise<any>, name: string, args: Record<string, unknown>, deps: any): Promise<any> {
  deps.consumedTokens.clear(); // the clock is fixed, so a second identical preview would get the same token
  const writesBefore = deps.writeGraph.mock.calls.length;
  const preview = await run(name, 'u', '111', args, deps);
  expect(preview).toMatchObject({ status: 'PREVIEW', success: false });
  expect(deps.writeGraph.mock.calls.length).toBe(writesBefore);
  return run(name, 'u', '111', { ...args, confirm: true, preview_token: preview.preview_token }, deps);
}

describe('ENG-3365 catalog delete (preview → confirm, fail closed)', () => {
  it('previews without writing, rejects a missing/forged token, then deletes once and reads back', async () => {
    const g = feedGraph();
    const p: any = await runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501' }, g.deps);
    expect(p).toMatchObject({ status: 'PREVIEW', success: false });
    expect(p.preview).toMatch(/cannot be undone/);
    for (const preview_token of [undefined, 'v1.forged']) {
      const r: any = await runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501', confirm: true, ...(preview_token ? { preview_token } : {}) }, g.deps);
      expect(r.status).toBe('PREVIEW_MISMATCH');
    }
    expect(g.writeGraph).not.toHaveBeenCalled();
    const done: any = await runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501', confirm: true, preview_token: p.preview_token }, g.deps);
    expect(done).toMatchObject({ success: true, verification: 'CONFIRMED', id: '501' });
    expect(g.writes).toEqual([{ method: 'DELETE', path: '501', params: {} }]);
  });

  it('refuses a catalog used by an ACTIVE ad set unless confirm_in_use, and never deletes a shared catalog', async () => {
    const g = feedGraph();
    g.nodes['act_111/adsets'] = { data: [{ id: 'as1', name: 'Live', status: 'ACTIVE', promoted_object: { product_set_id: '701' } }] };
    await expect(runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501' }, g.deps)).rejects.toThrow(/ACTIVE/);
    const p: any = await runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501', confirm_in_use: true }, g.deps);
    expect(p.status).toBe('PREVIEW');
    // A token minted with confirm_in_use does not authorize a delete without it.
    const r: any = await runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501', confirm: true, preview_token: p.preview_token }, g.deps).catch((e) => e);
    expect(r instanceof MetaToolkitRefusal || r.status === 'PREVIEW_MISMATCH').toBe(true);
    await expect(runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '601' }, g.deps)).rejects.toThrow(/not owned/);
    expect(g.writeGraph).not.toHaveBeenCalled();
  });

  it('confirm/preview_token on a read is refused; confirm_in_use only on a delete', async () => {
    const g = feedGraph();
    await expect(runMetaCatalogFeedTool('meta_feed_rule_get', 'u', '111', { catalog_id: '501', feed_id: '71', confirm: true }, g.deps)).rejects.toThrow(/takes no confirm/);
    await expect(runMetaCatalogFeedTool('meta_product_feed_update', 'u', '111', { catalog_id: '501', feed_id: '71', confirm_in_use: true, name: 'X' }, g.deps)).rejects.toThrow(/confirm_in_use applies only/);
    expect(g.writeGraph).not.toHaveBeenCalled();
  });
});

describe('ENG-3365 feed update + upload sessions', () => {
  it('validates feed update input before any write', async () => {
    const g = feedGraph();
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{}, /Nothing to update/],
      [{ url: 'https://x.com/f.csv' }, /needs both url and interval/],
      [{ url: 'http://x.com/f.csv', interval: 'DAILY' }, /https/],
      [{ url: 'https://u:p@x.com/f.csv', interval: 'DAILY' }, /username or password/],
      [{ url: 'https://x.com/f.csv', interval: 'YEARLY' }, /interval must be one of/],
      [{ name: '' }, /1-200 characters/],
      [{ name: 'ok', bogus: 1 }, /Not allowed: bogus/],
    ];
    for (const [extra, re] of bad) {
      await expect(runMetaCatalogFeedTool('meta_product_feed_update', 'u', '111', { catalog_id: '501', feed_id: '71', ...extra }, g.deps)).rejects.toThrow(re);
    }
    await expect(runMetaCatalogFeedTool('meta_product_feed_update', 'u', '111', { catalog_id: '501', feed_id: '99', name: 'x' }, g.deps)).rejects.toThrow(/not a feed of catalog/);
    expect(g.writeGraph).not.toHaveBeenCalled();
  });

  it('feed rename is CONFIRMED by read-back, MISMATCH when not reflected, UNCONFIRMED on unknown outcome, FAILED on refusal', async () => {
    const g = feedGraph();
    const ok: any = await approved(runMetaCatalogFeedTool, 'meta_product_feed_update', { catalog_id: '501', feed_id: '71', name: 'Nightly' }, g.deps);
    expect(ok).toMatchObject({ success: true, verification: 'CONFIRMED', id: '71' });
    g.writeGraph.mockResolvedValueOnce({ success: true });
    const mm: any = await approved(runMetaCatalogFeedTool, 'meta_product_feed_update', { catalog_id: '501', feed_id: '71', name: 'Other' }, g.deps);
    expect(mm).toMatchObject({ success: false, verification: 'MISMATCH' });
    g.writeGraph.mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { outcomeUnknown: true }));
    const un: any = await approved(runMetaCatalogFeedTool, 'meta_product_feed_update', { catalog_id: '501', feed_id: '71', name: 'Other' }, g.deps);
    expect(un).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
    g.writeGraph.mockRejectedValueOnce(Object.assign(new Error('bad'), { outcomeUnknown: false, metaError: { code: 100, message: 'Invalid parameter' } }));
    const failed: any = await approved(runMetaCatalogFeedTool, 'meta_product_feed_update', { catalog_id: '501', feed_id: '71', name: 'Other' }, g.deps);
    expect(failed).toMatchObject({ status: 'FAILED', success: false });
    expect(failed.verification).toBeUndefined();
  });

  it('upload session: MISMATCH when the session is absent on read-back, UNCONFIRMED when read-back fails', async () => {
    const g = feedGraph();
    g.writeGraph.mockResolvedValueOnce({ id: '777777' });
    const mm: any = await approved(runMetaCatalogFeedTool, 'meta_feed_upload_create', { catalog_id: '501', feed_id: '71', url: 'https://x.com/f.csv' }, g.deps);
    expect(mm).toMatchObject({ success: false, verification: 'MISMATCH' });
    g.writeGraph.mockResolvedValueOnce({ id: '777778' });
    const realRead = g.deps.readGraph;
    g.deps.readGraph = jest.fn(async (u: string, a: string, path: string, ...rest: any[]) => {
      if (path === '71/uploads') throw new Error('read timeout');
      return (realRead as any)(u, a, path, ...rest);
    }) as any;
    const un: any = await approved(runMetaCatalogFeedTool, 'meta_feed_upload_create', { catalog_id: '501', feed_id: '71', url: 'https://x.com/f.csv' }, g.deps);
    expect(un).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
    await expect(runMetaCatalogFeedTool('meta_feed_upload_create', 'u', '111', { catalog_id: '501', feed_id: '71', url: 'ftp://x.com/f.csv' }, g.deps)).rejects.toThrow(MetaToolkitRefusal);
  });
});

describe('ENG-3365 product + product set writes', () => {
  it('product update rejects invalid fields before writing and confirms a valid change', async () => {
    const g = writeGraphHarness();
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{}, /Nothing to change/],
      [{ retailer_id: 'new' }, /cannot be changed/],
      [{ price: -1 }, /non-negative integer/],
      [{ price: 12.5 }, /non-negative integer/],
      [{ currency: 'usd' }, /ISO 4217/],
      [{ availability: 'maybe' }, /availability must be one of/],
      [{ url: 'javascript:alert(1)' }, /http\(s\) URL/],
    ];
    for (const [extra, re] of bad) {
      await expect(runMetaCatalogWriteTool('meta_update_product', 'u', '111', { product_id: '601', ...extra }, g.deps)).rejects.toThrow(re);
    }
    await expect(runMetaCatalogWriteTool('meta_update_product', 'u', '111', { product_id: '999', name: 'x' }, g.deps)).rejects.toThrow(/not found/);
    expect(g.writeGraph).not.toHaveBeenCalled();
    const ok: any = await approved(runMetaCatalogWriteTool, 'meta_update_product', { product_id: '601', name: 'Shoe v2' }, g.deps);
    expect(ok).toMatchObject({ success: true, verification: 'CONFIRMED', id: '601' });
    expect(g.writes).toEqual([{ method: 'POST', path: '601', params: expect.objectContaining({ name: 'Shoe v2' }) }]);
  });

  it('product set delete fails closed without a valid token, then deletes once', async () => {
    const g = writeGraphHarness();
    const p: any = await runMetaCatalogWriteTool('meta_product_set_delete', 'u', '111', { product_set_id: '701' }, g.deps);
    expect(p).toMatchObject({ status: 'PREVIEW', success: false });
    for (const extra of [{ confirm: true }, { confirm: true, preview_token: 'v1.bogus' }]) {
      const r: any = await runMetaCatalogWriteTool('meta_product_set_delete', 'u', '111', { product_set_id: '701', ...extra }, g.deps);
      expect(r.status).toBe('PREVIEW_MISMATCH');
    }
    expect(g.writeGraph).not.toHaveBeenCalled();
    const done: any = await runMetaCatalogWriteTool('meta_product_set_delete', 'u', '111', { product_set_id: '701', confirm: true, preview_token: p.preview_token }, g.deps);
    expect(done).toMatchObject({ success: true, verification: 'CONFIRMED', id: '701' });
    expect(g.writes).toEqual([{ method: 'DELETE', path: '701', params: {} }]);
  });

  it('a product-delete token cannot be reused for a different product, and confirm_in_use is set-only', async () => {
    const g = writeGraphHarness();
    g.nodes['602'] = { id: '602', retailer_id: 'sku2', name: 'Sock', product_catalog: { id: '501' } };
    const p: any = await runMetaCatalogWriteTool('meta_delete_product', 'u', '111', { product_id: '601' }, g.deps);
    const r: any = await runMetaCatalogWriteTool('meta_delete_product', 'u', '111', { product_id: '602', confirm: true, preview_token: p.preview_token }, g.deps);
    expect(r.status).toBe('PREVIEW_MISMATCH');
    await expect(runMetaCatalogWriteTool('meta_delete_product', 'u', '111', { product_id: '601', confirm_in_use: true }, g.deps)).rejects.toThrow(/applies only to meta_product_set_delete/);
    expect(g.writeGraph).not.toHaveBeenCalled();
  });
});
