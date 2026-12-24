/**
 * ENG-3142 — X (Twitter) Ads branch of the Zoma toolkit gateway (provider #3). Reached from
 * handleMetaToolkitCall after authentication, only while ZOMA_X_ADS_ENABLED=true.
 *
 *   1. refuse anything outside the curated surface (xAdsToolkitManifest) before any lookup;
 *   2. resolve the caller's X Ads account (own or org-shared, the provider-neutral
 *      resolveProviderAccount): an account_id that is not connected is a tool error listing the
 *      connected ids; no usable connection is a 403;
 *   3. decrypt that connection's OAuth 1.0a token pair and attach the app consumer key/secret;
 *   4. reads → executeXAdsRead; writes → executeXAdsWrite (preview → confirm → apply → read-back);
 *      an X 401 is checked (confirmXLoginRevoked) and, when the login really is gone, the row is
 *      marked needs_reconnect and the caller is asked to reconnect X;
 *   5. meter: one tool-use event per call, plus one write event per write that reached X —
 *      both with platform 'x_ads'.
 */
import type { ConnectedAccount } from '../services/connectedAccountsDb';
import type { McpAuthMethod, recordMcpWriteExecuted } from '../services/mcpUsageEventsService';
import type { XAdsCredentials } from '../utils/secretsManager';
import { confirmXLoginRevoked, XAdsApiError, xAdsFailureReason } from '../services/xAdsClient';
import { xAdsMediaEnabledForUser } from './zomaToolDefinitions';
import { MetaToolkitRefusal } from './metaToolkitErrors';
import {
  assertXAdsToolkitCall, executeXAdsRead, isXAdsToolkitTool, isXAdsToolkitWrite, X_ADS_READ_TOOL, type XAdsSession,
} from './xAdsToolkitManifest';
import { resolveProviderAccount, X_ADS_PROVIDER } from './zomaProviders';
import { unconfirmedReason } from './zomaWriteGuard';

export { isXAdsToolkitTool, isXAdsToolkitWrite };

export interface XAdsToolkitCaller {
  userId: string;
  authMethod: McpAuthMethod;
  apiKeyId?: string;
  clientId?: string;
}

export interface XAdsToolkitGatewayDeps {
  listAccounts: (userId: string) => Promise<ConnectedAccount[]>;
  now: () => number;
  meter: (result?: unknown) => Promise<unknown>;
  recordWrite: typeof recordMcpWriteExecuted;
  accessError: (message: string, recovery?: import('./zomaProviders').ConnectionRecovery) => Error;
  getAppCredentials?: () => Promise<XAdsCredentials>;
  /** Encrypted stored value → plaintext (utils/crypto decryptPassword). */
  decrypt?: (ciphertext: string) => string;
  /** After a 401: is the user's X login really gone? (services/xAdsClient.ts) */
  confirmRevoked?: (session: XAdsSession) => Promise<boolean>;
  /** Sets needs_reconnect on the owner's row, so zoma_status offers a connect link. */
  markNeedsReconnect?: (ownerUserId: string, account: ConnectedAccount) => Promise<void>;
  executeRead?: typeof executeXAdsRead;
  executeWrite?: (userId: string, args: any, session: XAdsSession, currency: string, extra?: XAdsWriteExtra) => Promise<any>;
  /** The gateway's Zoma plan paywall, for writes the args alone cannot classify (ENG-3231 PROMOTED_TWEET on an ACTIVE line item). */
  assertPublishAllowed?: () => Promise<void>;
}

export interface XAdsWriteExtra {
  assertPublishAllowed?: () => Promise<void>;
  /** MEDIA UPLOAD answers most X errors itself, so it asks this before explaining a 401. */
  loginRevoked?: () => Promise<boolean>;
}

const defaultDecrypt = (ciphertext: string) => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { decryptPassword } = require('../utils/crypto') as typeof import('../utils/crypto');
  return decryptPassword(ciphertext).password;
};

