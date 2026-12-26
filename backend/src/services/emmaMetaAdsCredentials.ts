import type { ConnectedAccountWithUser } from './connectedAccountsDb';
import { ensureFreshMetaAdAccountToken } from './metaTokenRefresh';
import { getMetaAdsScopeState, buildMetaAdsScopeError } from '../utils/metaAdsScope';

/** Emma's selected-account read credential path. Dashboard supplies a freshly authorized row and requires refresh-save success. */
export async function getSelectedMetaAdsCredentials(selected: ConnectedAccountWithUser, ownerUserId: string, strictRefresh = false) {
  if (selected.userId && selected.userId !== ownerUserId) throw new Error('reauthorization_required');
  const refreshed = strictRefresh
    ? await ensureFreshMetaAdAccountToken(selected, ownerUserId, Date.now(), true)
    : await ensureFreshMetaAdAccountToken(selected, ownerUserId);
  if (strictRefresh && refreshed.attempted && !refreshed.refreshed) throw new Error('reauthorization_required');
  const cfg = selected.config as any;
  if (cfg.token_expires_at && cfg.token_expires_at < Date.now()) {
    throw Object.assign(new Error('Meta access token has expired and could not be refreshed automatically. Please reconnect your Meta account in settings.'), { isMetaAuthError: true });
  }
  if (getMetaAdsScopeState(cfg) === 'missing') {
    if (strictRefresh) throw new Error('reauthorization_required');
    const label = selected.account_id || cfg.ad_account_id;
    throw buildMetaAdsScopeError({ accountLabel: label ? `act_${String(label).replace('act_', '')}` : undefined, tier: cfg.ads_scope_tier });
  }
  return { accountId: (selected.account_id || cfg.ad_account_id || '').replace('act_', ''), accessToken: cfg.access_token, connection: selected };
}
