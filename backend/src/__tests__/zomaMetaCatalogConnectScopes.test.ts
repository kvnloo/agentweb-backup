/**
 * Only the link a catalog tool hands out (META_CATALOG_STATE) asks for the catalog permissions, and only for users
 * the catalog gate lets in. Zoma's normal connect link and the portal's never do, so nobody is asked for access to
 * their business unless they use catalogs.
 */
jest.mock('../utils/secretsManager', () => ({
  ...jest.requireActual('../utils/secretsManager'),
  getMetaCredentials: async () => ({ clientId: 'client' }),
}));
const mockGetUser = jest.fn();
jest.mock('../services/db', () => ({ userDb: { getUserByIdConsistent: (id: string) => mockGetUser(id) } }));

import jwt from 'jsonwebtoken';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { buildMetaConnectUrl } from '../services/metaConnectUrl';
import { zomaMcpStateClaims } from '../mcp/zomaSetupLinks';
import { __resetMetaCatalogAccessCache, META_CATALOG_STATE } from '../mcp/zomaCatalogAccess';
import { buildZomaMcpMetaConnectUrl } from '../mcp/zomaDeviceFlow';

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

  const CATALOG = ['business_management', 'catalog_management'];
  const catalogLink = (userId: string) => buildMetaConnectUrl(userId, 'marketing', { ...zomaMcpStateClaims('meta'), ...META_CATALOG_STATE });

  it("a catalog tool's link, any customer: asks for both catalog permissions on top of the normal ones", async () => {
    mockGetUser.mockResolvedValue({ userId: 'c', isAdmin: false });
    const normal = scopesOf(await buildMetaConnectUrl('c', 'marketing', zomaMcpStateClaims('meta')));
    expect(scopesOf(await catalogLink('c'))).toEqual([...normal, ...CATALOG]);
    expect(scopesOf(await buildZomaMcpMetaConnectUrl('c', undefined, true))).toEqual([...normal, ...CATALOG]);
  });

  it.each([true, false])("Zoma's normal link does not ask for them (admin: %p)", async (isAdmin) => {
    mockGetUser.mockResolvedValue({ userId: 'c', isAdmin });
    const scopes = scopesOf(await buildZomaMcpMetaConnectUrl('c'));
    expect(scopes).toContain('ads_management');
    for (const s of CATALOG) expect(scopes).not.toContain(s);
  });

  it('with catalogs switched off, only an admin or a flagged user is asked', async () => {
    process.env.ZOMA_META_CATALOGS = 'off';
    mockGetUser.mockImplementation(async (userId: string) => ({ userId, isAdmin: userId === 'a', zomaMetaCatalogs: userId === 'r' }));
    for (const [id, asked] of [['a', true], ['r', true], ['c', false]] as const) {
      expect(scopesOf(await catalogLink(id)).includes('catalog_management')).toBe(asked);
    }
  });

  it('the link in the refusal a customer gets on first catalog use asks for them, and says so in its state', async () => {
    mockGetUser.mockResolvedValue({ userId: 'c', isAdmin: false });
    const deps = {
      validateOAuthToken: async () => ({ userId: 'c', clientId: 'c1' }),
      getOAuthClientRedirectUris: async () => ['http://localhost:33418/callback'],
      listAccounts: async () => [{ platform: 'meta', account_id: '111', config: { account_type: 'ad_account', ad_account_id: '111', access_token: 'x' } }],
      recordUsage: jest.fn(), recordFailure: jest.fn(async () => undefined), recordRefusal: jest.fn(async () => undefined),
      now: () => Date.now(),
      rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
      runCatalogTool: async () => { throw new MetaToolkitRefusal('Could not read catalogs from Meta: (#100) Requires business_management permission to access the field.'); },
    } as unknown as MetaToolkitGatewayDeps;
    const refusal: Error = await handleMetaToolkitCall({ authorization: 'Bearer oauth_fixture', toolName: 'meta_list_catalogs', args: { account_id: '111' } }, deps).catch((e) => e);
    expect(refusal.message).toMatch(/Nothing was read or changed/);
    const link = refusal.message.match(/https:\/\/\S+/)![0];
    expect(scopesOf(link)).toEqual(expect.arrayContaining(['ads_management', ...CATALOG]));
    expect(jwt.decode(new URL(link).searchParams.get('state')!)).toMatchObject({ userId: 'c', zomaPlatform: 'meta', catalogs: 1 });
  });

  it('portal link (no zoma claim), even for an admin: unchanged, and no user read', async () => {
    mockGetUser.mockResolvedValue({ userId: 'a', isAdmin: true });
    const scopes = scopesOf(await buildMetaConnectUrl('a', 'marketing'));
    expect(scopes).not.toContain('business_management');
    expect(mockGetUser).not.toHaveBeenCalled();
  });
});
