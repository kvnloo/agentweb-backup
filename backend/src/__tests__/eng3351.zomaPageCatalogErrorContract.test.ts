/**
 * ENG-3351 — contract tests for Zoma's Meta page-access refusal, catalog-access guard and error shape.
 * Pure: no network, no database (catalog subject loader is injected).
 */
import {
  META_BUSINESS_PAGES_SETTINGS_URL,
  META_CREATE_PAGE_URL,
  metaHasNoPageAtAll,
  metaPageAccessFixSteps,
  metaPageAccessRefusalText,
} from '../mcp/metaPageAccessRefusal';
import {
  META_CATALOG_SCOPES,
  ZOMA_META_CATALOGS,
  __resetMetaCatalogAccessCache,
  isMetaCatalogReconnectRefusal,
  isMissingCatalogPermission,
  metaCatalogReconnectMessage,
  metaCatalogsEnabledForUserId,
  metaCatalogsOnForEveryone,
  metaMarketingScopesFor,
} from '../mcp/zomaCatalogAccess';
import { ZomaNotReadyError } from '../mcp/zomaErrors';
import { getMetaAdsNoPagesMessage } from '../utils/metaAdsScope';

describe('ENG-3351 AC1: metaPageAccessRefusal', () => {
  it('detects "no page at all" from the probe and respects a recorded existing-ads page', () => {
    expect(metaHasNoPageAtAll({ accessible_page_ids: [] } as any)).toBe(true);
    expect(metaHasNoPageAtAll({ meta_page_count: 0 } as any)).toBe(true);
    expect(metaHasNoPageAtAll({ accessible_page_ids: ['p1'] } as any)).toBe(false);
    expect(metaHasNoPageAtAll({ accessible_page_ids: [], existing_ads_page_id: 'p9' } as any)).toBe(false);
    // Incomplete probe is not proof of zero pages.
    expect(metaHasNoPageAtAll({ accessible_page_ids: [], meta_pages_incomplete: true } as any)).toBe(false);
    expect(metaHasNoPageAtAll(undefined)).toBe(false);
  });

  it('no-page fix steps start with page creation and embed the link when given', () => {
    const steps = metaPageAccessFixSteps({ noPage: true, link: 'https://x/connect' });
    expect(steps).toHaveLength(4);
    expect(steps[0]).toContain(META_CREATE_PAGE_URL);
    expect(steps[1]).toContain('https://x/connect');
    expect(metaPageAccessFixSteps({ noPage: true })[1]).toContain('zoma_status');
  });

  it('page-access fix steps name the page and Business Settings URL', () => {
    const steps = metaPageAccessFixSteps({ pageId: '123' });
    expect(steps[0]).toContain('Facebook Page 123');
    expect(steps[0]).toContain(META_BUSINESS_PAGES_SETTINGS_URL);
    expect(steps[1]).toContain('zoma_status');
    expect(metaPageAccessFixSteps()[0]).toContain('the Facebook Page you advertise from');
  });

  it('refusal text is structured: canonical problem, nothing-sent line, numbered steps, no raw Graph error', () => {
    const cfg = { accessible_page_ids: [] } as any;
    const text = metaPageAccessRefusalText(cfg, { link: 'https://x/l' });
    const lines = text.split('\n');
    expect(lines[0]).toBe(getMetaAdsNoPagesMessage(cfg));
    expect(lines[1]).toBe('Nothing was sent to Meta. Reading campaigns and reports still works.');
    expect(lines).toContain('To fix it:');
    expect(text).toMatch(/^1\. .*pages\/create/m);
    expect(text).toMatch(/^4\. Tell me when it is done/m);
    expect(text).not.toMatch(/OAuthException|\(#\d+\)|fbtrace_id/);
  });

  it('a requested page different from the recorded one names only the requested page', () => {
    const text = metaPageAccessRefusalText({ existing_ads_page_id: 'old' } as any, { pageId: 'new' });
    expect(text.split('\n')[0]).toContain('Facebook Page new');
    expect(text).not.toContain('old');
  });

  it('falls back to the recorded existing-ads page for the fix steps', () => {
    const text = metaPageAccessRefusalText({ existing_ads_page_id: 'p7' } as any);
    expect(text).toContain('Facebook Page p7');
  });
});

describe('ENG-3351 AC2: zomaCatalogAccess fails closed', () => {
  beforeEach(() => __resetMetaCatalogAccessCache());

  it('on for everyone unless switched off', () => {
    expect(metaCatalogsOnForEveryone({ [ZOMA_META_CATALOGS]: ' ON ' } as any)).toBe(true);
    expect(metaCatalogsOnForEveryone({ [ZOMA_META_CATALOGS]: ' Off ' } as any)).toBe(false);
    expect(metaCatalogsOnForEveryone({} as any)).toBe(true);
  });

  it('denies missing user, non-admin, and loader failure; allows admin / flagged user', async () => {
    const env = { [ZOMA_META_CATALOGS]: 'off' } as any;
    expect(await metaCatalogsEnabledForUserId(undefined, env, jest.fn())).toBe(false);
    expect(await metaCatalogsEnabledForUserId('u1', env, async () => ({}))).toBe(false);
    expect(await metaCatalogsEnabledForUserId('u2', env, async () => undefined)).toBe(false);
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(await metaCatalogsEnabledForUserId('u3', env, async () => { throw new Error('boom'); })).toBe(false);
    err.mockRestore();
    expect(await metaCatalogsEnabledForUserId('u4', env, async () => ({ isAdmin: true }))).toBe(true);
    expect(await metaCatalogsEnabledForUserId('u5', env, async () => ({ zomaMetaCatalogs: true }))).toBe(true);
  });

  it('loader failure is not cached; success is cached within TTL', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const load = jest.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue({ isAdmin: true });
    let t = 0;
    const now = () => t;
    expect(await metaCatalogsEnabledForUserId('u', { [ZOMA_META_CATALOGS]: 'off' } as any, load, now)).toBe(false);
    expect(await metaCatalogsEnabledForUserId('u', { [ZOMA_META_CATALOGS]: 'off' } as any, load, now)).toBe(true);
    t = 60_000;
    expect(await metaCatalogsEnabledForUserId('u', { [ZOMA_META_CATALOGS]: 'off' } as any, load, now)).toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
    err.mockRestore();
  });

  it('scopes add catalog permissions only when enabled, without duplicates, and fail closed on error', async () => {
    const base = ['ads_read', 'business_management'];
    expect(await metaMarketingScopesFor('u', base, async () => true)).toEqual(['ads_read', 'business_management', 'catalog_management']);
    expect(await metaMarketingScopesFor('u', base, async () => false)).toEqual(base);
    expect(await metaMarketingScopesFor('u', base, async () => { throw new Error('x'); })).toEqual(base);
    expect(META_CATALOG_SCOPES).toEqual(['business_management', 'catalog_management']);
  });

  it('maps Meta missing-permission errors to a structured reconnect refusal', () => {
    expect(isMissingCatalogPermission('(#100) Requires business_management permission to access the field.')).toBe(true);
    expect(isMissingCatalogPermission('Requires CATALOG_MANAGEMENT permission')).toBe(true);
    expect(isMissingCatalogPermission('(#100) Invalid parameter')).toBe(false);
    const withLink = metaCatalogReconnectMessage('https://x/c');
    expect(withLink).toContain('Nothing was read or changed.');
    expect(withLink).toContain('https://x/c');
    expect(withLink).not.toContain('(#100)');
    expect(metaCatalogReconnectMessage(undefined)).toContain('zoma_status');
    expect(isMetaCatalogReconnectRefusal(withLink)).toBe(true);
    expect(isMetaCatalogReconnectRefusal('(#100) Requires business_management permission')).toBe(false);
  });
});

describe('ENG-3351 AC3: zomaErrors shape', () => {
  it('ZomaNotReadyError is a named Error carrying only the given message', () => {
    const e = new ZomaNotReadyError('Connect Meta first.');
    expect(e).toBeInstanceOf(Error);
    expect(e).toBeInstanceOf(ZomaNotReadyError);
    expect(e.name).toBe('ZomaNotReadyError');
    expect(e.message).toBe('Connect Meta first.');
    expect(JSON.stringify({ name: e.name, message: e.message })).toBe('{"name":"ZomaNotReadyError","message":"Connect Meta first."}');
  });
});
