/**
 * ENG-3558: a Meta answer without a list is a failed read in the catalog tools, never an empty
 * catalog. Mock-only: no live Meta call.
 */
jest.mock('../config/jwt', () => ({ getJwtSecret: () => 'test-secret' }));

import { runMetaCatalogTool, type MetaCatalogToolName } from '../mcp/metaToolkitCatalogs';
import { runMetaCatalogWriteTool } from '../mcp/metaToolkitCatalogWrites';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';

const UNREADABLE: Array<[string, unknown]> = [
  ['{}', {}],
  ['a null list', { data: null }],
  ['an object instead of a list', { data: { id: '1' } }],
  ['an empty body', ''],
  ['no body', undefined],
  ['an HTML page', '<html></html>'],
];
const CATALOG_ERROR = 'Could not read catalogs from Meta: Meta request failed.';
const FILTER_ERROR = 'Meta could not evaluate this filter: Meta request failed.';

/** Gives `answer` on `edge`; every other read is healthy. */
const readGraph = (edge: string, answer: unknown) => jest.fn(async (_u: string, _a: string, path: string) => {
  if (path === `501/${edge}`) return answer;
  if (path === 'act_111') return { business: { id: '900' } };
  if (path === '900/owned_product_catalogs') return { data: [{ id: '501', name: 'Main', product_count: 3 }] };
  if (path === '900/client_product_catalogs') return { data: [] };
  return { data: [{ id: '5' }] };
});
const call = (tool: string, edge: string, answer: unknown): Promise<any> => {
  const deps = { readGraph: readGraph(edge, answer) };
  return tool === 'meta_get_suggested_filter'
    ? runMetaCatalogWriteTool(tool, 'u', '111', { catalog_id: '501', brand: 'acme' }, deps as any)
    : runMetaCatalogTool(tool as MetaCatalogToolName, 'u', '111', { catalog_id: '501' }, deps);
};

const main = { catalog_id: '501', name: 'Main', product_count: 3, vertical: undefined, access: 'owned' };
const READS: Array<[string, string, string, Record<string, unknown>]> = [
  ['meta_list_products', 'products', CATALOG_ERROR, { products: [] }],
  ['meta_list_product_sets', 'product_sets', CATALOG_ERROR, { product_sets: [] }],
  ['meta_list_product_feeds', 'product_feeds', CATALOG_ERROR, { product_feeds: [] }],
  ['meta_get_catalog_data_sources', 'product_feeds', CATALOG_ERROR, { product_feeds: [], event_sources: [{ id: '5' }] }],
  ['meta_get_catalog_data_sources', 'external_event_sources', CATALOG_ERROR, { product_feeds: [{ id: '5' }], event_sources: [] }],
  ['meta_list_dpa_eligible_catalogs', 'product_sets', CATALOG_ERROR, {
    eligible: [], ineligible: [{ ...main, reason: 'Catalog has no product set; Advantage+ catalog ads target a product set.' }],
  }],
  ['meta_get_suggested_filter', 'products', FILTER_ERROR, {
    sample_matches: [], note: 'No products currently match this filter. A set created with it would be empty.',
  }],
];

describe.each(READS)('ENG-3558 %s (%s)', (tool, edge, message, empty) => {
  it.each(UNREADABLE)('%s is an error, not an empty result', async (_label, answer) => {
    const error = await call(tool, edge, answer).then(() => null, (e) => e);
    expect(error).toBeInstanceOf(MetaToolkitRefusal);
    expect(error.message).toBe(message);
  });

  it('a real empty list still means none', async () => {
    expect(await call(tool, edge, { data: [] })).toMatchObject(empty);
  });
});
