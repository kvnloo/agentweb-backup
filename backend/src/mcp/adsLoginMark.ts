/**
 * Records that an ad platform refused a saved login, so zoma_status stops showing it as connected and offers a
 * connect link. Shared by Google (ENG-3506), LinkedIn (ENG-3517) and Meta (ENG-3623). X keeps its own: its tokens are stored encrypted.
 */
import type { ConnectedAccount } from '../services/connectedAccountsDb';
import type { ZomaProvider } from './zomaProviders';

/**
 * Marks every ad account the owner saved from the same login, including the ones not shared with the caller.
 * `field` is the credential that identifies the login. Never throws: a mark that cannot be saved must not hide the
 * reconnect message.
 */
export async function markRevokedLogin(
  owner: string, provider: ZomaProvider, field: 'refresh_token' | 'access_token', account: ConnectedAccount,
): Promise<void> {
  const credential = account.config?.[field];
  if (!credential) return;
  try {
    const { getAccountsByUserId, updateAccountConfig } = await import('../services/connectedAccountsDb');
    const sameLogin = (await getAccountsByUserId(owner)).filter((a) => provider.isAdAccount(a) && a.config?.[field] === credential);
    // One at a time: each update rewrites the same user's connection list.
    for (const a of sameLogin) {
      // The user may have reconnected while this call was running: only the login that failed is marked.
      await updateAccountConfig(owner, provider.platform, a.account_id, (fresh) => ({ updates: { needs_reconnect: true }, skip: fresh[field] !== credential }));
    }
  } catch (error) {
    console.error(`[zoma] could not mark the ${provider.label} connection as revoked:`, error instanceof Error ? error.message : error);
  }
}
