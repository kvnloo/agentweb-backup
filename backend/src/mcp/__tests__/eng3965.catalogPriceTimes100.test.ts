/**
 * ENG-3965: Meta stores a product price multiplied by 100 in every currency, the yen included. The preview must show the
 * price Meta will store, not the ad budget reading of the number. Real write tool; Meta is fake.
 */
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));

import { buildSuggestedFilter, META_CATALOG_WRITE_TOOL_DEFINITIONS, runMetaCatalogWriteTool } from '../metaToolkitCatalogWrites';

function harness(product: Record<string, unknown> = {}) {
  const nodes: Record<string, unknown> = {
    act_111: { business: { id: '900' } }, '900/owned_product_catalogs': { data: [{ id: '501', name: 'Main' }] }, '900/client_product_catalogs': { data: [] },
    '601': { id: '601', retailer_id: 'sku1', name: 'Shoe', product_catalog: { id: '501' }, ...product },
  };
  const writes: Record<string, string>[] = [];
  const deps: any = {
    readGraph: async (_u: string, _a: string, path: string) => nodes[path],
    writeGraph: async (_u: string, _a: string, _m: string, _path: string, params: Record<string, string>) => { writes.push(params); return { id: '601' }; },
    secret: () => 's', now: () => Date.parse('2026-12-28T12:00:00Z'), consumedTokens: new Map(), tokenOutcomes: new Map(),
  };
  const run = (tool: 'meta_product_create' | 'meta_update_product', args: Record<string, unknown>) => runMetaCatalogWriteTool(tool, 'u', '111', args, deps) as Promise<any>;
  return { run, writes };
}
const NEW = { catalog_id: '501', retailer_id: 'sku9', name: 'Boot', url: 'https://x.test/b', image_url: 'https://x.test/b.png' };

it.each([
  [49000, 'JPY', '¥490.00'],
  [490, 'JPY', '¥4.90'],
  [150000, 'TWD', 'NT$1,500.00'],
  [1299, 'USD', '$12.99'],
  [1299, 'EUR', '€12.99'],
])('a new product with price %s %s is previewed as %s', async (price, currency, shown) => {
  const { preview } = await harness().run('meta_product_create', { ...NEW, price, currency });
  expect(preview.split('\n')).toContain(`price: ${shown}`);
});

it('a price change reads the number in the currency the product already has', async () => {
  const { preview } = await harness({ price: '¥490', currency: 'JPY' }).run('meta_update_product', { product_id: '601', price: 59000 });
  expect(preview).toContain('price: ¥490 → ¥590.00');
});

it('without a known currency the preview gives the number and says how to read it', async () => {
  const { preview } = await harness().run('meta_update_product', { product_id: '601', price: 1299 });
  expect(preview).toContain('1299 (the price multiplied by 100)');
});

it('Meta gets the number as it was given', async () => {
  const h = harness();
  const args = { ...NEW, price: 49000, currency: 'JPY' };
  const { preview_token } = await h.run('meta_product_create', args);
  await h.run('meta_product_create', { ...args, confirm: true, preview_token });
  expect(h.writes).toEqual([expect.objectContaining({ price: '49000', currency: 'JPY' })]);
});

it('a price range filters on price_amount, the field Meta documents as multiplied by 100', () => {
  expect(buildSuggestedFilter({ price_min: 49000, price_max: 59000 })).toEqual({ and: [{ price_amount: { gte: 49000 } }, { price_amount: { lte: 59000 } }] });
});

it('no price argument is described in minor units, which the yen does not have', () => {
  const prices = META_CATALOG_WRITE_TOOL_DEFINITIONS.flatMap((d) => Object.entries(d.inputSchema.properties as Record<string, { description?: string }>)
    .filter(([name]) => /^price/.test(name)).map(([, p]) => p.description ?? ''));
  expect(prices).toHaveLength(4);
  for (const text of prices) expect(text).toMatch(/multiplied by 100 in every currency/);
  expect(JSON.stringify(META_CATALOG_WRITE_TOOL_DEFINITIONS)).not.toMatch(/minor units/i);
});
