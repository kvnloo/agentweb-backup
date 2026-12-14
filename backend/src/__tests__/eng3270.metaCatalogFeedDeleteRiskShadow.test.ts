// ENG-3270 (child of ENG-1970): catalog / feed / feed-rule delete PREVIEWS are shadow-classified
// by the campaign risk policy. Telemetry only: never changes the preview, never runs on confirm.
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { runMetaCatalogFeedTool, metaCatalogFeedDeleteToCampaignChange, MetaCatalogFeedDeps } from '../mcp/metaToolkitCatalogFeeds';

const NOW = Date.parse('2026-12-09T03:00:00Z');

function deps(shadowClassify?: MetaCatalogFeedDeps['shadowClassify']) {
  const nodes: Record<string, any> = {
    act_111: { business: { id: '900' } },
    'act_111/campaigns': { data: [] },
    'act_111/adsets': { data: [] },
    '900/owned_product_catalogs': { data: [{ id: '501', name: 'Main' }] },
    '900/client_product_catalogs': { data: [] },
    '501/product_feeds': { data: [{ id: '71', name: 'Daily', product_count: 10 }] },
    '501/product_sets': { data: [] },
    '71/rules': { data: [{ id: '9001', attribute: 'price', rule_type: 'fallback_rule' }] },
  };
  const writeGraph = jest.fn(async (_u: string, _a: string, _m: 'POST' | 'DELETE', path: string) => {
    for (const k of Object.keys(nodes)) if (Array.isArray(nodes[k]?.data)) nodes[k] = { data: nodes[k].data.filter((x: any) => x.id !== path) };
    return { success: true };
  });
  const d: MetaCatalogFeedDeps = {
    readGraph: jest.fn(async (_u: string, _a: string, path: string) => {
      if (nodes[path] === undefined) throw Object.assign(new Error('not found'), { metaError: { code: 100, message: 'not found' } });
      return nodes[path];
    }),
    writeGraph, secret: () => 's', now: () => NOW, consumedTokens: new Map(), tokenOutcomes: new Map(), shadowClassify,
  };
  return { d, writeGraph };
}

const CASES = [
  { tool: 'meta_catalog_delete' as const, args: { catalog_id: '501' }, objectId: '111:catalog:501' },
  { tool: 'meta_product_feed_delete' as const, args: { catalog_id: '501', feed_id: '71' }, objectId: '111:product_feed:71' },
  { tool: 'meta_feed_rule_delete' as const, args: { catalog_id: '501', feed_id: '71', rule_id: '9001' }, objectId: '111:feed_rule:9001' },
];

describe('ENG-3270 catalog-feed delete risk shadow', () => {
  it.each(CASES)('$tool preview is classified high / reject (no standing authorization), irreversible delete', async ({ tool, args, objectId }) => {
    const hook = jest.fn();
    const { d, writeGraph } = deps(hook);
    const preview: any = await runMetaCatalogFeedTool(tool, 'u1', 'act_111', args, d);
    expect(preview.preview_token).toEqual(expect.any(String));
    expect(writeGraph).not.toHaveBeenCalled();
    expect(hook).toHaveBeenCalledTimes(1);
    const [change, c] = hook.mock.calls[0];
    expect(change).toMatchObject({ orgId: 'u1', provider: 'meta_ads', kind: 'delete', reversible: false, objectId });
    expect(c).toMatchObject({ risk: 'high', decision: 'reject' });
  });

  it.each(CASES)('$tool: sync throw or async rejection in the hook never alters the preview', async ({ tool, args }) => {
    const base: any = await runMetaCatalogFeedTool(tool, 'u1', 'act_111', args, deps(jest.fn()).d);
    const thrown: any = await runMetaCatalogFeedTool(tool, 'u1', 'act_111', args, deps(() => { throw new Error('boom'); }).d);
    const rejected: any = await runMetaCatalogFeedTool(tool, 'u1', 'act_111', args, deps(() => Promise.reject(new Error('later'))).d);
    expect(thrown).toEqual(base);
    expect(rejected).toEqual(base);
  });

  it('confirm path does not call the hook and still deletes', async () => {
    const hook = jest.fn();
    const { d, writeGraph } = deps(hook);
    const args = { catalog_id: '501', feed_id: '71', rule_id: '9001' };
    const p: any = await runMetaCatalogFeedTool('meta_feed_rule_delete', 'u1', 'act_111', args, d);
    hook.mockClear();
    const done: any = await runMetaCatalogFeedTool('meta_feed_rule_delete', 'u1', 'act_111', { ...args, confirm: true, preview_token: p.preview_token }, d);
    expect(done).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(writeGraph).toHaveBeenCalledTimes(1);
    expect(hook).not.toHaveBeenCalled();
  });

  it('non-delete tools map to no change', () => {
    expect(metaCatalogFeedDeleteToCampaignChange('meta_catalog_update', 'u', '111', { catalogId: '501' })).toBeNull();
  });
});
