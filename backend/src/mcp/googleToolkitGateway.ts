/**
 * ENG-2823 — Google Ads branch of the Zoma toolkit gateway (provider #2). Reached from
 * handleMetaToolkitCall after authentication, only while ZOMA_GOOGLE_ENABLED=true.
 *
 *   1. resolve the caller's Google Ads customer (own or org-shared connection, the same
 *      visibility googleAdsService.getAccountCredentials uses) and refuse a foreign or
 *      unusable one — via the provider-neutral resolveProviderAccount;
 *   2. refuse anything outside the curated surface (googleToolkitManifest);
 *   3. reads → the same handler objects Emma registers; writes → googleToolkitWrites
 *      (preview → confirm → apply once → read-back; ENG-2928 ASSET UPLOAD is non-spending,
 *      so it applies once → read-back without a preview token);
 *   4. meter: one tool-use event per successful call, plus one write event per write that
 *      reached Google — both with platform 'google_ads'.
 */
import type { ConnectedAccount } from '../services/connectedAccountsDb';
import { googleAdsFailureReason, googleAdsLimitText } from '../services/googleAdsOAuthErrors';
import { watchChanges } from '../utils/acceptedChange';
import type { McpAuthMethod, recordMcpWriteExecuted } from '../services/mcpUsageEventsService';
import { MetaToolkitRefusal } from './metaToolkitErrors';
import {
  assertGoogleToolkitCall, executeGoogleToolkitRead, getGoogleToolkitManifest, isGoogleGuardedWrite, isGoogleToolkitTool, isGoogleToolkitWrite,
} from './googleToolkitManifest';
import { executeGoogleToolkitWrite } from './googleToolkitWrites';
import { GOOGLE_ADS_WRITE_TOOL } from './zomaSplitAdsTools';
import { assertGoogleLoginAlive } from './googleAdsLogin';
import { GOOGLE_ADS_PROVIDER, resolveProviderAccount } from './zomaProviders';
import { withMissingCampaigns } from './zomaAdsReport';
import { normalizeMetaCampaignIds } from '../utils/metaCampaignIds';
import { unconfirmedReason, withoutNullSettings } from './zomaWriteGuard';
import { zomaWriteKindFor } from '../services/zomaWriteKind';

export { isGoogleToolkitTool, isGoogleGuardedWrite, isGoogleToolkitWrite };

export interface GoogleToolkitCaller {
  userId: string;
  authMethod: McpAuthMethod;
  apiKeyId?: string;
  clientId?: string;
}

export interface GoogleToolkitGatewayDeps {
  listAccounts: (userId: string) => Promise<ConnectedAccount[]>;
  now: () => number;
  /** Records the single mcp_tool_used event (platform google_ads) once the call finishes; skips (ENG-3130) a result that reports failure. */
  meter: (result?: unknown) => Promise<unknown>;
  recordWrite: typeof recordMcpWriteExecuted;
  executeRead?: typeof executeGoogleToolkitRead;
  executeWrite?: (userId: string, args: any, currency: string) => Promise<any>;
  /** A foreign/unusable account (403); the gateway passes its MetaToolkitAuthError so HTTP maps it the same way. */
  accessError: (message: string, recovery?: import('./zomaProviders').ConnectionRecovery) => Error;
}

/** Entities whose UPDATE status=ENABLED is a go-live approval. Enabling a keyword is an edit. */
const GO_LIVE_ENTITIES = new Set(['CAMPAIGN', 'AD_GROUP', 'AD', 'ASSET_GROUP']);

/** ENG-3072: the scoreboard's create | edit | pause | approve for a Google write (same field Meta records). */
export function googleWriteKind(args: Record<string, unknown>) {
  const kind = zomaWriteKindFor(args.action, args, 'ENABLED');
  return kind === 'approve' && !GO_LIVE_ENTITIES.has(String(args.entity_type)) ? 'edit' : kind;
}

/**
 * ENG-3535: the dashboard shows an empty table and 0.00 spend for a campaign that is not in the account, exactly like one
 * that had no delivery. Ask the account which of the campaigns without a row it has. A failed check keeps the numbers.
 */
