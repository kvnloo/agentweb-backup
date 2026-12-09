// ENG-3268: shadow risk classification on Meta catalog delete previews (mocked Graph).
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn(), recordMcpWriteExecuted: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));

import { runMetaCatalogWriteTool, metaCatalogDeleteToCampaignChange, MetaCatalogWriteDeps } from '../mcp/metaToolkitCatalogWrites';

const notFound = () => Object.assign(new Error('Unsupported get request'), { metaError: { code: 100, message: 'Unsupported get request' } });

function graph(overrides: Record<string, any> = {}) {
  const nodes: Record<string, any> = {
    act_111: { business: { id: '900' } },
    '900/owned_product_catalogs': { data: [{ id: '501', name: 'Main', product_count: 3 }] },
    '900/client_product_catalogs': { data: [] },
    // owned product + set (catalog 501), foreign product + set (catalog 777)
    '601': { id: '601', retailer_id: 'sku1', name: 'Shoe', product_catalog: { id: '501' } },
    '602': { id: '602', retailer_id: 'x', name: 'Foreign', product_catalog: { id: '777' } },
    '701': { id: '701', name: 'All shoes', filter: '{"brand":{"i_contains":"acme"}}', product_count: 3, product_catalog: { id: '501' } },
    '702': { id: '702', name: 'Foreign set', filter: '{}', product_catalog: { id: '777' } },
    'act_111/adsets': { data: [{ id: 'as1', name: 'Paused', status: 'PAUSED', effective_status: 'PAUSED', promoted_object: { product_set_id: '701' } }] },
    '501/products': { data: [{ id: '601', retailer_id: 'sku1', name: 'Shoe' }] },
    ...overrides,
  };
  const deleted = new Set<string>();
  const reads: string[] = [];
  const writes: Array<{ method: string; path: string; params: Record<string, string> }> = [];
  const readGraph = jest.fn(async (_u: string, _a: string, path: string) => {
    reads.push(path);
    if (deleted.has(path)) throw notFound();
    const r = nodes[path];
    if (r === undefined) throw notFound();
    if (r instanceof Error) throw r;
    return r;
  });
  const writeGraph = jest.fn(async (_u: string, _a: string, method: 'POST' | 'DELETE', path: string, params: Record<string, string>) => {
    writes.push({ method, path, params });
    if (method === 'DELETE') { deleted.add(path); return { success: true }; }
    if (path === '501/products') { nodes['801'] = { id: '801', ...params, product_catalog: { id: '501' } }; return { id: '801' }; }
    if (path === '501/product_sets') { nodes['802'] = { id: '802', name: params.name, filter: params.filter, product_count: 1, product_catalog: { id: '501' } }; return { id: '802' }; }
    nodes[path] = { ...nodes[path], ...params };
    return { success: true };
  });
  const deps: MetaCatalogWriteDeps = {
    readGraph, writeGraph, secret: () => 'test-secret', now: () => 1_800_000_000_000,
    consumedTokens: new Map(), tokenOutcomes: new Map(),
  };
  return { deps, nodes, reads, writes, deleted, writeGraph };
}


describe('ENG-3268 catalog delete preview shadow risk', () => {
  it('product delete preview emits one irreversible delete classification', async () => {
    const g = graph();
    const shadow = jest.fn();
    const out: any = await runMetaCatalogWriteTool('meta_delete_product', 'u', 'act_111', { product_id: '601' }, { ...g.deps, shadowClassify: shadow });
    expect(out.status).toBe('PREVIEW');
    expect(shadow).toHaveBeenCalledTimes(1);
    const [change, cls] = shadow.mock.calls[0];
    expect(change).toMatchObject({ orgId: 'u', provider: 'meta_ads', objectId: '111:product:601', kind: 'delete', reversible: false, value: { catalog_id: '501' } });
    expect(cls.decision).not.toBe('execute');
  });

  it('set delete preview carries in-use ad set ids', async () => {
    const g = graph({ 'act_111/adsets': { data: [{ id: 'as9', name: 'Live', status: 'ACTIVE', promoted_object: { product_set_id: '701' } }] } });
    const shadow = jest.fn();
    await runMetaCatalogWriteTool('meta_product_set_delete', 'u', '111', { product_set_id: '701', confirm_in_use: true }, { ...g.deps, shadowClassify: shadow });
    expect(shadow.mock.calls[0][0]).toMatchObject({ objectId: '111:product_set:701', kind: 'delete', value: { catalog_id: '501', in_use_adset_ids: ['as9'], in_use_unknown: false } });
  });

  it('preview is identical with or without telemetry, and a throwing/rejecting classifier never breaks it', async () => {
    const base: any = await runMetaCatalogWriteTool('meta_delete_product', 'u', '111', { product_id: '601' }, graph().deps);
    const thrown: any = await runMetaCatalogWriteTool('meta_delete_product', 'u', '111', { product_id: '601' }, { ...graph().deps, shadowClassify: () => { throw new Error('x'); } });
    const rejected: any = await runMetaCatalogWriteTool('meta_delete_product', 'u', '111', { product_id: '601' }, { ...graph().deps, shadowClassify: () => Promise.reject(new Error('y')) });
    expect(thrown).toEqual(base);
    expect(rejected).toEqual(base);
  });

  it('confirm path emits nothing; create/update never classify', async () => {
    const g = graph();
    const { preview_token } = (await runMetaCatalogWriteTool('meta_delete_product', 'u', '111', { product_id: '601' }, g.deps)) as any;
    const shadow = jest.fn();
    const d = { ...g.deps, shadowClassify: shadow };
    const done: any = await runMetaCatalogWriteTool('meta_delete_product', 'u', '111', { product_id: '601', confirm: true, preview_token }, d);
    expect(done.success).toBe(true);
    await runMetaCatalogWriteTool('meta_update_product', 'u', '111', { product_id: '601', name: 'v2' }, { ...graph().deps, shadowClassify: shadow });
    expect(shadow).not.toHaveBeenCalled();
  });

  it('mapper strips act_ prefix', () => {
    expect(metaCatalogDeleteToCampaignChange('u', 'act_5', false, '9', '1').objectId).toBe('5:product:9');
  });
});
