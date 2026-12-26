/**
 * ENG-3470 (ENG-2912.ce): contract tests for zomaProviders.ts that eng3354 leaves open:
 * provider wording used in refusals, Meta's asset-tier refusal, which rows count as an ad
 * account, id handling for odd inputs, the exact refusal texts of resolveProviderAccount, and
 * the provider switches re-exported from this module. Pure: no db, no network, no clock.
 *
 * The launch-status classifier this file also covered was deleted in ENG-3501 (production
 * never called it); live launch results are covered by eng3304 and eng3331.
 */
import type { ConnectedAccount } from '../services/connectedAccountsDb';
import {
  GOOGLE_ADS_PROVIDER, LINKEDIN_ADS_PROVIDER, LINKEDIN_READ_SCOPES_NEEDED, LINKEDIN_WRITE_SCOPE_NEEDED, META_PROVIDER, X_ADS_PROVIDER,
  ZOMA_PROVIDERS, googleToolkitEnabled, linkedInAdsToolkitEnabled, linkedInAdsWritesEnabled, linkedInConnectionHolds, metaUnusableMessage,
  resolveProviderAccount, xAdsToolkitEnabled,
} from '../mcp/zomaProviders';
import { META_ADS_ASSET_ACCESS_MESSAGE } from '../utils/metaAdsScope';

const NOW = 1_800_000_000_000;
const acct = (platform: string, account_id: string, config: Record<string, unknown>): ConnectedAccount =>
  ({ platform, account_id, config } as unknown as ConnectedAccount);
const metaAd = (id: string, over: Record<string, unknown> = {}) =>
  acct('meta', `act_${id}`, { account_type: 'ad_account', access_token: 't', ad_account_id: `act_${id}`, ...over });

describe('ENG-3470 provider metadata', () => {
  it.each<[string, string, string, string]>([
    ['meta', 'Meta', 'Meta ad account', 'account_id'],
    ['google_ads', 'Google Ads', 'Google Ads account', 'customer_id'],
    ['x_ads', 'X Ads', 'X Ads account', 'account_id'],
    ['linkedin_ads', 'LinkedIn Ads', 'LinkedIn Ads account', 'account_id'],
  ])('%s: label, account noun and the tool argument that names the account', (platform, label, accountNoun, accountArg) => {
    const provider = ZOMA_PROVIDERS[platform as keyof typeof ZOMA_PROVIDERS];
    expect({ label: provider.label, accountNoun: provider.accountNoun, accountArg: provider.accountArg }).toEqual({ label, accountNoun, accountArg });
    // resolveProviderAccount builds its "revoked or expired" refusal by stripping the label off the noun.
    expect(provider.accountNoun.startsWith(`${provider.label} `)).toBe(true);
  });

  it('only Meta has a provider-specific unusable message', () => {
    expect(typeof META_PROVIDER.unusableMessage).toBe('function');
    for (const p of [GOOGLE_ADS_PROVIDER, X_ADS_PROVIDER, LINKEDIN_ADS_PROVIDER]) expect(p.unusableMessage).toBeUndefined();
  });

  it('LinkedIn scope requirements: reads need both read scopes, writes need rw_ads on top', () => {
    expect([...LINKEDIN_READ_SCOPES_NEEDED]).toEqual(['r_ads', 'r_ads_reporting']);
    expect(LINKEDIN_WRITE_SCOPE_NEEDED).toBe('rw_ads');
    const readOnly = acct('linkedin_ads', '1', { scopes: ['r_ads', 'r_ads_reporting'] });
    expect(linkedInConnectionHolds(readOnly, [LINKEDIN_WRITE_SCOPE_NEEDED])).toBe(false);
    expect(linkedInConnectionHolds(acct('linkedin_ads', '1', { scopes: ['r_ads', 'r_ads_reporting', 'rw_ads'] }), [LINKEDIN_WRITE_SCOPE_NEEDED])).toBe(true);
    expect(linkedInConnectionHolds(acct('linkedin_ads', '1', { scopes: [] }), LINKEDIN_READ_SCOPES_NEEDED)).toBe(false);
    expect(linkedInConnectionHolds(readOnly, [])).toBe(true);
  });

  it('provider switches re-exported here are strict: only the exact documented values turn a provider on', () => {
    for (const value of [undefined, '', 'TRUE', 'True', '1', 'yes', 'false', ' true']) {
      expect(googleToolkitEnabled({ ZOMA_GOOGLE_ENABLED: value })).toBe(false);
      expect(xAdsToolkitEnabled({ ZOMA_X_ADS_ENABLED: value })).toBe(false);
      expect(linkedInAdsToolkitEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: value })).toBe(false);
      expect(linkedInAdsWritesEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: value })).toBe(false);
    }
    expect(googleToolkitEnabled({ ZOMA_GOOGLE_ENABLED: 'true' })).toBe(true);
    expect(xAdsToolkitEnabled({ ZOMA_X_ADS_ENABLED: 'true' })).toBe(true);
    expect(linkedInAdsToolkitEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: 'read' })).toBe(true);
    expect(linkedInAdsWritesEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: 'read' })).toBe(false);
    expect(linkedInAdsToolkitEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: 'true' })).toBe(true);
    expect(linkedInAdsWritesEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: 'true' })).toBe(true);
    // One provider's switch never turns on another.
    expect(xAdsToolkitEnabled({ ZOMA_GOOGLE_ENABLED: 'true', ZOMA_LINKEDIN_ADS_ENABLED: 'true' })).toBe(false);
    expect(googleToolkitEnabled({ ZOMA_X_ADS_ENABLED: 'true', ZOMA_LINKEDIN_ADS_ENABLED: 'true' })).toBe(false);
  });
});

