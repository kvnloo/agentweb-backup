/**
 * ENG-3354 — contract tests for the Zoma provider seam (zomaProviders.ts): connection
 * usability, id normalization and account resolution across Meta, Google Ads, X Ads and
 * LinkedIn Ads. Pure: no db, no network.
 */
import type { ConnectedAccount } from '../services/connectedAccountsDb';
import {
  GOOGLE_ADS_PROVIDER,
  LINKEDIN_ADS_PROVIDER,
  META_PROVIDER,
  X_ADS_PROVIDER,
  ZOMA_PROVIDERS,
  googleAdsConnectionIsUsable,
  linkedInAdsConnectionIsUsable,
  linkedInConnectionHolds,
  LINKEDIN_READ_SCOPES_NEEDED,
  metaConnectionIsUsable,
  resolveProviderAccount,
  xAdsConnectionIsUsable,
} from '../mcp/zomaProviders';

const NOW = 1_800_000_000_000;
const acct = (platform: string, account_id: string, config: Record<string, unknown>): ConnectedAccount =>
  ({ platform, account_id, config } as unknown as ConnectedAccount);

describe('ENG-3354 provider registry', () => {
  it('maps every platform to its provider with a matching platform key', () => {
    for (const [platform, provider] of Object.entries(ZOMA_PROVIDERS)) expect(provider.platform).toBe(platform);
    expect(Object.keys(ZOMA_PROVIDERS).sort()).toEqual(['google_ads', 'linkedin_ads', 'meta', 'x_ads']);
  });
});

describe('ENG-3354 connection usability', () => {
  it('Meta: revoked scope or expired token is unusable', () => {
    expect(metaConnectionIsUsable(acct('meta', '1', {}), NOW)).toBe(true);
    expect(metaConnectionIsUsable(acct('meta', '1', { ads_scope_revoked_at: NOW - 1 }), NOW)).toBe(false);
    expect(metaConnectionIsUsable(acct('meta', '1', { token_expires_at: NOW - 1 }), NOW)).toBe(false);
    expect(metaConnectionIsUsable(acct('meta', '1', { token_expires_at: NOW + 1 }), NOW)).toBe(true);
  });

  it('Google Ads: needs customer_id; refresh token survives expiry', () => {
    expect(googleAdsConnectionIsUsable(acct('google_ads', 'g', { refresh_token: 'r' }), NOW)).toBe(false);
    expect(googleAdsConnectionIsUsable(acct('google_ads', 'g', { customer_id: '1', refresh_token: 'r', token_expires_at: NOW - 1 }), NOW)).toBe(true);
    expect(googleAdsConnectionIsUsable(acct('google_ads', 'g', { customer_id: '1' }), NOW)).toBe(false);
    expect(googleAdsConnectionIsUsable(acct('google_ads', 'g', { customer_id: '1', access_token: 'a', token_expires_at: NOW - 1 }), NOW)).toBe(false);
    expect(googleAdsConnectionIsUsable(acct('google_ads', 'g', { customer_id: '1', access_token: 'a' }), NOW)).toBe(true);
  });

  it('X Ads: needs account, token, secret and no reconnect flag', () => {
    const ok = { ad_account_id: 'abc', access_token: 't', access_token_secret: 's' };
    expect(xAdsConnectionIsUsable(acct('x_ads', 'x', ok), NOW)).toBe(true);
    expect(xAdsConnectionIsUsable(acct('x_ads', 'x', { ...ok, access_token_secret: undefined }), NOW)).toBe(false);
    expect(xAdsConnectionIsUsable(acct('x_ads', 'x', { ...ok, needs_reconnect: true }), NOW)).toBe(false);
  });

  it('LinkedIn Ads: refresh token survives expiry; missing access token is unusable', () => {
    expect(linkedInAdsConnectionIsUsable(acct('linkedin_ads', '1', {}), NOW)).toBe(false);
    expect(linkedInAdsConnectionIsUsable(acct('linkedin_ads', '1', { access_token: 'a', refresh_token: 'r', token_expires_at: NOW - 1 }), NOW)).toBe(true);
    expect(linkedInAdsConnectionIsUsable(acct('linkedin_ads', '1', { access_token: 'a', token_expires_at: NOW - 1 }), NOW)).toBe(false);
  });

  it('LinkedIn scope check judges only connections that recorded scopes', () => {
    expect(linkedInConnectionHolds(acct('linkedin_ads', '1', {}), LINKEDIN_READ_SCOPES_NEEDED)).toBe(true);
    expect(linkedInConnectionHolds(acct('linkedin_ads', '1', { scopes: ['r_ads'] }), LINKEDIN_READ_SCOPES_NEEDED)).toBe(false);
    expect(linkedInConnectionHolds(acct('linkedin_ads', '1', { scopes: ['r_ads', 'r_ads_reporting'] }), LINKEDIN_READ_SCOPES_NEEDED)).toBe(true);
  });
});

