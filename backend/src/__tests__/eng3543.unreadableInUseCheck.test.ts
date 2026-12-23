/**
 * ENG-3543: a Meta answer with no list in it is a failed read. A check that asks "is this in use?"
 * must refuse on it, and a check that asks "is it gone?" must not report the delete as confirmed.
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { runMetaCatalogWriteTool, type MetaCatalogWriteDeps } from '../mcp/metaToolkitCatalogWrites';
import { runMetaCatalogFeedTool, type MetaCatalogFeedDeps } from '../mcp/metaToolkitCatalogFeeds';
import { runMetaExperimentWriteTool, type MetaExperimentWriteDeps } from '../mcp/metaToolkitExperimentWrites';
import { executeMetaToolkitAudience, type MetaToolkitAudienceDeps } from '../mcp/metaToolkitAudiences';

const NOW = 1_800_000_000_000;
const UNREADABLE: Array<[string, unknown]> = [['{}', {}], ['null', null], ['data as an object', { data: { id: '1' } }]];

function catalogGraph(overrides: Record<string, unknown> = {}) {
  const nodes: Record<string, any> = {
    act_111: { business: { id: '900' } },
    '900/owned_product_catalogs': { data: [{ id: '501', name: 'Main', product_count: 3 }] },
    '900/client_product_catalogs': { data: [] },
    '501/product_feeds': { data: [{ id: '71', name: 'Daily' }] },
    '501/product_sets': { data: [{ id: '701', name: 'Shoes' }] },
    '701': { id: '701', name: 'Shoes', filter: '{}', product_catalog: { id: '501' } },
    'act_111/campaigns': { data: [] },
    'act_111/adsets': { data: [] },
    ...overrides,
  };
  const writeGraph = jest.fn(async (..._a: any[]) => ({ success: true }));
  const deps = {
    readGraph: jest.fn(async (_u: string, _a: string, path: string) => nodes[path]),
    writeGraph, secret: () => 's', now: () => NOW, consumedTokens: new Map(), tokenOutcomes: new Map(),
  } as unknown as MetaCatalogWriteDeps & MetaCatalogFeedDeps;
  return { nodes, deps, writeGraph };
}

describe.each(UNREADABLE)('ENG-3543 answer without a list: %s', (_label, answer) => {
  it('product set delete refuses when the ad sets cannot be read', async () => {
    const g = catalogGraph({ 'act_111/adsets': answer });
    await expect(runMetaCatalogWriteTool('meta_product_set_delete', 'u', '111', { product_set_id: '701' }, g.deps))
      .rejects.toThrow('Could not read catalogs from Meta: Meta request failed. Nothing was changed.');
    expect(g.writeGraph).not.toHaveBeenCalled();
  });

  it.each(['act_111/campaigns', 'act_111/adsets', '501/product_sets'])('catalog delete refuses when %s cannot be read', async (path) => {
    const g = catalogGraph({ [path]: answer });
    await expect(runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501' }, g.deps))
      .rejects.toThrow('Could not read from Meta: Meta request failed. Nothing was changed.');
    expect(g.writeGraph).not.toHaveBeenCalled();
  });

  it.each([
    ['meta_catalog_delete', { catalog_id: '501' }, '900/owned_product_catalogs'],
    ['meta_product_feed_delete', { catalog_id: '501', feed_id: '71' }, '501/product_feeds'],
  ] as const)('%s is UNCONFIRMED when the check after it cannot be read', async (tool, args, path) => {
    const g = catalogGraph();
    const preview: any = await runMetaCatalogFeedTool(tool, 'u', '111', args, g.deps);
    expect(preview.status).toBe('PREVIEW');
    g.writeGraph.mockImplementation(async () => { g.nodes[path] = answer; return { success: true }; });
    const out: any = await runMetaCatalogFeedTool(tool, 'u', '111', { ...args, confirm: true, preview_token: preview.preview_token }, g.deps);
    expect(g.writeGraph).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
  });

  it('audience delete refuses when the ad sets cannot be read', async () => {
    const graph = jest.fn(async (_u: string, _a: string, _m: string, path: string) => (
      path === '{account}/adsets' ? answer : { id: '502', name: 'Visitors', subtype: 'WEBSITE', account_id: '111' }));
    const deps = {
      assertReady: jest.fn().mockResolvedValue(undefined),
      listAccounts: jest.fn().mockResolvedValue([{ platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 't', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } }]),
      graph, secret: () => 's', now: () => NOW, consumedTokens: new Map(),
    } as unknown as MetaToolkitAudienceDeps;
    await expect(executeMetaToolkitAudience('u', { account_id: '111', action: 'DELETE', audience_id: '502' }, deps))
      .rejects.toThrow('Could not list ad sets: Meta request failed');
    expect(graph.mock.calls.every((c) => c[2] === 'GET')).toBe(true);
  });

  it('a split test is refused, and eligibility gives no verdict, when the studies cannot be read', async () => {
    const graph = jest.fn(async (_u: string, _a: string, _m: string, path: string) => (
      path === 'act_111/ad_studies' ? answer : { id: path, account_id: 'act_111', effective_status: 'ACTIVE' }));
    const deps = { graph, secret: () => 's', now: () => NOW, consumedTokens: new Map(), tokenOutcomes: new Map() } as unknown as MetaExperimentWriteDeps;
    const create = {
      name: 'T', end_time: NOW / 1000 + 15 * 86_400,
      cells: [{ name: 'A', treatment_percentage: 50, campaign_ids: ['11'] }, { name: 'B', treatment_percentage: 50, campaign_ids: ['12'] }],
    };
    const refusal = 'Could not read from Meta: Meta request failed. Nothing was changed.';
    await expect(runMetaExperimentWriteTool('ads_experiment_abtest_create_test', 'u', '111', create, deps)).rejects.toThrow(refusal);
    await expect(runMetaExperimentWriteTool('ads_experiment_check_eligibility', 'u', '111', { campaign_ids: ['11', '12'] }, deps)).rejects.toThrow(refusal);
    // The ownership check reads the same list: "not in the selected ad account" would be a wrong answer.
    await expect(runMetaExperimentWriteTool('ads_experiment_abtest_update_test', 'u', '111', { study_id: '77', name: 'New name' }, deps)).rejects.toThrow(refusal);
    expect(graph.mock.calls.every((c) => c[2] === 'GET')).toBe(true);
  });

  it('eligibility gives no verdict when a later page of studies cannot be read', async () => {
    const graph = jest.fn(async (_u: string, _a: string, _m: string, path: string, params: any) => {
      if (path !== 'act_111/ad_studies') return { id: path, account_id: 'act_111', effective_status: 'ACTIVE' };
      return params.after ? answer : { data: [], paging: { next: 'https://graph.example/next', cursors: { after: 'c1' } } };
    });
    const deps = { graph, secret: () => 's', now: () => NOW, consumedTokens: new Map(), tokenOutcomes: new Map() } as unknown as MetaExperimentWriteDeps;
    await expect(runMetaExperimentWriteTool('ads_experiment_check_eligibility', 'u', '111', { campaign_ids: ['11', '12'] }, deps))
      .rejects.toThrow('Could not read from Meta: Meta request failed. Nothing was changed.');
  });
});

describe('ENG-3543 an empty list still means "not in use"', () => {
  it('previews the product set delete and the catalog delete', async () => {
    const g = catalogGraph();
    await expect(runMetaCatalogWriteTool('meta_product_set_delete', 'u', '111', { product_set_id: '701' }, g.deps)).resolves.toMatchObject({ status: 'PREVIEW' });
    await expect(runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501' }, g.deps)).resolves.toMatchObject({ status: 'PREVIEW' });
  });
});