describe('ENG-3470 which rows are a provider ad account, and their ids', () => {
  it('Meta: meta or facebook ad_account rows with a token; pages, tokenless rows and other platforms are not', () => {
    expect(META_PROVIDER.isAdAccount(metaAd('1'))).toBe(true);
    expect(META_PROVIDER.isAdAccount(acct('facebook', 'act_1', { account_type: 'ad_account', access_token: 't' }))).toBe(true);
    expect(META_PROVIDER.isAdAccount(acct('meta', '1', { account_type: 'page', access_token: 't' }))).toBe(false);
    expect(META_PROVIDER.isAdAccount(metaAd('1', { access_token: '' }))).toBe(false);
    expect(META_PROVIDER.isAdAccount(acct('google_ads', '1', { account_type: 'ad_account', access_token: 't' }))).toBe(false);
  });

  it('each provider claims only its own platform', () => {
    const rows = {
      meta: metaAd('1'),
      google_ads: acct('google_ads', 'g', { customer_id: '1' }),
      x_ads: acct('x_ads', 'x', { ad_account_id: 'a' }),
      linkedin_ads: acct('linkedin_ads', '7', { account_type: 'ad_account' }),
    };
    for (const [platform, provider] of Object.entries(ZOMA_PROVIDERS)) {
      for (const [rowPlatform, row] of Object.entries(rows)) expect(provider.isAdAccount(row)).toBe(platform === rowPlatform);
    }
  });

  it('account ids are normalized, Meta lists ad_account_id first, and a row with no id answers to nothing', () => {
    expect(META_PROVIDER.accountIds(acct('meta', 'act_22', { ad_account_id: 'act_11' }))).toEqual(['11', '22']);
    expect(META_PROVIDER.accountIds(acct('meta', 'act_22', {}))).toEqual(['22']);
    expect(GOOGLE_ADS_PROVIDER.accountIds(acct('google_ads', 'row', { customer_id: '123-456-7890' }))).toEqual(['1234567890']);
    expect(X_ADS_PROVIDER.accountIds(acct('x_ads', 'row', { ad_account_id: ' 18CE54D4X5T ' }))).toEqual(['18ce54d4x5t']);
    expect(LINKEDIN_ADS_PROVIDER.accountIds(acct('linkedin_ads', 'URN:LI:SponsoredAccount:42', {}))).toEqual(['42']);
    expect(GOOGLE_ADS_PROVIDER.accountIds(acct('google_ads', 'row', {}))).toEqual([]);
    expect(X_ADS_PROVIDER.accountIds(acct('x_ads', 'row', {}))).toEqual([]);
    expect(LINKEDIN_ADS_PROVIDER.accountIds(acct('linkedin_ads', '', {}))).toEqual([]);
  });

  it('normalizeId never throws on non-string input and returns a string', () => {
    for (const provider of Object.values(ZOMA_PROVIDERS)) {
      for (const raw of [123, 0, true, {}, [], ['a', 'b'], Symbol.iterator.toString(), '   ']) {
        expect(typeof provider.normalizeId(raw)).toBe('string');
      }
      expect(provider.normalizeId(123)).toBe('123');
      expect(provider.normalizeId('   ')).toBe('');
    }
    // Only a leading act_ is a prefix; only a leading urn is a prefix.
    expect(META_PROVIDER.normalizeId('1act_2')).toBe('1act_2');
    expect(LINKEDIN_ADS_PROVIDER.normalizeId('42urn:li:sponsoredAccount:')).toBe('42urn:li:sponsoredAccount:');
  });
});

