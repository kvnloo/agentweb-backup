/** ENG-3932: Meta can name a next page of a catalog list that turns out to be empty. The faked Meta here answers by cursor. */
import { runMetaCatalogFeedTool } from '../metaToolkitCatalogFeeds';
import { runMetaCatalogWriteTool } from '../metaToolkitCatalogWrites';

const next = (after: string) => ({ paging: { cursors: { after }, next: `https://graph.facebook.com/x?after=${after}` } });
const sets = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ id: String(from + i), name: `Set ${from + i}` }));
const adset = (setId: string) => ({ id: 'live1', name: 'Live', status: 'ACTIVE', effective_status: 'ACTIVE', promoted_object: { product_set_id: setId } });

/** `pages` holds the answers of one path, by cursor ('' is the first page). An Error is thrown. */
function setup(pages: Record<string, Record<string, any>>) {
  const reads: Array<{ path: string; params: any }> = [];
  const all: Record<string, Record<string, any>> = {
    act_111: { '': { business: { id: '900' } } },
    '900/owned_product_catalogs': { '': { data: [{ id: '501', name: 'Main', product_count: 12 }] } },
    '900/client_product_catalogs': { '': { data: [] } },
    '501/product_feeds': { '': { data: [] } },
    'act_111/campaigns': { '': { data: [] } },
    'act_111/adsets': { '': { data: [] } },
    ...pages,
  };
  const deps: any = {
    readGraph: async (_u: string, _a: string, path: string, params: any) => {
      reads.push({ path, params });
      const answer = all[path][params.after ?? ''];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    writeGraph: jest.fn(async () => ({ success: true })), shadowClassify: jest.fn(),
    secret: () => 's', now: () => 1_800_000_000_000, consumedTokens: new Map(), tokenOutcomes: new Map(),
  };
  return {
    reads,
    del: (args: any = {}) => runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501', ...args }, deps) as Promise<any>,
    suggest: () => runMetaCatalogWriteTool('meta_get_suggested_filter', 'u', '111', { catalog_id: '501', brand: 'Acme' }, deps) as Promise<any>,
  };
}

describe('ENG-3932 meta_catalog_delete', () => {
  it('an unused catalog gets its preview when the next page of product sets is empty', async () => {
    const { del } = setup({ '501/product_sets': { '': { data: sets(801, 1), ...next('A') }, A: { data: [] } } });
    const { preview, preview_token } = await del();
    expect(preview_token).toEqual(expect.any(String));
    expect(preview).toContain('12 products, 1 product set(s)');
    expect(preview).not.toContain('confirm_in_use');
  });

  it('finds the active ad set that uses product set 101', async () => {
    const { del } = setup({
      '501/product_sets': { '': { data: sets(801, 100), ...next('A') }, A: { data: sets(901, 1) } },
      'act_111/adsets': { '': { data: [adset('901')] } },
    });
    await expect(del()).rejects.toThrow('is used by 1 ACTIVE campaign(s) / ad set(s) of this account (Live [live1]); deleting it stops their delivery. Nothing was changed.');
  });

  it('refuses when the next page of product sets has no cursor, so it is not known what is on it', async () => {
    const { del } = setup({ '501/product_sets': { '': { data: sets(801, 1), paging: { next: 'https://graph.facebook.com/x' } } } });
    await expect(del()).rejects.toThrow('could not prove catalog 501 is unused');
  });

  it('refuses when the next page of product sets can not be read', async () => {
    const { del } = setup({ '501/product_sets': { '': { data: sets(801, 1), ...next('A') }, A: new Error('down') } });
    await expect(del({ confirm_in_use: true })).rejects.toThrow('Could not read from Meta: down. Nothing was changed.');
  });
});

describe('ENG-3932 meta_get_suggested_filter', () => {
  const first = { data: [{ id: '1' }], ...next('A') };
  it.each([
    ['no more_matches when the next page is empty', { '': first, A: { data: [] } }, undefined],
    ['more_matches when the next page has a product', { '': first, A: { data: [{ id: '2' }] } }, true],
    ['more_matches when the next page can not be read', { '': first, A: new Error('down') }, true],
    ['no more_matches without a next page', { '': { data: [{ id: '1' }] } }, undefined],
  ])('%s', async (_name, products, more) => {
    const { suggest, reads } = setup({ '501/products': products });
    const answer = await suggest();
    expect(answer.more_matches).toBe(more);
    expect(answer.sample_matches).toEqual([{ id: '1' }]);
    // The second page must be asked for with the same filter, or any product of the catalog would count.
    const asked = reads.filter((r) => r.path === '501/products').map((r) => r.params.filter);
    expect(new Set(asked)).toEqual(new Set([JSON.stringify({ brand: { i_contains: 'Acme' } })]));
  });
});
