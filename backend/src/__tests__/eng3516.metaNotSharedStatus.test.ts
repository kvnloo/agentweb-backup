/**
 * ENG-3516: when every connected Meta ad account was never shared with the person (asset tier), zoma_status
 * names the admin fix in Meta Business Settings instead of offering a Meta connect link.
 */
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() } }));
jest.mock('../services/stripeService', () => ({ stripeService: {} }));
jest.mock('../services/metaConnectUrl', () => ({ buildMetaConnectUrl: jest.fn() }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { runZomaTool } from '../mcp/zomaOnboarding';
import { META_ADS_ASSET_ACCESS_MESSAGE } from '../utils/metaAdsScope';

const NOW = 1_800_000_000_000;
const LINK = 'https://facebook.example/connect';
const meta = (id: string, over: any = {}) => ({
  platform: 'meta', account_id: `act_${id}`, account_name: id,
  config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: id, currency: 'USD', granted_scopes: ['ads_management'], ...over },
});
const notShared = (id: string) => meta(id, { granted_scopes: [], ads_scope_revoked_at: 'x', ads_scope_tier: 'asset' });
const declined = (id: string) => meta(id, { granted_scopes: [], ads_scope_revoked_at: 'x', ads_scope_tier: 'oauth' });
const CONNECTED: Record<string, any> = {
  google: { platform: 'google_ads', account_id: '1234567890', config: { customer_id: '1234567890', refresh_token: 'r' } },
  x: { platform: 'x_ads', account_id: 'x1', config: { ad_account_id: 'x1', access_token: 't', access_token_secret: 's' } },
  linkedin: { platform: 'linkedin_ads', account_id: '77', config: { account_type: 'ad_account', access_token: 't', refresh_token: 'r', scopes: ['r_ads', 'r_ads_reporting', 'rw_ads'] } },
};

const status = (accounts: any[], over: any = {}): Promise<any> => runZomaTool('zoma_status', {}, { userId: 'u1' }, {
  getUser: async () => ({ userId: 'u1', zomaAdsExperience: 'runs_ads', email: 'a@b.co' }),
  listAccounts: async () => accounts,
  resolvePaymentMethod: async () => ({ hasPaymentMethod: true }),
  buildMetaConnectUrl: async () => LINK,
  buildGoogleAdsConnectUrl: async () => 'https://google.example/connect',
  buildXAdsConnectUrl: async () => 'https://x.example/connect',
  buildLinkedInAdsConnectUrl: async () => 'https://linkedin.example/connect',
  googleEnabled: () => false, xAdsEnabled: () => false, linkedInAdsEnabled: () => false, linkedInWritesEnabled: () => true,
  pagesUrl: () => 'https://api.example', now: () => NOW, ...over,
} as any);

const RECONNECT = `Connect Meta (Facebook login) and pick your ad account → ${LINK}`;

describe('ENG-3516 zoma_status when no Meta ad account was shared with the person', () => {
  it.each(['runs_ads', 'new_to_ads'])('%s: gives the message the ads tools give, and no Meta link', async (zomaAdsExperience) => {
    const buildMetaConnectUrl = jest.fn(async () => LINK);
    const r = await status([notShared('1'), notShared('2')], { buildMetaConnectUrl, getUser: async () => ({ userId: 'u1', zomaAdsExperience, email: 'a@b.co' }) });
    expect(r.meta).toEqual({ ready: false, accounts: [], reason: 'meta_ad_account_not_shared', not_shared_account_ids: ['1', '2'] });
    expect(r.next_step).toBe(`${META_ADS_ASSET_ACCESS_MESSAGE} Affected account: act_1, act_2.\nTell me when it is connected and I will re-check.`);
    expect(r.summary).not.toContain(LINK);
    expect(buildMetaConnectUrl).not.toHaveBeenCalled();
  });

  it.each([
    ['one account a reconnect fixes', [notShared('1'), declined('2')]],
    ['an expired login', [notShared('1'), meta('2', { token_expires_at: NOW - 1 })]],
    ['nothing connected', []],
    ['an unshared account whose login has expired (ENG-3521)', [{ ...notShared('1'), config: { ...notShared('1').config, token_expires_at: NOW - 1 } }]],
    ["only a teammate's unshared account (ENG-3521)", [{ ...notShared('1'), userId: 'teammate' }]],
  ])('%s: still offers the Meta connect link', async (_name, accounts) => {
    const r = await status(accounts);
    expect(r.meta).toEqual({ ready: false, accounts: [], link: LINK });
    expect(r.next_step).toContain(RECONNECT);
    expect(r.summary).not.toContain('Meta Business Settings');
  });

  it("names only the person's own accounts when a teammate shared one too (ENG-3521)", async () => {
    const r = await status([{ ...notShared('1'), userId: 'u1' }, { ...declined('2'), userId: 'teammate' }]);
    expect(r.meta).toEqual({ ready: false, accounts: [], reason: 'meta_ad_account_not_shared', not_shared_account_ids: ['1'] });
  });

  it("a teammate's working account: ready, with nothing said about the person's own unshared one (ENG-3521)", async () => {
    const r = await status([{ ...notShared('1'), userId: 'u1' }, { ...meta('2'), userId: 'teammate' }, CONNECTED.google], { googleEnabled: () => true });
    expect(r.meta.ready).toBe(true);
    expect(r.meta.reason).toBeUndefined();
    expect(r.summary).not.toContain(META_ADS_ASSET_ACCESS_MESSAGE);
  });

  it('one shared account among unshared ones: ready as before', async () => {
    const r = await status([notShared('1'), meta('2')]);
    expect(r.meta.ready).toBe(true);
    expect(r.meta.reason).toBeUndefined();
    expect(r.next_step).toBeNull();
  });

  it.each([
    ['google', 'google_ads', { googleEnabled: () => true }],
    ['x', 'x_ads', { xAdsEnabled: () => true }],
    ['linkedin', 'linkedin_ads', { linkedInAdsEnabled: () => true }],
  ])('a usable %s connection still counts as ready, and the Meta line says who can fix Meta', async (key, field, flags) => {
    const r = await status([notShared('1'), CONNECTED[key]], flags);
    expect(r[field].ready).toBe(true);
    expect(r.next_step).toBeNull();
    expect(r.summary).toContain('All set. Your ad account is connected to Zoma.');
    expect(r.summary).toContain(`${META_ADS_ASSET_ACCESS_MESSAGE} Affected account: act_1.`);
    expect(r.summary).not.toContain(LINK);
  });
});
