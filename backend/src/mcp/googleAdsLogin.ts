/**
 * ENG-3506: a Google login the customer revoked keeps its refresh token on our side, so the connection looks
 * usable until Google is asked. This asks before a Google Ads or YouTube Ads tool runs, and only when the stored
 * access token is due for renewal (googleAdsService renews and saves it; otherwise nothing is called).
 */
import type { ConnectedAccount } from '../services/connectedAccountsDb';
import type { ConnectionRecovery } from './zomaProviders';
import { GOOGLE_ADS_PROVIDER } from './zomaProviders';

export interface GoogleLoginDeps {
  accessError: (message: string, recovery?: ConnectionRecovery) => Error;
}

/** Google's definite answer that the refresh token is dead (RFC 6749 5.2). A timeout or a 5xx is not. */
const isRevokedGrant = (error: unknown): boolean => {
  const response = (error as { response?: { status?: number; data?: { error?: unknown } } } | null)?.response;
  return response?.status === 400 && response.data?.error === 'invalid_grant';
};

/** Marks the owner's Google Ads accounts saved from this login, including the ones not shared with the caller. */
async function markLogin(owner: string, refreshToken: string): Promise<void> {
  const { getAccountsByUserId, updateAccountConfig } = await import('../services/connectedAccountsDb');
  const sameLogin = (await getAccountsByUserId(owner)).filter((a) => GOOGLE_ADS_PROVIDER.isAdAccount(a) && a.config?.refresh_token === refreshToken);
  // One at a time: each update rewrites the same user's connection list.
  for (const a of sameLogin) {
    // The user may have reconnected while this call was running: only the login that failed is marked.
    await updateAccountConfig(owner, 'google_ads', a.account_id, (fresh) => ({ updates: { needs_reconnect: true }, skip: fresh.refresh_token !== refreshToken }));
  }
}

/**
 * Refuses the call when Google says the login is gone, and marks every Google Ads account saved from that login,
 * so zoma_status offers a connect link. Any other failure is left for the call itself to report, as before.
 */
export async function assertGoogleLoginAlive(callerUserId: string, account: ConnectedAccount, deps: GoogleLoginDeps): Promise<void> {
  // An org-shared account belongs to a teammate: its tokens are renewed and marked on the owner's record.
  const owner = (account as ConnectedAccount & { userId?: string }).userId ?? callerUserId;
  const cfg = account.config as { customer_id?: string; refresh_token?: string; token_expires_at?: number };
  if (!cfg.refresh_token || !cfg.token_expires_at) return;
  try {
    const { googleAdsService } = await import('../services/googleAdsService');
    await googleAdsService.getAccountCredentials(owner, String(cfg.customer_id), { ...account, userId: owner });
    return;
  } catch (error) {
    if (!isRevokedGrant(error)) return;
  }
  // A mark that cannot be saved never hides the message.
  await markLogin(owner, cfg.refresh_token).catch((e) => {
    console.error('[google-toolkit] could not mark the Google Ads connection as revoked:', e instanceof Error ? e.message : e);
  });
  throw deps.accessError('The Google Ads connection for this account was revoked or expired. Reconnect Google Ads.', { error: 'authorization_expired', platform: 'google_ads' });
}
