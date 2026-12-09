import { getTokenStatus } from './tokenUtils';
import {
  describeMetaAdsCapability,
  META_ADS_ASSET_ACCESS_MESSAGE,
  MetaAdsAccountLike,
  MetaAdsCapabilityAnnotation,
} from './metaAdsScope';

/**
 * ENG-3245: the row status a Meta ad-account connection gets from its ads
 * capability, shared by the personal (`GET /api/oauth/connected-accounts`) and
 * org (`GET /api/org/:orgId/connected-accounts`) lists so an org owner can never
 * see "Active · Connected" for a teammate's account that the teammate sees as
 * needing attention.
 *
 * `override` is undefined when the capability does not decide the status (not a
 * Meta ad account, or nothing provably wrong); the caller then uses its usual
 * token-based status.
 */
export interface MetaAdsConnectionStatus {
  capability: MetaAdsCapabilityAnnotation;
  override?: {
    status: 'active' | 'disconnected';
    expiry_message: string;
    ad_account_access_needed: boolean;
  };
}

export function describeMetaAdsConnectionStatus(
  account: (MetaAdsAccountLike & { config?: any }) | null | undefined,
): MetaAdsConnectionStatus {
  const capability = describeMetaAdsCapability(account);
  const config: any = account?.config || {};
  const tokenExpired = () => getTokenStatus(config.token_expires_at) === 'expired';

  if (capability.ads_capable === false) {
    // ENG-1158: valid token but no ads permission → needs attention.
    // ENG-3241: when the ad account itself refuses this person, reconnecting the
    // same login changes nothing, so the row must not tell them it will. An
    // expired token does need a reconnect, whatever else is also wrong.
    const accessNeeded = capability.capability_warning === META_ADS_ASSET_ACCESS_MESSAGE && !tokenExpired();
    return {
      capability,
      override: {
        status: 'disconnected',
        expiry_message: accessNeeded
          ? 'Ad account access needed — ask an admin to add you in Meta Business Settings'
          : 'Reconnect required — Meta Ads permission not granted',
        ad_account_access_needed: accessNeeded,
      },
    };
  }

  if (capability.can_create_ads === false && (config.refresh_token || !tokenExpired())) {
    // ENG-2822: Page access missing blocks only ad CREATION; reads still work.
    return {
      capability,
      override: {
        status: 'active',
        expiry_message: capability.capability_warning || 'Connected — Facebook Page access needed to create ads',
        ad_account_access_needed: false,
      },
    };
  }

  return { capability };
}
