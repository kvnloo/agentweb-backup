/**
 * ENG-3597: the checks that a Page, Instagram account, catalog, feed, feed rule or pixel belongs to the ad account read
 * only Meta's first 100, so a later one was refused. Every edge here has two pages; what the test uses is on page 2.
 */
jest.mock('../config/jwt', () => ({ getJwtSecret: () => 'test-secret' }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { runMetaBoostTool } from '../mcp/metaToolkitBoost';
import { runMetaCatalogFeedTool } from '../mcp/metaToolkitCatalogFeeds';
import { runMetaCatalogTool } from '../mcp/metaToolkitCatalogs';
import { runMetaEventSourceTool } from '../mcp/metaToolkitEventSources';
import { runMetaPagesTool } from '../mcp/metaToolkitPages';
import { readAllPages } from '../mcp/metaToolkitPaging';

const PAGE_2: Record<string, any> = {
  'act_123/instagram_accounts': { id: '555', username: 'shop' },
  'act_123/promote_pages': { id: '777', name: 'Shop Page' },
  '42/owned_product_catalogs': { id: '501', name: 'Shoes', product_count: 3 },
  '42/client_product_catalogs': { id: '502', name: 'Shared', product_count: 4 },
  '501/product_feeds': { id: '601', name: 'Daily feed' },
  '601/rules': { id: '801', attribute: 'title', rule_type: 'letter_case_rule' },
  'act_123/adspixels': { id: '901', name: 'Site pixel', last_fired_time: '2027-01-15T00:00:00Z' },
  '501/external_event_sources': { id: '901', name: 'Site pixel' },
};

function graph(brokenEdge?: string) {
  return jest.fn(async (_u: string, _a: string, path: string, params: Record<string, string>): Promise<any> => {
    if (path === 'act_123') return { business: { id: '42', name: 'Agency' } };
    if (path === '555/media') return { data: [{ id: '9001', permalink: 'https://instagram.com/p/x', media_type: 'IMAGE' }] };
    if (!PAGE_2[path]) return { data: [] };
    if (params.after === 'p2') return path === brokenEdge ? {} : { data: [PAGE_2[path]] };
    return { data: Array.from({ length: 100 }, (_, i) => ({ id: String(10_000 + i), name: `Other ${i}` })), paging: { next: 'https://graph/next', cursors: { after: 'p2' } } };
  });
}

const common = { secret: () => 'test-secret', now: () => 1_800_000_000_000, consumedTokens: new Map(), tokenOutcomes: new Map(), shadowClassify: () => undefined };

const boost = (readGraph: any, over: any = {}) => runMetaBoostTool('ads_boost_ig_post', 'u1', '123', {
  ig_account_id: '555', ig_media_id: '9001', page_id: '777', daily_budget: 20, countries: ['US'], ...over,
}, {
  ...common, readGraph,
  assertReady: async () => undefined,
  listAccounts: async () => [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 'x', granted_scopes: ['ads_management'] } }],
  previewMoney: async () => ({ params: { daily_budget: 2000 }, currency: 'USD', confirmation: '' }),
  preview: async () => ({ awaitingUserConfirmation: true, metaWriteDispatch: {} }),
  spendCeilingPolicy: () => null,
} as any) as Promise<any>;
const catalog = (name: any, args: any, readGraph: any) => runMetaCatalogTool(name, 'u1', '123', args, { ...common, readGraph } as any) as Promise<any>;
const feed = (name: any, args: any, readGraph: any) => runMetaCatalogFeedTool(name, 'u1', '123', args, { ...common, readGraph } as any) as Promise<any>;
const source = (name: any, args: any, readGraph: any) => runMetaEventSourceTool(name, 'u1', '123', args, { ...common, readGraph } as any) as Promise<any>;

