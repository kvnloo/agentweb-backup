/**
 * ENG-3758: a product price change is confirmed only when Meta no longer shows the old price. Real write tool; Meta is fake.
 */
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));

import { runMetaCatalogWriteTool } from '../metaToolkitCatalogWrites';

/** Changes the product, after which Meta shows `after`. */
async function update(args: Record<string, unknown>, before: Record<string, unknown>, after: Record<string, unknown>): Promise<any> {
  let product: Record<string, unknown> = { id: '601', retailer_id: 'sku1', name: 'Shoe', currency: 'USD', product_catalog: { id: '501' }, ...before };
  const nodes: Record<string, unknown> = {
    act_111: { business: { id: '900' } }, '900/owned_product_catalogs': { data: [{ id: '501', name: 'Main' }] }, '900/client_product_catalogs': { data: [] },
  };
  const deps: any = {
    readGraph: async (_u: string, _a: string, path: string) => (path === '601' ? product : nodes[path]),
    writeGraph: async () => { product = { ...product, ...after }; return { success: true }; },
    secret: () => 's', now: () => Date.parse('2026-12-25T12:00:00Z'), consumedTokens: new Map(), tokenOutcomes: new Map(),
  };
  const run = (more = {}) => runMetaCatalogWriteTool('meta_update_product', 'u', '111', { product_id: '601', ...args, ...more }, deps) as Promise<any>;
  const { preview_token } = await run();
  return run({ confirm: true, preview_token });
}

it.each([
  ['dollars', { price: 1499 }, { price: '$12.99' }],
  ['yen', { price: 1800 }, { price: '¥1,500', currency: 'JPY' }],
  ['beside a name that did change', { price: 1499, name: 'Boot' }, { price: '$12.99' }],
])('a price that Meta did not change is not confirmed: %s', async (_case, args, before) => {
  expect(await update(args, before, 'name' in args ? { name: args.name } : {})).toMatchObject({ success: false, verification: 'MISMATCH' });
});

it.each<[string, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>]>([
  ['the new price', { price: 1499 }, { price: '$12.99' }, { price: '$14.99' }],
  ['the new price in another format', { price: 1499 }, { price: '12,99 €', currency: 'EUR' }, { price: '14,99 €' }],
  ['the price it already had, beside a new name', { price: 1299, name: 'Boot' }, { price: '12.99 USD' }, { name: 'Boot' }],
  ['the price it already had, shown without cents', { price: 1200, name: 'Boot' }, { price: '$12' }, { name: 'Boot' }],
  ['the same number in another currency', { price: 1499, currency: 'CAD' }, { price: '14.99' }, { currency: 'CAD' }],
  ['only a new name', { name: 'Boot' }, { price: '$12.99' }, { name: 'Boot' }],
])('stays confirmed: %s', async (_case, args, before, after) => {
  expect(await update(args, before, after)).toMatchObject({ success: true, verification: 'CONFIRMED' });
});