describe('ENG-3470 Meta asset-tier refusal', () => {
  const revokedAsset = metaAd('1', { ads_scope_revoked_at: NOW - 1, ads_scope_tier: 'asset' });
  const revokedApp = metaAd('2', { ads_scope_revoked_at: NOW - 1, ads_scope_tier: 'app' });

  it('metaUnusableMessage is set only for a revoked asset-tier connection', () => {
    expect(metaUnusableMessage(revokedAsset, NOW)).toBe(META_ADS_ASSET_ACCESS_MESSAGE);
    expect(metaUnusableMessage(revokedApp, NOW)).toBeUndefined();
    expect(metaUnusableMessage(metaAd('3', { ads_scope_revoked_at: NOW - 1 }), NOW)).toBeUndefined();
    expect(metaUnusableMessage(metaAd('3', { ads_scope_tier: 'asset' }), NOW)).toBeUndefined();
    expect(metaUnusableMessage(acct('meta', 'act_3', undefined as any), NOW)).toBeUndefined();
  });

  it('a requested asset-tier account gets the asset message; an app-tier or expired one is told to reconnect', () => {
    expect(resolveProviderAccount(META_PROVIDER, [revokedAsset, revokedApp], 'act_1', NOW, 'u1')).toEqual({ ok: false, kind: 'forbidden', message: META_ADS_ASSET_ACCESS_MESSAGE });
    const reconnect = {
      ok: false, kind: 'forbidden', connectionRecovery: { error: 'authorization_expired', platform: 'meta' },
      message: 'The Meta connection for this ad account was revoked or expired. Reconnect Meta.',
    };
    expect(resolveProviderAccount(META_PROVIDER, [revokedAsset, revokedApp], '2', NOW, 'u1')).toEqual(reconnect);
    expect(resolveProviderAccount(META_PROVIDER, [metaAd('4', { token_expires_at: NOW - 1 })], 'act_4', NOW, 'u1')).toEqual(reconnect);
    // ENG-3521: not shared and expired needs the reconnect first.
    expect(resolveProviderAccount(META_PROVIDER, [metaAd('1', { ads_scope_revoked_at: NOW - 1, ads_scope_tier: 'asset', token_expires_at: NOW - 1 })], '1', NOW, 'u1')).toEqual(reconnect);
  });

  it('with no account requested, the asset message is used only when every Meta ad account is asset tier', () => {
    expect(resolveProviderAccount(META_PROVIDER, [revokedAsset], undefined, NOW, 'u1')).toEqual({ ok: false, kind: 'forbidden', message: META_ADS_ASSET_ACCESS_MESSAGE });
    const generic = { ok: false, kind: 'forbidden', message: 'No usable Meta ad account is connected. Connect or reconnect Meta.' };
    // Reconnecting never fixes an asset-tier account, so several of them get the same message as one.
    const otherAsset = metaAd('6', { ads_scope_revoked_at: NOW - 1, ads_scope_tier: 'asset' });
    expect(resolveProviderAccount(META_PROVIDER, [revokedAsset, otherAsset], undefined, NOW, 'u1')).toEqual({ ok: false, kind: 'forbidden', message: META_ADS_ASSET_ACCESS_MESSAGE });
    const reconnect = { ...generic, connectionRecovery: { error: 'authorization_expired', platform: 'meta' } };
    expect(resolveProviderAccount(META_PROVIDER, [revokedAsset, revokedApp], undefined, NOW, 'u1')).toEqual(reconnect);
    expect(resolveProviderAccount(META_PROVIDER, [revokedApp], undefined, NOW, 'u1')).toEqual(reconnect);
    // A usable second account wins over the unusable one.
    const good = metaAd('5');
    expect(resolveProviderAccount(META_PROVIDER, [revokedAsset, good], undefined, NOW, 'u1')).toEqual({ ok: true, accountId: '5', account: good });
  });
});

