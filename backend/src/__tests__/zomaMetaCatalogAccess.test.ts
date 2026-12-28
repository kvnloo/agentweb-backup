/**
 * Meta product catalogs in Zoma: on for everyone (ZOMA_META_CATALOGS=off: admins only), held back from the
 * directories still reviewing Zoma; only a catalog tool's reconnect link asks for the catalog permissions; a call without them
 * says how to fix it; meta_catalog_delete is preview → confirm, in-use guarded and verified.
 */
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../mcp/oauth/oauthService', () => ({
  mcpOAuthService: { validateAccessToken: jest.fn(), getClient: jest.fn() },
}));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn(), recordMcpWriteExecuted: jest.fn(), recordMcpToolFailed: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));

import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import { MetaToolkitRefusal } from '../mcp/metaToolkitManifest';
import { ZomaNotReadyError } from '../mcp/zomaOnboarding';
import { runMetaCatalogFeedTool, type MetaCatalogFeedDeps } from '../mcp/metaToolkitCatalogFeeds';
import {
  __resetMetaCatalogAccessCache, isMetaCatalogReconnectRefusal, metaCatalogReconnectMessage,
  metaCatalogsEnabledForUserId, metaCatalogsOfferedTo, metaMarketingScopesFor,
} from '../mcp/zomaCatalogAccess';
import { ZOMA_UNAVAILABLE_TOOLS, withoutUnavailableTools, zomaUnavailableToolMessage } from '../mcp/zomaUnavailableTools';
import { zomaErrorNextStep } from '../mcp/zomaNextStep';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { toolkitManifest } = require('../routes/metaToolkit');

const META_PERMISSION_ERROR = '(#100) Requires business_management permission to access the field.';
const NOW = Date.parse('2026-12-08T12:00:00Z');

beforeEach(() => __resetMetaCatalogAccessCache());

const OFF = { ZOMA_META_CATALOGS: 'off' } as NodeJS.ProcessEnv;

