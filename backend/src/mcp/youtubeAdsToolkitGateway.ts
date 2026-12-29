/**
 * Zoma YouTube Ads branch of the toolkit gateway. Reached from handleMetaToolkitCall after authentication, only while
 * ZOMA_YOUTUBE_ADS_ENABLED is "read" or "true" and ZOMA_GOOGLE_ENABLED is "true" (youtube_ads_write: "true" only).
 *
 *   1. refuse anything outside the surface (youtubeAdsToolkitManifest) before any lookup;
 *   2. resolve the caller's Google Ads customer with the Google provider (own or org-shared connection, the same
 *      visibility the Google tools use) and refuse a foreign or unusable one;
 *   3. reads: run the fixed read queries. Writes: youtubeAdsToolkitWrites (preview -> confirm -> apply once -> read-back),
 *      given the account currency exactly as Zoma holds it (no USD fallback: an account without one is refused budgets);
 *   4. meter one tool-use event with platform 'google_ads' (the usage event carries the tool name), plus one write event
 *      per write that reached Google, as the Google tools do.
 */
import type { ConnectedAccount } from '../services/connectedAccountsDb';
import { googleAdsFailureReason } from '../services/googleAdsOAuthErrors';
import { MetaToolkitRefusal } from './metaToolkitErrors';
import type { McpAuthMethod, recordMcpWriteExecuted } from '../services/mcpUsageEventsService';
import {
  assertYouTubeAdsToolkitCall, executeYouTubeAdsToolkitRead, getYouTubeAdsToolkitManifest, isYouTubeAdsToolkitTool, isYouTubeAdsToolkitWrite, refuseYouTubeWriteWhenNotOffered,
} from './youtubeAdsToolkitManifest';
import { executeYouTubeAdsWrite, youtubeWriteKind } from './youtubeAdsToolkitWrites';
import { assertGoogleLoginAlive } from './googleAdsLogin';
import { GOOGLE_ADS_PROVIDER, resolveProviderAccount } from './zomaProviders';
import { unconfirmedReason, withoutNullSettings } from './zomaWriteGuard';

export { isYouTubeAdsToolkitTool, isYouTubeAdsToolkitWrite, refuseYouTubeWriteWhenNotOffered };

export interface YouTubeAdsToolkitCaller {
  userId: string;
  authMethod?: McpAuthMethod;
  apiKeyId?: string;
  clientId?: string;
}

export interface YouTubeAdsToolkitGatewayDeps {
  listAccounts: (userId: string) => Promise<ConnectedAccount[]>;
  now: () => number;
  /** Records the single mcp_tool_used event (platform google_ads); skips a result that reports failure. */
  meter: (result?: unknown) => Promise<unknown>;
  executeRead?: typeof executeYouTubeAdsToolkitRead;
  recordWrite?: typeof recordMcpWriteExecuted;
  executeWrite?: (userId: string, args: any, currency: unknown) => Promise<any>;
  /** A foreign/unusable account (403); the gateway passes its MetaToolkitAuthError so HTTP maps it the same way. */
  accessError: (message: string, recovery?: import('./zomaProviders').ConnectionRecovery) => Error;
}

export async function handleYouTubeAdsToolkitCall(
  caller: YouTubeAdsToolkitCaller,
  request: { toolName: string; args?: any; sessionId?: string; userAgent?: string },
  deps: YouTubeAdsToolkitGatewayDeps,
) {
  let args = { ...(request.args ?? {}) };
  // Surface check first: nothing outside the curated list touches accounts or Google.
  assertYouTubeAdsToolkitCall(request.toolName, args);
  const write = isYouTubeAdsToolkitWrite(request.toolName);
  if (write) args = withoutNullSettings(args, getYouTubeAdsToolkitManifest(true).filter((tool) => tool.name === request.toolName));

  const resolved = resolveProviderAccount(GOOGLE_ADS_PROVIDER, await deps.listAccounts(caller.userId), args.customer_id, deps.now(), caller.userId);
  if (!resolved.ok) {
    if (resolved.kind === 'ambiguous') throw new MetaToolkitRefusal(resolved.message);
    throw deps.accessError(resolved.message, resolved.connectionRecovery);
  }
  args.customer_id = resolved.accountId;
  await assertGoogleLoginAlive(caller.userId, resolved.account, deps);

  // ENG-3630: a call Google failed can be thrown, so it is recorded here. Zoma's own refusals are not failures.
  const recordFailure = async (error: unknown): Promise<never> => {
    const failure = error instanceof MetaToolkitRefusal ? error.failure : googleAdsFailureReason(error);
    if (failure) await deps.meter({ success: false, ...failure });
    throw error;
  };

  if (write) {
    // The currency exactly as Zoma holds it: the per-currency limits refuse a missing or unlisted one.
    const currency = (resolved.account.config as any)?.currency;
    const result = await (deps.executeWrite ?? executeYouTubeAdsWrite)(caller.userId, args, currency).catch(recordFailure);
    // Only a write with a read-back verdict reached Google. A metering failure never makes an executed write look failed.
    if (deps.recordWrite && typeof result?.verification === 'string') {
      await deps.recordWrite({
        product: 'zoma',
        userId: caller.userId,
        toolName: request.toolName,
        authMethod: caller.authMethod ?? 'unknown',
        apiKeyId: caller.apiKeyId,
        clientId: caller.clientId,
        sessionId: request.sessionId,
        userAgent: request.userAgent,
        platform: 'google_ads',
        entityType: String(args.entity_type),
        action: String(args.action),
        verification: result.verification,
        ...unconfirmedReason(result),
        objectId: result.id ?? undefined,
        writeKind: youtubeWriteKind(args),
      }).catch((error) => {
        console.error('[youtube-ads-toolkit] write metering failed:', error instanceof Error ? error.message : error);
        result.metering = 'failed: this write executed but was not recorded in usage';
      });
    }
    // The same rule for the usage event: once the write reached Google, a failing meter must not turn the result into an error (a retry could duplicate it).
    await Promise.resolve().then(() => deps.meter(result)).catch((error) => {
      console.error('[youtube-ads-toolkit] usage metering failed:', error instanceof Error ? error.message : error);
      result.metering = 'failed: this write executed but was not recorded in usage';
    });
    return result;
  }

  const result = await (deps.executeRead ?? executeYouTubeAdsToolkitRead)(caller.userId, args).catch(recordFailure);
  await deps.meter(result);
  return result;
}