describe('ENG-3354 id normalization', () => {
  it('strips provider-specific prefixes and separators', () => {
    expect(META_PROVIDER.normalizeId(' act_123 ')).toBe('123');
    expect(GOOGLE_ADS_PROVIDER.normalizeId('123-456-7890')).toBe('1234567890');
    expect(X_ADS_PROVIDER.normalizeId(' ABC ')).toBe('abc');
    expect(LINKEDIN_ADS_PROVIDER.normalizeId('urn:li:sponsoredAccount:42')).toBe('42');
    for (const p of Object.values(ZOMA_PROVIDERS)) {
      expect(p.normalizeId(undefined)).toBe('');
      expect(p.normalizeId(null)).toBe('');
    }
  });
});

describe('ENG-3354 resolveProviderAccount', () => {
  const g1 = acct('google_ads', 'g1', { customer_id: '111-111-1111', refresh_token: 'r' });
  const g2 = acct('google_ads', 'g2', { customer_id: '222-222-2222', refresh_token: 'r' });
  const gDead = acct('google_ads', 'g3', { customer_id: '333-333-3333' });
  const meta = acct('meta', 'act_9', { access_token: 't' });

  it('auto-selects the single usable account and ignores other platforms', () => {
    const r = resolveProviderAccount(GOOGLE_ADS_PROVIDER, [g1, gDead, meta], undefined, NOW, 'u1');
    expect(r).toEqual({ ok: true, accountId: '1111111111', account: g1 });
  });

  it('is ambiguous with multiple usable accounts and names the arg', () => {
    const r = resolveProviderAccount(GOOGLE_ADS_PROVIDER, [g1, g2], undefined, NOW, 'u1');
    expect(r).toMatchObject({ ok: false, kind: 'ambiguous' });
    expect((r as any).message).toContain('customer_id');
  });

  it('forbids when no usable account exists', () => {
    expect(resolveProviderAccount(GOOGLE_ADS_PROVIDER, [gDead], undefined, NOW, 'u1')).toMatchObject({ ok: false, kind: 'forbidden' });
    expect(resolveProviderAccount(X_ADS_PROVIDER, [], undefined, NOW, 'u1')).toMatchObject({ ok: false, kind: 'forbidden' });
  });

  it('resolves a requested account in any id format', () => {
    expect(resolveProviderAccount(GOOGLE_ADS_PROVIDER, [g1, g2], '2222222222', NOW, 'u1')).toMatchObject({ ok: true, accountId: '2222222222', account: g2 });
  });

  it('forbids a requested account that is not connected or not usable', () => {
    expect(resolveProviderAccount(GOOGLE_ADS_PROVIDER, [g1], '999', NOW, 'u1')).toMatchObject({ ok: false, kind: 'forbidden' });
    expect(resolveProviderAccount(GOOGLE_ADS_PROVIDER, [gDead], '333-333-3333', NOW, 'u1')).toMatchObject({ ok: false, kind: 'forbidden' });
  });

  it('LinkedIn only counts ad_account rows', () => {
    const page = acct('linkedin_ads', '5', { account_type: 'organization', access_token: 'a' });
    const ad = acct('linkedin_ads', 'urn:li:sponsoredAccount:7', { account_type: 'ad_account', access_token: 'a' });
    expect(resolveProviderAccount(LINKEDIN_ADS_PROVIDER, [page, ad], undefined, NOW, 'u1')).toMatchObject({ ok: true, accountId: '7' });
  });
});
