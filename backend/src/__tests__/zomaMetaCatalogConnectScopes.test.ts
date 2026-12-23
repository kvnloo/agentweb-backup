/**
 * The Meta connect link asks for the catalog permissions only on Zoma's own links (zoma state claim), only
 * for users the catalog gate lets in (AgentWeb admins until Meta App Review). The portal's link never does.
 */
jest.mock('../utils/secretsManager', () => ({
  ...jest.requireActual('../utils/secretsManager'),
  getMetaCredentials: async () => ({ clientId: 'client' }),
}));
const mockGetUser = jest.fn();
jest.mock('../services/db', () => ({ userDb: { getUserByIdConsistent: (id: string) => mockGetUser(id) } }));

import { buildMetaConnectUrl } from '../services/metaConnectUrl';
import { zomaMcpStateClaims } from '../mcp/zomaSetupLinks';
import { __resetMetaCatalogAccessCache } from '../mcp/zomaCatalogAccess';

const scopesOf = (url: string) => (new URL(url).searchParams.get('scope') ?? '').split(',');

describe('catalog permissions on the Meta connect link', () => {
  const saved = process.env.ZOMA_META_CATALOGS;
  beforeEach(() => {
    __resetMetaCatalogAccessCache();
    delete process.env.ZOMA_META_CATALOGS;
    mockGetUser.mockReset();
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.ZOMA_META_CATALOGS;
    else process.env.ZOMA_META_CATALOGS = saved;
  });

  it('Zoma link, AgentWeb admin: asks for business_management and catalog_management', async () => {
    mockGetUser.mockResolvedValue({ userId: 'a', isAdmin: true });
    const scopes = scopesOf(await buildMetaConnectUrl('a', 'marketing', zomaMcpStateClaims('meta')));
    expect(scopes).toEqual(expect.arrayContaining(['ads_management', 'ads_read', 'business_management', 'catalog_management']));
  });

  it('Zoma link, non-admin with zomaMetaCatalogs (App Review reviewer login): asks for both catalog permissions', async () => {
    mockGetUser.mockResolvedValue({ userId: 'r', isAdmin: false, zomaMetaCatalogs: true });
    const scopes = scopesOf(await buildMetaConnectUrl('r', 'marketing', zomaMcpStateClaims('meta')));
    expect(scopes).toEqual(expect.arrayContaining(['ads_management', 'ads_read', 'business_management', 'catalog_management']));
  });

  it('Zoma link, customer: unchanged', async () => {
    mockGetUser.mockResolvedValue({ userId: 'c', isAdmin: false });
    const scopes = scopesOf(await buildMetaConnectUrl('c', 'marketing', zomaMcpStateClaims('meta')));
    expect(scopes).toContain('ads_management');
    expect(scopes).not.toContain('business_management');
    expect(scopes).not.toContain('catalog_management');
  });

  it('portal link (no zoma claim), even for an admin: unchanged, and no user read', async () => {
    mockGetUser.mockResolvedValue({ userId: 'a', isAdmin: true });
    const scopes = scopesOf(await buildMetaConnectUrl('a', 'marketing'));
    expect(scopes).not.toContain('business_management');
    expect(mockGetUser).not.toHaveBeenCalled();
  });

  it('ZOMA_META_CATALOGS=on: every Zoma link asks for them', async () => {
    process.env.ZOMA_META_CATALOGS = 'on';
    mockGetUser.mockResolvedValue({ userId: 'c', isAdmin: false });
    const scopes = scopesOf(await buildMetaConnectUrl('c', 'marketing', zomaMcpStateClaims('meta')));
    expect(scopes).toEqual(expect.arrayContaining(['business_management', 'catalog_management']));
  });
});