describe('ENG-3597 what an ad account has past the first 100', () => {
  it('boosts a post with an Instagram account and a Page from page 2', async () => {
    await expect(boost(graph())).resolves.toMatchObject({ status: 'PREVIEW' });
  });

  it('still refuses a Page that is on no page, with the same message', async () => {
    await expect(boost(graph(), { page_id: '778' })).rejects.toThrow('Page 778 is not one this ad account can promote. Nothing was changed.');
  });

  it('refuses when page 2 has no list', async () => {
    await expect(boost(graph('act_123/promote_pages'))).rejects.toThrow('Could not read from Meta');
  });

  it('reads the posts of an Instagram account from page 2', async () => {
    const res: any = await runMetaPagesTool('ads_get_ig_media', 'u1', '123', { ig_account_id: '555' }, { ...common, readGraph: graph() } as any);
    expect(res.media).toHaveLength(1);
  });

  it('lists owned and shared catalogs from page 2', async () => {
    const res = await catalog('meta_list_catalogs', {}, graph());
    expect(res.catalogs).toHaveLength(102);
    expect(res.catalogs).toEqual(expect.arrayContaining([
      expect.objectContaining({ catalog_id: '501', access: 'owned' }), expect.objectContaining({ catalog_id: '502', access: 'shared' }),
    ]));
  });

  it.each(['owned_product_catalogs', 'client_product_catalogs'])('refuses instead of showing no catalogs when Meta answers %s without a list', async (edge) => {
    const all = graph();
    const read = jest.fn(async (u: string, a: string, path: string, params: Record<string, string>) => (path === `42/${edge}` ? {} : all(u, a, path, params)));
    await expect(catalog('meta_list_catalogs', {}, read)).rejects.toThrow('Could not read catalogs from Meta: Meta request failed.');
  });

  it('follows the next link when Meta sends no cursors, also after an empty first page', async () => {
    const read = jest.fn(async (_u: string, _a: string, path: string, params: Record<string, string>) => {
      if (path === 'act_123') return { business: { id: '42' } };
      if (path !== '42/owned_product_catalogs') return { data: [] };
      return params.after === 'p2' ? { data: [{ id: '501', name: 'Shoes' }] } : { data: [], paging: { next: 'https://graph.facebook.com/v25.0/42/owned_product_catalogs?limit=100&after=p2' } };
    });
    const res = await catalog('meta_list_catalogs', {}, read);
    expect(res.catalogs).toEqual([expect.objectContaining({ catalog_id: '501' })]);
    expect(res).not.toHaveProperty('truncated');
  });

  it('says the list is not complete when the next page cannot be read', async () => {
    const read = jest.fn(async (_u: string, _a: string, path: string) => (path === 'act_123' ? { business: { id: '42' } } : { data: [], paging: { next: 'https://graph/next' } }));
    await expect(catalog('meta_list_catalogs', {}, read)).resolves.toMatchObject({ catalogs: [], truncated: true, note: 'Only the first 0 rows were read.' });
  });

  it('previews deleting a feed and a feed rule from page 2', async () => {
    await expect(feed('meta_product_feed_delete', { catalog_id: '501', feed_id: '601' }, graph())).resolves.toMatchObject({ status: 'PREVIEW' });
    await expect(feed('meta_feed_rule_delete', { catalog_id: '501', feed_id: '601', rule_id: '801' }, graph())).resolves.toMatchObject({ status: 'PREVIEW' });
  });

  it('finds a pixel, and its place in a catalog, on page 2', async () => {
    const res = await source('meta_event_source_get_catalogs', { pixel_id: '901' }, graph());
    expect(res.catalogs).toEqual([{ catalog_id: '501', name: 'Shoes' }]);
  });
});

describe('ENG-3597 readAllPages', () => {
  it('reads once when there is one page', async () => {
    const read = jest.fn(async () => ({ data: [{ id: '1' }], paging: { cursors: { after: 'x' } } }));
    await expect(readAllPages(read, 'p', { limit: '100' })).resolves.toMatchObject({ data: [{ id: '1' }] });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('stops when Meta repeats a cursor, and says that more is left', async () => {
    const read = jest.fn(async () => ({ data: [{ id: '1' }], paging: { next: 'n', cursors: { after: 'same' } } }));
    const res = await readAllPages(read, 'p', {});
    expect(read).toHaveBeenCalledTimes(2);
    expect(res.paging.next).toBe('n');
  });

  it('returns a first answer without a list as it is', async () => {
    await expect(readAllPages(async () => ({}), 'p', {})).resolves.toEqual({});
  });
});