const defaultAppCredentials = async () => (await import('../utils/secretsManager')).getXAdsCredentials();

const defaultMarkNeedsReconnect = async (ownerUserId: string, account: ConnectedAccount) =>
  (await import('../services/connectedAccountsDb')).updateAccountConfig(ownerUserId, 'x_ads', account.account_id,
    // The user may have reconnected while this call was running: only the login that failed is marked.
    (fresh) => ({ updates: { needs_reconnect: true }, skip: fresh.access_token !== account.config.access_token }));

export const defaultConfirmRevoked = async (session: Pick<XAdsSession, 'credentials' | 'fetchImpl'>) => {
  const [{ X_ADS_CALLBACK_PATH }, { getBackendUrl }] = await Promise.all([import('./zomaXAdsConnect'), import('./oauth/authChallenge')]);
  return confirmXLoginRevoked(session, `${getBackendUrl().replace(/\/+$/, '')}${X_ADS_CALLBACK_PATH}`);
};

/**
 * Marks every ad account saved from a revoked login (one X login can hold several), so zoma_status stops showing X as
 * connected. `callerUserId` owns the rows that name no owner. A flag that cannot be saved is logged, never thrown.
 */
export async function markXLoginRevoked(
  callerUserId: string, accounts: ConnectedAccount[], account: ConnectedAccount, token: string | undefined,
  deps: Pick<XAdsToolkitGatewayDeps, 'decrypt' | 'markNeedsReconnect'> = {},
): Promise<void> {
  const ownerOf = (a: ConnectedAccount) => (a as ConnectedAccount & { userId?: string }).userId ?? callerUserId;
  const holdsLogin = (a: ConnectedAccount) => {
    try {
      return (deps.decrypt ?? defaultDecrypt)(String(a.config.access_token)) === token;
    } catch {
      return false;
    }
  };
  const sameLogin = accounts.filter((a) => X_ADS_PROVIDER.isAdAccount(a) && ownerOf(a) === ownerOf(account) && holdsLogin(a));
  // One at a time: each update rewrites the same user's connection list.
  for (const a of sameLogin) {
    await (deps.markNeedsReconnect ?? defaultMarkNeedsReconnect)(ownerOf(a), a).catch((e) => {
      console.error('[x-ads-toolkit] could not mark the X Ads connection as revoked:', e instanceof Error ? e.message : e);
    });
  }
}

/** Turns a 4xx from X into an answer the caller can act on; anything else is returned unchanged. */
async function xCallError(
  error: unknown, caller: XAdsToolkitCaller, accounts: ConnectedAccount[], account: ConnectedAccount,
  session: XAdsSession, confirming: boolean, deps: XAdsToolkitGatewayDeps, loginRevoked: () => Promise<boolean>,
): Promise<unknown> {
  if (!(error instanceof XAdsApiError) || error.status < 400 || error.status >= 500) return error;
  if (error.status === 401 && await loginRevoked()) {
    await markXLoginRevoked(caller.userId, accounts, account, session.credentials.token, deps);
    return deps.accessError('The X Ads connection for this account was revoked or expired. Reconnect X Ads.', { error: 'authorization_expired', platform: 'x_ads' });
  }
  return new MetaToolkitRefusal(confirming ? `X rejected the change, so nothing was changed: ${error.message}` : error.message);
}

const defaultWrite = async (userId: string, args: any, session: XAdsSession, currency: string, extra?: XAdsWriteExtra) => {
  const w = await import('./xAdsToolkitWrites');
  const paywall = extra?.assertPublishAllowed;
  return w.executeXAdsWrite(userId, args, session, currency, {
    ...w.defaultXAdsWriteDeps,
    ...(paywall ? { assertPublishAllowed: () => paywall() } : {}),
    loginRevoked: extra?.loginRevoked,
  });
};

