/**
 * ENG-3246: asset-tier Meta refusals must not tell the owner to reconnect.
 * Covers both tiers at the shared error builder and the Zoma account resolver.
 */
import {
  buildMetaAdsScopeError,
  META_ADS_ASSET_ACCESS_MESSAGE,
  META_ADS_RECONSENT_MESSAGE,
} from '../utils/metaAdsScope';
import { META_PROVIDER, resolveProviderAccount } from '../mcp/zomaProviders';

describe('buildMetaAdsScopeError tier', () => {
  it('asset tier uses the account-access message and does not ask for reconnect', () => {
    const err: any = buildMetaAdsScopeError({ accountLabel: 'act_1', tier: 'asset' });
    expect(err.message).toBe(`${META_ADS_ASSET_ACCESS_MESSAGE} Affected account: act_1.`);
    expect(err.needsReconnect).toBe(false);
    expect(err.isMetaAuthError).toBe(true);
    expect(err.code).toBe('META_ADS_SCOPE_MISSING');
  });

  it.each(['oauth', undefined, 'garbage'])('tier %p keeps the re-consent message', (tier) => {
    const err: any = buildMetaAdsScopeError({ tier });
    expect(err.message).toBe(META_ADS_RECONSENT_MESSAGE);
    expect(err.needsReconnect).toBe(true);
  });
});

const metaAccount = (config: Record<string, unknown>): any => ({
  platform: 'meta',
  account_id: 'act_42',
  config: { account_type: 'ad_account', ad_account_id: '42', access_token: 'tok', ...config },
});

describe('Zoma resolveProviderAccount Meta refusal', () => {
  const now = Date.now();

  it('asset tier (requested) names the ad-account admin fix, not reconnect', () => {
    const r = resolveProviderAccount(META_PROVIDER, [metaAccount({ ads_scope_revoked_at: 'x', ads_scope_tier: 'asset' })], '42', now, 'u1');
    expect(r).toEqual({ ok: false, kind: 'forbidden', message: META_ADS_ASSET_ACCESS_MESSAGE });
  });

  it('asset tier (single connection, no request) names the admin fix', () => {
    const r = resolveProviderAccount(META_PROVIDER, [metaAccount({ ads_scope_revoked_at: 'x', ads_scope_tier: 'asset' })], undefined, now, 'u1');
    expect(r).toEqual({ ok: false, kind: 'forbidden', message: META_ADS_ASSET_ACCESS_MESSAGE });
  });

  it('oauth tier keeps the reconnect message', () => {
    const r: any = resolveProviderAccount(META_PROVIDER, [metaAccount({ ads_scope_revoked_at: 'x', ads_scope_tier: 'oauth' })], '42', now, 'u1');
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/revoked or expired\. Reconnect Meta\./);
  });
});

describe('Zoma next step for an asset-tier refusal', () => {
  it('names the ad-account admin, not zoma_status or a reconnect link', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { zomaErrorNextStep } = require('../mcp/zomaNextStep');
    const step: string = zomaErrorNextStep(META_ADS_ASSET_ACCESS_MESSAGE);
    expect(step).toMatch(/Meta Business Settings/);
    expect(step).toMatch(/do not call zoma_status/);
    expect(step).not.toMatch(/^Call zoma_status/);
  });
});
