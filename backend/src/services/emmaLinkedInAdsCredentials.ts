// Shared Emma credential getter; extracted without changing the default path.
import type { ConnectedAccountWithUser } from './connectedAccountsDb';
import * as linkedInAdsService from './linkedInAdsService';

export async function getLinkedInAdsCredentials(
  userId: string,
  accountId?: string,
  li: linkedInAdsService.LinkedInAdsReadCalls = linkedInAdsService,
  validatedAccount?: ConnectedAccountWithUser,
): Promise<{ accountId: string; accessToken: string; organizationUrn?: string; personUrn?: string }> {
  const { getAccountsWithOwnerIncludingOrgShared } = await import('./connectedAccountsDb');
  // Include org-shared accounts so a teammate's LinkedIn Ads account that was
  // shared with the org (sharedWithOrg=true) is usable, not just visible. Each
  // account carries its owner userId so token refreshes hit the owner's record.
  if (validatedAccount && validatedAccount.userId !== userId) throw new Error('Account owner mismatch');
  const allAccounts = validatedAccount ? [validatedAccount] : await getAccountsWithOwnerIncludingOrgShared(userId);
  const adsAccounts = allAccounts.filter(
    (acc) =>
      acc.platform === 'linkedin_ads' &&
      (acc.config as any)?.account_type === 'ad_account' &&
      (acc.config as any)?.access_token
  );

  if (adsAccounts.length === 0) {
    throw new Error('LinkedIn Ads account not connected. Please connect your LinkedIn Ads account in settings.');
  }

  let selected: typeof adsAccounts[number];
  if (accountId) {
    const match = adsAccounts.find((acc) => acc.account_id === accountId);
    if (!match) {
      throw new Error(`LinkedIn Ads account "${accountId}" not found. Check your connected accounts.`);
    }
    selected = match;
  } else if (adsAccounts.length > 1) {
    const list = adsAccounts.map((a) => `${a.account_name} (ID: ${a.account_id})`).join(', ');
    throw new Error(`Multiple LinkedIn Ads accounts found: [${list}]. Specify account_id.`);
  } else {
    selected = adsAccounts[0];
  }

  const cfg = selected.config as any;
  const now = Date.now();
  const bufferMs = 5 * 60 * 1000;

  if (cfg.token_expires_at && cfg.token_expires_at > now + bufferMs) {
    return { accountId: selected.account_id, accessToken: cfg.access_token, organizationUrn: cfg.organization_urn, personUrn: cfg.person_urn };
  }

  // Token expired or expiring soon — refresh it
  if (!cfg.refresh_token) {
    throw new Error('LinkedIn Ads access token expired and no refresh token available. Please reconnect your account.');
  }

  const { getLinkedInAdsConfig } = await import('../config/integrations');
  const oauthConfig = await getLinkedInAdsConfig();

  const newTokens = await li.refreshAccessToken(
    cfg.refresh_token,
    oauthConfig.clientId,
    oauthConfig.clientSecret
  );

  // Write refreshed tokens back to the OWNER's record (selected.userId), not the
  // caller's — for org-shared accounts these differ. Scope the update to the
  // specific account_id so we don't clobber a different linkedin_ads account.
  const { updateAccountTokens } = await import('./connectedAccountsDb');
  await updateAccountTokens(selected.userId, 'linkedin_ads' as any, {
    access_token: newTokens.access_token,
    refresh_token: newTokens.refresh_token,
    token_expires_at: Date.now() + newTokens.expires_in * 1000,
  }, selected.account_id);

  return { accountId: selected.account_id, accessToken: newTokens.access_token, organizationUrn: cfg.organization_urn, personUrn: cfg.person_urn };
}