async function noteCampaignsMissingFromDashboard(result: any, args: any, read: (args: any) => Promise<any>): Promise<any> {
  if (args.mode !== 'dashboard' || result?.success !== true || !Array.isArray(result.summary?.campaigns)) return result;
  const withRow = new Set(result.summary.campaigns.map((c: any) => String(c?.id)));
  const ids = normalizeMetaCampaignIds(args.campaign_ids).filter((id) => /^\d+$/.test(id) && !withRow.has(id));
  if (ids.length === 0) return result;
  const found = await read({ customer_id: args.customer_id, mode: 'raw', query: `SELECT campaign.id FROM campaign WHERE campaign.id IN (${ids.join(',')})` })
    .catch(() => undefined);
  if (found?.success !== true || !Array.isArray(found.results)) return withMissingCampaigns(result, { campaign_ids_not_checked: ids });
  const inAccount = new Set(found.results.map((r: any) => String(r?.campaign?.id)));
  const missing = ids.filter((id) => !inAccount.has(id));
  return missing.length ? withMissingCampaigns(result, { campaign_ids_not_in_account: missing }) : result;
}

export async function handleGoogleToolkitCall(
  caller: GoogleToolkitCaller,
  request: { toolName: string; args?: any; sessionId?: string; userAgent?: string },
  deps: GoogleToolkitGatewayDeps,
) {
  let args = { ...(request.args ?? {}) };
  // Surface check first: nothing outside the curated list touches accounts or Google.
  assertGoogleToolkitCall(request.toolName, args);
  const write = isGoogleToolkitWrite(request.toolName, args);
  if (write) args = withoutNullSettings(args, getGoogleToolkitManifest().filter((tool) => tool.name === GOOGLE_ADS_WRITE_TOOL));

  const resolved = resolveProviderAccount(GOOGLE_ADS_PROVIDER, await deps.listAccounts(caller.userId), args.customer_id, deps.now(), caller.userId);
  if (!resolved.ok) {
    if (resolved.kind === 'ambiguous') throw new MetaToolkitRefusal(resolved.message);
    throw deps.accessError(resolved.message, resolved.connectionRecovery);
  }
  args.customer_id = resolved.accountId;
  await assertGoogleLoginAlive(caller.userId, resolved.account, deps);
  const currency = String((resolved.account.config as any)?.currency || 'USD');

  const read = (readArgs: any) =>
    (deps.executeRead ?? executeGoogleToolkitRead)(request.toolName, readArgs, { userId: caller.userId, sessionId: request.sessionId });
  const result = write
    ? await watchChanges((accepted) => (deps.executeWrite ?? executeGoogleToolkitWrite)(caller.userId, args, currency).catch(async (error: unknown) => {
      // ENG-3449: a read before the change hit Google's rate limit. Nothing was sent, so it is a refusal that can be tried again.
      const failure = googleAdsFailureReason(error);
      if (failure.code !== 429 || accepted()) throw error;
      await deps.meter({ success: false, ...failure });
      throw new MetaToolkitRefusal(`Google Ads is limiting requests, so nothing was sent and nothing was changed. ${googleAdsLimitText(error)}`.trim(), failure);
    }))
    : await noteCampaignsMissingFromDashboard(await read(args), args, read);

  // Same rule as Meta (ENG-2303 P4): only a write with a read-back verdict reached Google.
  // A metering failure never makes an executed write look failed (that invites a retry).
  if (write && typeof result?.verification === 'string') {
    await deps.recordWrite({
      product: 'zoma', // ENG-2906: every toolkit surface is the Zoma product
      userId: caller.userId,
      toolName: request.toolName,
      authMethod: caller.authMethod,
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
      writeKind: googleWriteKind(args),
    }).catch((error) => {
      console.error('[google-toolkit] write metering failed:', error instanceof Error ? error.message : error);
      result.metering = 'failed: this write executed but was not recorded in usage';
    });
  }

  await deps.meter(result);
  return result;
}