describe('ENG-3470 resolveProviderAccount refusal texts and id matching', () => {
  const x1 = acct('x_ads', 'row1', { ad_account_id: '18ce54d4x5t', access_token: 't', access_token_secret: 's' });
  const x2 = acct('x_ads', 'row2', { ad_account_id: 'abc123', access_token: 't', access_token_secret: 's' });
  const li = (id: string, over: Record<string, unknown> = {}) => acct('linkedin_ads', id, { account_type: 'ad_account', access_token: 'a', ...over });

  it.each<[string, typeof META_PROVIDER, string]>([
    ['meta', META_PROVIDER, 'That Meta ad account is not connected to this account.'],
    ['google_ads', GOOGLE_ADS_PROVIDER, 'That Google Ads account is not connected to this account.'],
    ['x_ads', X_ADS_PROVIDER, 'That X Ads account is not connected to this account.'],
    ['linkedin_ads', LINKEDIN_ADS_PROVIDER, 'That LinkedIn Ads account is not connected to this account.'],
  ])('%s: an unknown requested account is forbidden, even when other accounts of the same provider are usable', (_p, provider, message) => {
    const others = [metaAd('1'), acct('google_ads', 'g', { customer_id: '1', refresh_token: 'r' }), x1, li('7')];
    expect(resolveProviderAccount(provider, others, 'nope-999', NOW, 'u1')).toEqual({ ok: false, kind: 'forbidden', message });
    expect(resolveProviderAccount(provider, [], 'nope-999', NOW, 'u1')).toEqual({ ok: false, kind: 'forbidden', message });
  });

  it.each<[string, typeof META_PROVIDER, ConnectedAccount[], string]>([
    ['google_ads', GOOGLE_ADS_PROVIDER, [acct('google_ads', 'a', { customer_id: '1', refresh_token: 'r' }), acct('google_ads', 'b', { customer_id: '2', refresh_token: 'r' })], 'Multiple Google Ads accounts are connected; pass customer_id.'],
    ['x_ads', X_ADS_PROVIDER, [x1, x2], 'Multiple X Ads accounts are connected; pass account_id.'],
    ['meta', META_PROVIDER, [metaAd('1'), metaAd('2')], 'Multiple Meta ad accounts are connected; pass account_id.'],
    ['linkedin_ads', LINKEDIN_ADS_PROVIDER, [li('7'), li('8')], 'Multiple LinkedIn Ads accounts are connected; pass account_id.'],
  ])('%s: several usable accounts and no request is ambiguous and names the argument', (_p, provider, accounts, message) => {
    expect(resolveProviderAccount(provider, accounts, undefined, NOW, 'u1')).toEqual({ ok: false, kind: 'ambiguous', message });
  });

  it('a blank or whitespace request is treated as no request', () => {
    for (const blank of ['', '   ', null, undefined]) {
      expect(resolveProviderAccount(X_ADS_PROVIDER, [x1], blank, NOW, 'u1')).toEqual({ ok: true, accountId: '18ce54d4x5t', account: x1 });
      expect(resolveProviderAccount(X_ADS_PROVIDER, [x1, x2], blank, NOW, 'u1')).toMatchObject({ ok: false, kind: 'ambiguous' });
    }
  });

  it('a requested id matches in any accepted spelling and resolves to the normalized id', () => {
    expect(resolveProviderAccount(X_ADS_PROVIDER, [x1, x2], ' 18CE54D4X5T ', NOW, 'u1')).toEqual({ ok: true, accountId: '18ce54d4x5t', account: x1 });
    const m = acct('meta', 'act_22', { account_type: 'ad_account', access_token: 't', ad_account_id: 'act_11' });
    expect(resolveProviderAccount(META_PROVIDER, [m, metaAd('3')], 'act_22', NOW, 'u1')).toEqual({ ok: true, accountId: '22', account: m });
    expect(resolveProviderAccount(META_PROVIDER, [m, metaAd('3')], '11', NOW, 'u1')).toEqual({ ok: true, accountId: '11', account: m });
    expect(resolveProviderAccount(META_PROVIDER, [m], undefined, NOW, 'u1')).toEqual({ ok: true, accountId: '11', account: m });
    const l = li('urn:li:sponsoredAccount:42');
    expect(resolveProviderAccount(LINKEDIN_ADS_PROVIDER, [l, li('8')], 42, NOW, 'u1')).toEqual({ ok: true, accountId: '42', account: l });
  });

  it('an unusable requested account names its provider in the reconnect refusal and is never resolved', () => {
    const xStale = acct('x_ads', 'row', { ad_account_id: 'abc123', access_token: 't', access_token_secret: 's', needs_reconnect: true });
    expect(resolveProviderAccount(X_ADS_PROVIDER, [x1, xStale], 'abc123', NOW, 'u1')).toEqual({
      ok: false, kind: 'forbidden', connectionRecovery: { error: 'authorization_expired', platform: 'x_ads' },
      message: 'The X Ads connection for this account was revoked or expired. Reconnect X Ads.',
    });
    expect(resolveProviderAccount(LINKEDIN_ADS_PROVIDER, [li('7', { token_expires_at: NOW - 1 })], '7', NOW, 'u1')).toEqual({
      ok: false, kind: 'forbidden', connectionRecovery: { error: 'authorization_expired', platform: 'linkedin_ads' },
      message: 'The LinkedIn Ads connection for this account was revoked or expired. Reconnect LinkedIn Ads.',
    });
    const gDead = acct('google_ads', 'g', { customer_id: '333', access_token: 'a', token_expires_at: NOW - 1 });
    expect(resolveProviderAccount(GOOGLE_ADS_PROVIDER, [gDead], '333', NOW, 'u1')).toEqual({
      ok: false, kind: 'forbidden', connectionRecovery: { error: 'authorization_expired', platform: 'google_ads' },
      message: 'The Google Ads connection for this account was revoked or expired. Reconnect Google Ads.',
    });
  });

  it.each<[string, typeof META_PROVIDER, ConnectedAccount, string]>([
    ['Meta, ads permission removed', META_PROVIDER, metaAd('1', { ads_scope_revoked_at: '2026-12-01', ads_scope_tier: 'oauth' }), '1'],
    ['Google, marked revoked', GOOGLE_ADS_PROVIDER, acct('google_ads', 'g', { customer_id: '1', refresh_token: 'r', needs_reconnect: true }), '1'],
    ['X, marked revoked', X_ADS_PROVIDER, acct('x_ads', 'x', { ad_account_id: '1', access_token: 't', access_token_secret: 's', needs_reconnect: true }), '1'],
    ['LinkedIn, token missing', LINKEDIN_ADS_PROVIDER, li('1', { access_token: '' }), '1'],
  ])('ENG-3513 %s: the reconnect step does not depend on the stored expiry', (_n, provider, account, id) => {
    const connectionRecovery = { error: 'authorization_expired', platform: provider.platform };
    for (const token_expires_at of [undefined, 0, NOW - 1, NOW + 86_400_000]) {
      const row = { ...account, config: { ...account.config, token_expires_at } } as ConnectedAccount;
      expect(resolveProviderAccount(provider, [row], id, NOW, 'u1')).toMatchObject({ ok: false, connectionRecovery });
      expect(resolveProviderAccount(provider, [row], undefined, NOW, 'u1')).toMatchObject({ ok: false, connectionRecovery });
    }
  });

  it('auto-selection skips unusable connections, and the caller-supplied list is not modified', () => {
    const xStale = acct('x_ads', 'row', { ad_account_id: 'abc123', access_token: 't', access_token_secret: 's', needs_reconnect: true });
    const accounts = [xStale, x1, metaAd('1')];
    const snapshot = JSON.stringify(accounts);
    expect(resolveProviderAccount(X_ADS_PROVIDER, accounts, undefined, NOW, 'u1')).toEqual({ ok: true, accountId: '18ce54d4x5t', account: x1 });
    expect(resolveProviderAccount(X_ADS_PROVIDER, [xStale], undefined, NOW, 'u1')).toEqual({
      ok: false, kind: 'forbidden', connectionRecovery: { error: 'authorization_expired', platform: 'x_ads' },
      message: 'No usable X Ads account is connected. Connect or reconnect X Ads.',
    });
    expect(JSON.stringify(accounts)).toBe(snapshot);
  });
});
