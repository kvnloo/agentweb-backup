/**
 * What the user reads before approving a catalog change, and the edges around it: before → after values, a stale
 * preview, an edit that changes nothing, feed URLs without their token, a list that is really complete, and a
 * catalog reconnect link that stays a catalog link when it is tried again.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { runMetaCatalogTool } from '../mcp/metaToolkitCatalogs';
import { runMetaCatalogFeedTool } from '../mcp/metaToolkitCatalogFeeds';
import { runMetaCatalogWriteTool } from '../mcp/metaToolkitCatalogWrites';
import { completeMetaConnect, type ZomaDeviceFlowDeps } from '../mcp/zomaDeviceFlow';
import { ZOMA_MCP_SETUP } from '../mcp/zomaSetupLinks';

const NOW = Date.parse('2026-12-25T12:00:00Z');

function harness() {
  const nodes: Record<string, any> = {
    act_111: { business: { id: '900' } },
    '900/owned_product_catalogs': { data: [{ id: '501', name: 'Main' }] },
    '900/client_product_catalogs': { data: [{ id: '502', name: 'Partner' }] },
    '601': { id: '601', retailer_id: 'sku1', name: 'Shoe', price: '$12.99', currency: 'USD', url: 'https://x.test/', image_url: 'https://cdn.test/1?sig=a', product_catalog: { id: '501' } },
    '701': { id: '701', name: 'Sale', filter: '{"brand":{"i_contains":"acme"}}', product_catalog: { id: '501' } },
    '501/product_feeds': { data: [{ id: '71', name: 'Daily', product_count: 10, schedule: { url: 'https://x.test/old.csv?token=OLDSECRET', interval: 'DAILY', hour: 3, timezone: 'America/New_York' } }] },
  };
  const readGraph = jest.fn(async (_u: string, _a: string, path: string, _p?: Record<string, string>) => {
    if (nodes[path] === undefined) throw Object.assign(new Error('not found'), { metaError: { code: 100, message: 'not found' } });
    return nodes[path];
  });
  const writeGraph = jest.fn(async (_u: string, _a: string, _m: string, path: string, params: Record<string, string>) => {
    nodes[path] = { ...nodes[path], ...params };
    return { success: true };
  });
  const deps: any = { readGraph, writeGraph, secret: () => 's', now: () => NOW, consumedTokens: new Map(), tokenOutcomes: new Map() };
  const product = (args: Record<string, unknown>) => runMetaCatalogWriteTool('meta_update_product', 'u', '111', { product_id: '601', ...args }, deps) as Promise<any>;
  const set = (args: Record<string, unknown>) => runMetaCatalogWriteTool('meta_product_set_update', 'u', '111', { product_set_id: '701', ...args }, deps) as Promise<any>;
  const feed = (name: any, args: Record<string, unknown>) => runMetaCatalogFeedTool(name, 'u', '111', { catalog_id: '501', ...args }, deps) as Promise<any>;
  return { nodes, deps, readGraph, writeGraph, product, set, feed };
}

describe('previews', () => {
  it('a product edit shows the old and new value, and the price as money', async () => {
    const { preview } = await harness().product({ price: 1499, name: 'Shoe v2' });
    expect(preview).toContain('Change product 601 (retailer_id sku1, "Shoe") in catalog 501 ("Main").');
    expect(preview).toContain('price: $12.99 → $14.99');
    expect(preview).toContain('name: Shoe → Shoe v2');
    expect(preview).toMatch(/Ads that show this product use the new details/);
  });

  it('a new product lists every value; a shared catalog is named as shared', async () => {
    const h = harness();
    const p: any = await runMetaCatalogWriteTool('meta_product_create', 'u', '111', {
      catalog_id: '502', retailer_id: 'sku9', name: 'Boot', price: 1299, currency: 'USD', url: 'https://x.test/b', image_url: 'https://x.test/b.png', brand: 'Acme',
    }, h.deps);
    for (const text of ['Add product "Boot" (retailer_id sku9)', 'catalog 502 ("Partner", shared with this business by its owner)', 'price: $12.99', 'brand: Acme', 'image_url: https://x.test/b.png']) {
      expect(p.preview).toContain(text);
    }
  });

  it('a new filter warns that running ads can show different products; a rename does not', async () => {
    const h = harness();
    expect((await h.set({ filter: { brand: { i_contains: 'zoma' } } })).preview).toMatch(/now: .*acme[\s\S]*after: .*zoma[\s\S]*Running ads that use this set can show different products/);
    expect((await h.set({ name: 'Clearance' })).preview).not.toMatch(/Running ads/);
  });

  it('feed previews never show the query string of a feed URL, old or new', async () => {
    const h = harness();
    const change = await h.feed('meta_product_feed_update', { feed_id: '71', url: 'https://x.test/new.csv?token=NEWSECRET', interval: 'HOURLY' });
    expect(change.preview).toContain('schedule: https://x.test/old.csv?… daily at 3:00 America/New_York → https://x.test/new.csv?… hourly');
    const upload = await h.feed('meta_feed_upload_create', { feed_id: '71', url: 'https://x.test/new.csv?token=NEWSECRET' });
    expect(upload.preview).toMatch(/can add, change and delete products/);
    const create = await h.feed('meta_product_feed_create', { name: 'F', url: 'https://x.test/new.csv?token=NEWSECRET', interval: 'DAILY', hour: 6 });
    expect(JSON.stringify([change, upload, create])).not.toMatch(/SECRET/);
  });
});

describe('a preview is only good for what it showed', () => {
  it('the product changed on Meta after the preview: a fresh preview, nothing sent', async () => {
    const h = harness();
    const { preview_token } = await h.product({ price: 1499 });
    h.nodes['601'] = { ...h.nodes['601'], price: '$20.00' };
    const out = await h.product({ price: 1499, confirm: true, preview_token });
    expect(out.status).toBe('PREVIEW_MISMATCH');
    expect(out.preview).toContain('price: $20.00 → $14.99');
    expect(h.writeGraph).not.toHaveBeenCalled();
  });

  it('other arguments than the previewed ones: nothing sent', async () => {
    const h = harness();
    const { preview_token } = await h.product({ price: 1499 });
    expect((await h.product({ price: 999, confirm: true, preview_token })).status).toBe('PREVIEW_MISMATCH');
    expect(h.writeGraph).not.toHaveBeenCalled();
  });

  it("Meta's changing image link does not void a preview", async () => {
    const h = harness();
    const { preview_token } = await h.product({ image_url: 'https://x.test/new.png' });
    h.nodes['601'] = { ...h.nodes['601'], image_url: 'https://cdn.test/1?sig=b' };
    expect((await h.product({ image_url: 'https://x.test/new.png', confirm: true, preview_token })).verification).toBe('CONFIRMED');
  });
});

describe('an edit that changes nothing is not sent', () => {
  it.each([
    ['product', (h: any) => h.product({ name: 'Shoe', price: 1299 })],
    ['product set', (h: any) => h.set({ name: 'Sale', filter: { brand: { i_contains: 'acme' } } })],
    ['catalog', (h: any) => h.feed('meta_catalog_update', { name: 'Main' })],
    ['product feed', (h: any) => h.feed('meta_product_feed_update', { feed_id: '71', name: 'Daily' })],
  ])('%s', async (_what, run) => {
    const h = harness();
    const out = await run(h);
    expect(out).toMatchObject({ success: true, status: 'NO_CHANGE' });
    expect(out.preview_token).toBeUndefined();
    expect(h.writeGraph).not.toHaveBeenCalled();
  });
});

it('a product link Meta stores with a trailing slash is the same link, a different one is not', async () => {
  const h = harness();
  h.writeGraph.mockImplementation(async (_u, _a, _m, path, params) => { h.nodes[path] = { ...h.nodes[path], ...params, url: `${params.url}/` }; return { success: true }; });
  const approve = async (url: string) => h.product({ url, confirm: true, preview_token: (await h.product({ url })).preview_token });
  expect((await approve('https://shop.test')).verification).toBe('CONFIRMED');
  expect((await approve('https://shop.test/a')).verification).toBe('MISMATCH');
});

describe('a list says it is cut short only when it is', () => {
  const list = async (rows: number, nextPage: any, limit?: number) => {
    const h = harness();
    const page = { data: Array.from({ length: rows }, (_, i) => ({ id: String(i) })), paging: { cursors: { after: 'c1' }, next: 'https://graph.facebook.com/next' } };
    h.readGraph.mockImplementation(async (_u, _a, path, params) => {
      if (path !== '501/products') return h.nodes[path];
      if (params?.after !== 'c1') return page;
      if (nextPage instanceof Error) throw nextPage;
      return nextPage;
    });
    return runMetaCatalogTool('meta_list_products', 'u', '111', { catalog_id: '501', ...(limit ? { limit } : {}) }, h.deps) as Promise<any>;
  };
  it('one product and an empty next page: complete', async () => {
    expect((await list(1, { data: [] })).truncated).toBeUndefined();
  });
  it('more rows on the next page, a full page, or a next page that cannot be read: cut short', async () => {
    expect((await list(1, { data: [{ id: 'x' }] })).truncated).toBe(true);
    expect((await list(2, { data: [] }, 2)).truncated).toBe(true);
    expect((await list(1, new Error('down'))).truncated).toBe(true);
  });
});

describe('a catalog reconnect link that fails is offered again as a catalog link', () => {
  it.each([[{ catalogs: 1 }, true], [{}, undefined]])('state %p', async (claims, catalogs) => {
    const mintMcpMetaLink = jest.fn().mockResolvedValue('https://meta.test/again');
    const iat = Math.floor(NOW / 1000);
    const deps = {
      verifyMetaState: () => ({ userId: 'u1', zoma: ZOMA_MCP_SETUP, zomaPlatform: 'meta', iat, ...claims }),
      mintMcpMetaLink, now: () => NOW,
      connectFailures: { get: jest.fn(), put: jest.fn(), clear: jest.fn(), save: jest.fn() },
    } as unknown as ZomaDeviceFlowDeps;
    const page: any = await completeMetaConnect({ state: 's', error: 'access_denied' }, deps);
    expect(page.retryUrl).toBe('https://meta.test/again');
    expect(mintMcpMetaLink.mock.calls[0]).toEqual(catalogs ? ['u1', iat, true] : ['u1', iat]);
  });
});
