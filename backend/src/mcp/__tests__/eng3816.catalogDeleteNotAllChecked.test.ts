/**
 * ENG-3816: deleting a catalog can't be undone, so when not every campaign, ad set or product set was read, the active ads
 * that were found are never presented as all of them.
 */
import { runMetaCatalogFeedTool } from '../metaToolkitCatalogFeeds';
import { runMetaCatalogWriteTool } from '../metaToolkitCatalogWrites';

const NOT_ALL = 'Not every campaign, ad set and product set was checked, so more can use it.';
const MORE = { paging: { next: 'https://graph.facebook.com/next' } };
const live = (promoted_object: any) => ({ id: 'live1', name: 'Live', status: 'ACTIVE', effective_status: 'ACTIVE', promoted_object });

function graph(over: Record<string, any> = {}) {
  const nodes: Record<string, any> = {
    act_111: { business: { id: '900' } },
    '900/owned_product_catalogs': { data: [{ id: '501', name: 'Main', product_count: 12 }] },
    '900/client_product_catalogs': { data: [] },
    '501/product_feeds': { data: [] },
    '501/product_sets': { data: [{ id: '801', name: 'All' }] },
    '801': { id: '801', name: 'All', filter: '{}', product_catalog: { id: '501' } },
    'act_111/campaigns': { data: [live({ product_catalog_id: '501' })] },
    'act_111/adsets': { data: [] },
    ...over,
  };
  const writeGraph = jest.fn(async () => ({ success: true }));
  const deps: any = {
    readGraph: async (_u: string, _a: string, path: string) => nodes[path], writeGraph, shadowClassify: jest.fn(),
    secret: () => 's', now: () => 1_800_000_000_000, consumedTokens: new Map(), tokenOutcomes: new Map(),
  };
  const del = (args: any = {}) => runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501', ...args }, deps) as Promise<any>;
  return { nodes, deps, writeGraph, del };
}

describe('ENG-3816 catalog delete', () => {
  it.each(['act_111/campaigns', 'act_111/adsets', '501/product_sets'])('more %s than were read: the refusal and the preview say so', async (path) => {
    const { nodes, del } = graph();
    nodes[path] = { ...nodes[path], ...MORE };
    await expect(del()).rejects.toThrow(`(Live [live1]); deleting it stops their delivery. ${NOT_ALL} Nothing was changed.`);
    const { preview } = await del({ confirm_in_use: true });
    expect(preview).toContain(`1 ACTIVE campaign(s) / ad set(s) of this account advertise from it and will stop delivering. ${NOT_ALL}`);
    expect(preview.includes('at least 1 product set(s)')).toBe(path === '501/product_sets');
  });

  it('a preview made after a full check does not confirm a delete when the check is no longer complete', async () => {
    const { nodes, del, writeGraph } = graph();
    const { preview_token } = await del({ confirm_in_use: true });
    nodes['act_111/adsets'] = { data: [], ...MORE };
    expect((await del({ confirm_in_use: true, confirm: true, preview_token })).status).toBe('PREVIEW_MISMATCH');
    expect(writeGraph).not.toHaveBeenCalled();
  });

  it('is unchanged when everything was read', async () => {
    const { del } = graph();
    await expect(del()).rejects.toThrow('deleting it stops their delivery. Nothing was changed.');
    const { preview } = await del({ confirm_in_use: true });
    expect(preview).not.toContain('Not every');
    expect(preview).toContain('12 products, 1 product set(s)');
  });
});

it('ENG-3816: the product set refusal says when not every ad set was checked', async () => {
  const rows = { data: [live({ product_set_id: '801' })] };
  const run = (adsets: any) => runMetaCatalogWriteTool('meta_product_set_delete', 'u', '111', { product_set_id: '801' }, graph({ 'act_111/adsets': adsets }).deps);
  await expect(run({ ...rows, ...MORE })).rejects.toThrow('stops their delivery. Not every ad set was checked, so more can use it. Nothing was changed.');
  await expect(run(rows)).rejects.toThrow('stops their delivery. Nothing was changed.');
});