export async function handleXAdsToolkitCall(
  caller: XAdsToolkitCaller,
  request: { toolName: string; args?: any; sessionId?: string; userAgent?: string },
  deps: XAdsToolkitGatewayDeps,
) {
  const args = { ...(request.args ?? {}) };
  assertXAdsToolkitCall(request.toolName, args, xAdsMediaEnabledForUser(caller.userId));

  const accounts = await deps.listAccounts(caller.userId);
  const resolved = resolveProviderAccount(X_ADS_PROVIDER, accounts, args.account_id, deps.now(), caller.userId);
  if (!resolved.ok) {
    if (resolved.kind === 'ambiguous') throw new MetaToolkitRefusal(resolved.message);
    // A wrong account_id is an argument mistake the model can fix, so it is a tool error naming the
    // connected ids — not a transport-level 403. No usable connection at all stays the 403.
    const requested = X_ADS_PROVIDER.normalizeId(args.account_id);
    const connected = accounts.filter(X_ADS_PROVIDER.isAdAccount).flatMap(X_ADS_PROVIDER.accountIds);
    if (requested && !connected.includes(requested)) {
      throw new MetaToolkitRefusal(`X Ads account ${requested} isn't connected; connected: ${connected.length ? connected.join(', ') : 'none'}.`);
    }
    throw deps.accessError(resolved.message, resolved.connectionRecovery);
  }
  const cfg: any = resolved.account.config;
  const decrypt = deps.decrypt ?? defaultDecrypt;
  let token: string;
  let tokenSecret: string;
  try {
    token = decrypt(String(cfg.access_token));
    tokenSecret = decrypt(String(cfg.access_token_secret));
  } catch {
    throw deps.accessError('The X Ads connection could not be read. Reconnect X Ads.');
  }
  const app = await (deps.getAppCredentials ?? defaultAppCredentials)();
  const session: XAdsSession = {
    accountId: resolved.accountId,
    credentials: { consumerKey: app.consumerKey, consumerSecret: app.consumerSecret, token, tokenSecret },
    connectedAccountIds: accounts.filter(X_ADS_PROVIDER.isAdAccount).flatMap(X_ADS_PROVIDER.accountIds),
  };
  const currency = String(cfg.currency || 'USD');

  // X is asked at most once per call, however many steps need the answer.
  let revoked: Promise<boolean> | undefined;
  const loginRevoked = () => (revoked ??= (deps.confirmRevoked ?? defaultConfirmRevoked)(session));

  const write = isXAdsToolkitWrite(request.toolName);
  let result: any;
  try {
    result = write
      ? await (deps.executeWrite ?? defaultWrite)(caller.userId, args, session, currency, { assertPublishAllowed: deps.assertPublishAllowed, loginRevoked })
      : await (deps.executeRead ?? executeXAdsRead)(args, session);
  } catch (error) {
    // ENG-3630: an X failure is thrown, so it is recorded here. Zoma's own refusals are not failures.
    const failure = error instanceof MetaToolkitRefusal ? error.failure : xAdsFailureReason(error);
    if (failure) await deps.meter({ success: false, ...failure });
    throw await xCallError(error, caller, accounts, resolved.account, session, write && args.confirm === true, deps, loginRevoked);
  }

  // Only a write with a read-back verdict reached X (same rule as Meta/Google).
  if (write && typeof result?.verification === 'string') {
    await deps.recordWrite({
      product: 'zoma',
      userId: caller.userId,
      toolName: request.toolName,
      authMethod: caller.authMethod,
      apiKeyId: caller.apiKeyId,
      clientId: caller.clientId,
      sessionId: request.sessionId,
      userAgent: request.userAgent,
      platform: 'x_ads',
      entityType: String(args.entity_type),
      action: String(args.action),
      verification: result.verification,
      ...unconfirmedReason(result),
      objectId: result.id ?? undefined,
    }).catch((error) => {
      console.error('[x-ads-toolkit] write metering failed:', error instanceof Error ? error.message : error);
      result.metering = 'failed: this write executed but was not recorded in usage';
    });
  }

  await deps.meter(result);
  return result;
}

export { X_ADS_READ_TOOL };
