/**
 * Zoma YouTube Ads branch of the toolkit gateway (Phase 1, read only). Reached from handleMetaToolkitCall after
 * authentication, only while ZOMA_YOUTUBE_ADS_ENABLED is "read" or "true" and ZOMA_GOOGLE_ENABLED is "true".
 *
 *   1. refuse anything outside the read surface (youtubeAdsToolkitManifest) before any lookup;
 *   2. resolve the caller's Google Ads customer with the Google provider (own or org-shared connection, the same
 *      visibility the Google tools use) and refuse a foreign or unusable one;
 *   3. run the fixed read queries;
 *   4. meter one tool-use event with platform 'google_ads' (the usage event carries the tool name youtube_ads_read).
 */
import type { ConnectedAccount } from '../services/connectedAccountsDb';
import { MetaToolkitRefusal } from './metaToolkitErrors';
import { assertYouTubeAdsToolkitCall, executeYouTubeAdsToolkitRead, isYouTubeAdsToolkitTool } from './youtubeAdsToolkitManifest';
import { GOOGLE_ADS_PROVIDER, resolveProviderAccount } from './zomaProviders';

export { isYouTubeAdsToolkitTool };

export interface YouTubeAdsToolkitCaller {
  userId: string;
}

export interface YouTubeAdsToolkitGatewayDeps {
  listAccounts: (userId: string) => Promise<ConnectedAccount[]>;
  now: () => number;
  /** Records the single mcp_tool_used event (platform google_ads); skips a result that reports failure. */
  meter: (result?: unknown) => Promise<unknown>;
  executeRead?: typeof executeYouTubeAdsToolkitRead;
  /** A foreign/unusable account (403); the gateway passes its MetaToolkitAuthError so HTTP maps it the same way. */
  accessError: (message: string) => Error;
}

export async function handleYouTubeAdsToolkitCall(
  caller: YouTubeAdsToolkitCaller,
  request: { toolName: string; args?: any },
  deps: YouTubeAdsToolkitGatewayDeps,
) {
  const args = { ...(request.args ?? {}) };
  // Surface check first: nothing outside the curated list touches accounts or Google.
  assertYouTubeAdsToolkitCall(request.toolName, args);

  const resolved = resolveProviderAccount(GOOGLE_ADS_PROVIDER, await deps.listAccounts(caller.userId), args.customer_id, deps.now());
  if (!resolved.ok) {
    if (resolved.kind === 'ambiguous') throw new MetaToolkitRefusal(resolved.message);
    throw deps.accessError(resolved.message);
  }
  args.customer_id = resolved.accountId;

  const result = await (deps.executeRead ?? executeYouTubeAdsToolkitRead)(caller.userId, args);
  await deps.meter(result);
  return result;
}