describe('who gets the catalog tools', () => {
  const admin = async () => ({ isAdmin: true });
  const customer = async () => ({ isAdmin: false });

  it('everyone; with ZOMA_META_CATALOGS=off, AgentWeb admins only', async () => {
    expect(await metaCatalogsEnabledForUserId('a', OFF, admin)).toBe(true);
    expect(await metaCatalogsEnabledForUserId('c', OFF, customer)).toBe(false);
    expect(await metaCatalogsEnabledForUserId('c', {}, customer)).toBe(true);
    expect(await metaCatalogsEnabledForUserId(undefined, OFF)).toBe(false);
    expect(await metaCatalogsEnabledForUserId('x', OFF, async () => undefined)).toBe(false);
  });

  it('a non-admin with zomaMetaCatalogs (the App Review reviewer login) gets them; the flag must be exactly true', async () => {
    expect(await metaCatalogsEnabledForUserId('r', OFF, async () => ({ isAdmin: false, zomaMetaCatalogs: true }))).toBe(true);
    expect(await metaCatalogsEnabledForUserId('s', OFF, async () => ({ isAdmin: false, zomaMetaCatalogs: false }))).toBe(false);
    expect(await metaCatalogsEnabledForUserId('t', OFF, async () => ({ zomaMetaCatalogs: 'true' as unknown as boolean }))).toBe(false);
  });

  it('a failed user read fails closed and is not cached', async () => {
    const load = jest.fn().mockRejectedValueOnce(new Error('dynamo down')).mockResolvedValueOnce({ isAdmin: true });
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await metaCatalogsEnabledForUserId('a', OFF, load)).toBe(false);
    expect(await metaCatalogsEnabledForUserId('a', OFF, load)).toBe(true);
    spy.mockRestore();
  });

  it('caches per user for five minutes', async () => {
    const load = jest.fn().mockResolvedValue({ isAdmin: true });
    let t = NOW;
    await metaCatalogsEnabledForUserId('a', OFF, load, () => t);
    t += 4 * 60_000;
    await metaCatalogsEnabledForUserId('a', OFF, load, () => t);
    expect(load).toHaveBeenCalledTimes(1);
    t += 2 * 60_000;
    await metaCatalogsEnabledForUserId('a', OFF, load, () => t);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('a caller from a directory still reviewing Zoma does not get them, unless an admin or flagged', async () => {
    for (const directoryClient of ['claude', 'chatgpt'] as const) {
      __resetMetaCatalogAccessCache();
      expect(await metaCatalogsOfferedTo({ userId: 'c', directoryClient }, {}, customer)).toBe(false);
      expect(await metaCatalogsOfferedTo({ userId: 'a', directoryClient }, {}, admin)).toBe(true);
      expect(await metaCatalogsOfferedTo({ userId: 'x', directoryClient }, {}, async () => { throw new Error('down'); })).toBe(false);
    }
    expect(await metaCatalogsOfferedTo({ userId: 'c' }, {}, customer)).toBe(true);
    expect(await metaCatalogsOfferedTo({ userId: 'c' }, OFF, customer)).toBe(false);
  });

  it('tools/list: catalog tools only where on; Ad Library never', () => {
    const tools = [{ name: 'meta_list_catalogs' }, { name: 'meta_catalog_delete' }, { name: 'ads_library_search' }, { name: 'meta_ads_read' }];
    expect(withoutUnavailableTools(tools).map((t) => t.name)).toEqual(['meta_ads_read']);
    expect(withoutUnavailableTools(tools, true).map((t) => t.name)).toEqual(['meta_list_catalogs', 'meta_catalog_delete', 'meta_ads_read']);
    expect(zomaUnavailableToolMessage('ads_library_search', true)).toMatch(/Ad Library/);
    expect(ZOMA_UNAVAILABLE_TOOLS.has('meta_catalog_delete')).toBe(true);

    const listed = (on: boolean) => toolkitManifest(true, on).map((t: any) => t.name);
    expect(listed(false)).not.toContain('meta_catalog_delete');
    expect(listed(true)).toEqual(expect.arrayContaining(['meta_list_catalogs', 'meta_catalog_delete', 'meta_product_create', 'ads_get_pages_for_business']));
    expect(listed(true)).not.toContain('ads_library_search');
    const del = toolkitManifest(true, true).find((t: any) => t.name === 'meta_catalog_delete');
    expect(del.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});

describe('a catalog connect link asks for the catalog permissions only where catalogs are on', () => {
  const base = ['ads_management', 'ads_read', 'pages_show_list', 'pages_read_engagement'];
  it('adds business_management + catalog_management, once', async () => {
    expect(await metaMarketingScopesFor('a', base, async () => true)).toEqual([...base, 'business_management', 'catalog_management']);
    expect(await metaMarketingScopesFor('a', [...base, 'business_management'], async () => true)).toEqual([...base, 'business_management', 'catalog_management']);
  });
  it('unchanged for everyone else, and when the gate throws', async () => {
    expect(await metaMarketingScopesFor('c', base, async () => false)).toEqual(base);
    expect(await metaMarketingScopesFor('c', base, async () => { throw new Error('x'); })).toEqual(base);
  });
});

function makeGatewayDeps(over: Partial<Record<string, unknown>> = {}) {
  const raw = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }),
    validateOAuthToken: jest.fn().mockResolvedValue({ userId: 'u1', clientId: 'c1' }),
    listAccounts: jest.fn().mockResolvedValue([
      { platform: 'meta', account_id: '111', config: { account_type: 'ad_account', ad_account_id: '111', access_token: 'x' } },
    ]),
    execute: jest.fn().mockResolvedValue({ rows: [] }),
    recordUsage: jest.fn().mockResolvedValue(undefined),
    recordWrite: jest.fn().mockResolvedValue(undefined),
    recordFailure: jest.fn().mockResolvedValue(undefined),
    reportBillableCall: jest.fn().mockResolvedValue(undefined),
    now: () => NOW,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
    getOAuthClientRedirectUris: jest.fn().mockResolvedValue(['https://claude.ai/api/mcp/auth_callback']),
    runCatalogTool: jest.fn().mockResolvedValue({ catalogs: [] }),
    metaCatalogsEnabledFor: jest.fn().mockResolvedValue(true),
    assertCatalogWriteReady: jest.fn().mockResolvedValue(undefined),
    catalogReconnectLink: jest.fn().mockResolvedValue('https://www.facebook.com/v23.0/dialog/oauth?x=1'),
    ...over,
  };
  return { deps: raw as unknown as MetaToolkitGatewayDeps, raw };
}

describe('gateway', () => {
  const call = (deps: MetaToolkitGatewayDeps) => handleMetaToolkitCall({ authorization: 'Bearer oauth_fixture', toolName: 'meta_list_catalogs', args: { account_id: '111' } }, deps);

  it('a customer is refused before any Meta call', async () => {
    const { deps, raw } = makeGatewayDeps({ metaCatalogsEnabledFor: jest.fn().mockResolvedValue(false) });
    await expect(call(deps)).rejects.toThrow(/not available in this app yet/);
    expect(raw.runCatalogTool).not.toHaveBeenCalled();
  });

  it('an admin reaches the catalog tool', async () => {
    const { deps, raw } = makeGatewayDeps();
    await expect(call(deps)).resolves.toEqual({ catalogs: [] });
    expect(raw.runCatalogTool).toHaveBeenCalledTimes(1);
  });

  it("a connection without the permissions gets the reconnect link, not Meta's raw error", async () => {
    const { deps, raw } = makeGatewayDeps({
      runCatalogTool: jest.fn().mockRejectedValue(new MetaToolkitRefusal(`Could not read catalogs from Meta: ${META_PERMISSION_ERROR}.`)),
    });
    const error: any = await call(deps).catch((e) => e);
    expect(error).toBeInstanceOf(MetaToolkitRefusal);
    expect(error.message).toBe(metaCatalogReconnectMessage('https://www.facebook.com/v23.0/dialog/oauth?x=1'));
    expect(raw.catalogReconnectLink).toHaveBeenCalledWith('u1');
    expect(raw.reportBillableCall).not.toHaveBeenCalled();
  });

  it('a write Meta refused in-band for a missing permission also gets the reconnect link', async () => {
    const { deps } = makeGatewayDeps({
      runCatalogFeedTool: jest.fn().mockResolvedValue({ status: 'FAILED', success: false, message: 'Meta refused the catalog delete: (#200) Requires catalog_management permission to manage the object.' }),
    });
    const error: any = await handleMetaToolkitCall({ authorization: 'Bearer oauth_fixture', toolName: 'meta_catalog_delete', args: { account_id: '111', catalog_id: '501' } }, deps).catch((e) => e);
    expect(error).toBeInstanceOf(MetaToolkitRefusal);
    expect(isMetaCatalogReconnectRefusal(error.message)).toBe(true);
  });

  it.each([
    ['meta_catalog_create', { name: 'Shop' }, 'runCatalogFeedTool'],
    ['meta_product_create', { catalog_id: '501' }, 'runCatalogWriteTool'],
    ['meta_event_source_connect', { catalog_id: '501', pixel_id: '41' }, 'runEventSourceTool'],
  ])('%s: refused when the account is not ready for changes, before the tool runs', async (toolName, args, runner) => {
    const run = jest.fn();
    const { deps } = makeGatewayDeps({ [runner]: run, assertCatalogWriteReady: jest.fn().mockRejectedValue(new ZomaNotReadyError('No payment method on file, so no change was made.')) });
    const error: any = await handleMetaToolkitCall({ authorization: 'Bearer oauth_fixture', toolName, args: { account_id: '111', ...args } }, deps).catch((e) => e);
    expect(error).toBeInstanceOf(MetaToolkitRefusal);
    expect(error.message).toMatch(/No payment method on file/);
    expect(run).not.toHaveBeenCalled();
  });

  it('a read does not need the readiness check', async () => {
    const { deps, raw } = makeGatewayDeps({ assertCatalogWriteReady: jest.fn().mockRejectedValue(new ZomaNotReadyError('no')) });
    await expect(call(deps)).resolves.toEqual({ catalogs: [] });
    expect((raw as any).assertCatalogWriteReady).not.toHaveBeenCalled();
  });

  it('other Meta errors pass through unchanged', async () => {
    const { deps } = makeGatewayDeps({ runCatalogTool: jest.fn().mockRejectedValue(new MetaToolkitRefusal('Could not read catalogs from Meta: rate limited.')) });
    await expect(call(deps)).rejects.toThrow('Could not read catalogs from Meta: rate limited.');
  });

  it('the reconnect refusal routes to the link, not to zoma_status or Business settings', () => {
    const message = metaCatalogReconnectMessage(undefined);
    expect(isMetaCatalogReconnectRefusal(message)).toBe(true);
    expect(message).toMatch(/Nothing was read or changed/);
    expect(zomaErrorNextStep(message)).toMatch(/reconnect link/);
  });
});

function graph() {
  const nodes: Record<string, any> = {
    act_111: { business: { id: '900' } },
    '900/owned_product_catalogs': { data: [{ id: '501', name: 'Main', product_count: 12 }] },
    '900/client_product_catalogs': { data: [{ id: '601', name: 'Shared' }] },
    '501/product_feeds': { data: [{ id: '71', name: 'Daily' }] },
    '501/product_sets': { data: [{ id: '801', name: 'All' }, { id: '802', name: 'Shoes' }] },
    'act_111/campaigns': { data: [{ id: 'c1', name: 'Other', status: 'ACTIVE', promoted_object: { product_catalog_id: '999' } }] },
    'act_111/adsets': { data: [{ id: 'as1', name: 'Paused DPA', status: 'PAUSED', effective_status: 'PAUSED', promoted_object: { product_set_id: '801' } }] },
  };
  const writes: Array<{ method: string; path: string; params: Record<string, string> }> = [];
  const readGraph = jest.fn(async (_u: string, _a: string, path: string) => {
    const r = nodes[path];
    if (r === undefined) throw Object.assign(new Error('not found'), { metaError: { code: 100, message: 'not found' } });
    return r;
  });
  const writeGraph = jest.fn(async (_u: string, _a: string, method: 'POST' | 'DELETE', path: string, params: Record<string, string>) => {
    writes.push({ method, path, params });
    if (method === 'DELETE') nodes['900/owned_product_catalogs'] = { data: nodes['900/owned_product_catalogs'].data.filter((c: any) => c.id !== path) };
    return { success: true };
  });
  const deps: MetaCatalogFeedDeps = { readGraph, writeGraph, secret: () => 's', now: () => NOW, consumedTokens: new Map(), tokenOutcomes: new Map() };
  return { deps, nodes, writes };
}

describe('meta_catalog_delete', () => {
  it('previews (name, counts, cannot be undone), then deletes on confirm, verified by read-back', async () => {
    const g = graph();
    const preview: any = await runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501' }, g.deps);
    expect(preview.preview).toMatch(/Delete catalog 501 \("Main", 12 products, 2 product set\(s\), 1 feed\(s\)\)/);
    expect(preview.preview).toMatch(/cannot be undone/);
    expect(g.writes).toEqual([]);
    const done: any = await runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501', confirm: true, preview_token: preview.preview_token }, g.deps);
    expect(done).toMatchObject({ success: true, verification: 'CONFIRMED', id: '501' });
    expect(g.writes).toEqual([{ method: 'DELETE', path: '501', params: {} }]); // Meta's live-product-set block stays on
  });

  it('refuses shared or unknown catalogs without writing', async () => {
    const g = graph();
    await expect(runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '601' }, g.deps)).rejects.toThrow(/shared/);
    await expect(runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '777' }, g.deps)).rejects.toThrow(/not available/);
    expect(g.writes).toEqual([]);
  });

  it.each([
    ['an ACTIVE campaign promoting the catalog', 'act_111/campaigns', { data: [{ id: 'c9', name: 'Catalog sales', status: 'ACTIVE', promoted_object: { product_catalog_id: '501' } }] }],
    ['an ACTIVE ad set promoting one of its product sets', 'act_111/adsets', { data: [{ id: 'as9', name: 'DPA', effective_status: 'ACTIVE', promoted_object: { product_set_id: '802' } }] }],
  ])('in use by %s: refused unless confirm_in_use, which overrides Meta\'s block', async (_label, path, value) => {
    const g = graph();
    g.nodes[path] = value;
    await expect(runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501' }, g.deps)).rejects.toThrow(/ACTIVE campaign\(s\) \/ ad set\(s\).*Nothing was changed/);
    const preview: any = await runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501', confirm_in_use: true }, g.deps);
    expect(preview.preview).toMatch(/will stop delivering/);
    const done: any = await runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501', confirm_in_use: true, confirm: true, preview_token: preview.preview_token }, g.deps);
    expect(done.verification).toBe('CONFIRMED');
    expect(g.writes).toEqual([{ method: 'DELETE', path: '501', params: { allow_delete_catalog_with_live_product_set: 'true' } }]);
  });

  it('a token from a preview without confirm_in_use cannot confirm with it', async () => {
    const g = graph();
    const preview: any = await runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501' }, g.deps);
    const res: any = await runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501', confirm_in_use: true, confirm: true, preview_token: preview.preview_token }, g.deps);
    expect(res.status).toBe('PREVIEW_MISMATCH');
    expect(g.writes).toEqual([]);
  });

  it('more than 100 product sets: cannot prove unused, refused unless confirm_in_use', async () => {
    const g = graph();
    g.nodes['501/product_sets'] = { data: [{ id: '801' }], paging: { next: 'https://graph.facebook.com/next' } };
    await expect(runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501' }, g.deps)).rejects.toThrow(/more than 100 product sets/);
  });

  it('the confirm_in_use preview says ads in other ad accounts of the business can stop too', async () => {
    const g = graph();
    const preview: any = await runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501', confirm_in_use: true }, g.deps);
    expect(preview.preview).toMatch(/OTHER ad accounts of this business/);
  });

  it('cannot prove unused (paged scan): refused unless confirm_in_use', async () => {
    const g = graph();
    g.nodes['act_111/adsets'] = { data: [], paging: { next: 'https://graph.facebook.com/next' } };
    await expect(runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501' }, g.deps)).rejects.toThrow(/could not prove catalog 501 is unused/);
  });

  it('Meta refusing the delete is reported, not confirmed', async () => {
    const g = graph();
    (g.deps.writeGraph as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('x'), { metaError: { code: 3970, message: 'You must be assigned as an admin of this product catalog before you can delete it.' } }));
    const preview: any = await runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501' }, g.deps);
    const res: any = await runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501', confirm: true, preview_token: preview.preview_token }, g.deps);
    expect(res).toMatchObject({ success: false, status: 'FAILED' });
    expect(res.message).toMatch(/admin of this product catalog/);
  });

  it('read-back still listing the catalog is a MISMATCH', async () => {
    const g = graph();
    (g.deps.writeGraph as jest.Mock).mockResolvedValueOnce({ success: true }); // Meta says yes, catalog stays
    const preview: any = await runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501' }, g.deps);
    const res: any = await runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501', confirm: true, preview_token: preview.preview_token }, g.deps);
    expect(res.verification).toBe('MISMATCH');
  });

  it('confirm_in_use only on this tool, and only a boolean', async () => {
    const g = graph();
    await expect(runMetaCatalogFeedTool('meta_catalog_update', 'u', '111', { catalog_id: '501', name: 'x', confirm_in_use: true }, g.deps)).rejects.toThrow(/only to meta_catalog_delete/);
    await expect(runMetaCatalogFeedTool('meta_catalog_delete', 'u', '111', { catalog_id: '501', confirm_in_use: 'yes' }, g.deps)).rejects.toThrow(/true or false/);
  });
});
