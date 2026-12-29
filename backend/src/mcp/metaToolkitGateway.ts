/**
 * ENG-2283 — External-agent auth + per-call metering for Meta Toolkit calls (ENG-2268 child 3).
 *
 * The call path an external agent (e.g. Claude) uses to invoke the ENG-2282 manifest:
 *   1. authenticate with an account-scoped credential (aw_ agent API key, MCP OAuth access
 *      token, or — ENG-2496 — a zoma_ device-flow token),
 *   2. resolve the caller's connected Meta ad account (own or org-shared, same visibility
 *      Emma uses) and refuse a foreign account or a revoked/expired connection,
 *   3. execute through executeMetaToolkitCall (ENG-2268 refuses all external v1 writes),
 *   4. emit exactly ONE usage event per successful call via recordMcpToolUse.
 *
 * Storage: reuses agent API keys, MCP OAuth tokens, connected accounts and MCP usage events
 * only. No new table, key or persistence model (data-plane gate respected).
 */
import { classifyMetaReadFailure, META_PERMISSION_MESSAGE, META_RECONNECT_MESSAGE, metaGraphCode } from '../utils/metaReadErrorClass';
import { noteMetaLoginGone } from './metaLogin';
import { describeMetaError, metaErrorFields, metaFailureReason, noAnswerInReadResult, noAnswerReason, readableReadFailure } from '../utils/metaErrorDetail';
import { META_LIMITED_STATUS, metaToolkitLimit, metaToolkitWriteSent, withMetaToolkitBackoff } from '../utils/metaToolkitBackoff';
import { agentApiKeyService } from '../services/agentApiKeyService';
import { mcpOAuthService } from './oauth/oauthService';
import {
  getAccountsByUserIdIncludingOrgShared,
  type ConnectedAccount,
} from '../services/connectedAccountsDb';
import { recordMcpToolFailed, recordMcpToolRefused, recordMcpToolUse, recordMcpWriteExecuted, type McpAuthMethod } from '../services/mcpUsageEventsService';
import { failedCallReason, previewFingerprint, previewMismatchReason, rememberTokenOutcome, replayTokenOutcome, unconfirmedReason, withTokenUse } from './zomaWriteGuard';
import { assertMetaToolkitV1Call, executeMetaToolkitCall, getMetaToolkitManifest, MetaToolkitRefusal } from './metaToolkitManifest';
import { META_ADS_READ_TOOL, META_MARKETING_API_TOOL, resolveSplitAdsToolCall, withMetaReadIds } from './zomaSplitAdsTools';
import { pagedCreativeList } from './metaToolkitCreativeList';
import { isSignalsRead } from './metaToolkitSignals';
import { refusalRetryMarker, withRetryMarker } from './zomaRetryable';
import { redactCredentials } from '../utils/redactCredentials';
import { watchChanges } from '../utils/acceptedChange';
import { RateLimiter } from '../middleware/rateLimiter';
import { effectiveApiKeyScopes, findScopeDenial } from './server/apiKeyScopes';
import { AUDIENCE_TOOL_NAME, isAudienceWriteRequest, isZomaTool, linkedInAdsOfferedTo, xAdsToolkitEnabled, youtubeAdsToolkitEnabled } from './zomaToolDefinitions';
import { isExperimentRead } from './metaToolkitExperiments';
import { explainMetaError, isDiagnosticsRead } from './metaToolkitDiagnostics';
import { getMetaHelpArticles } from './metaToolkitHelp';
import { executeMetaToolkitWrite, isGuardedWriteRequest } from './metaToolkitWrites';
import { assertZomaWriteReady, runZomaTool, ZomaNotReadyError } from './zomaOnboarding';
import { googleToolkitEnabled, META_PROVIDER, resolveProviderAccount, type ConnectionRecovery } from './zomaProviders';
import { validateZomaToken, ZOMA_TOKEN_PREFIX } from './zomaDeviceFlow';
import { isMetaHealthTool, runMetaHealthTool } from './metaToolkitHealth';
import { assertMetaAccountReadArgs } from './metaToolkitReadArgs';
import { isMetaCatalogTool, runMetaCatalogTool } from './metaToolkitCatalogs';
import { EXPERIMENT_WRITE_KIND, isMetaExperimentWrite, isMetaExperimentWriteTool, runMetaExperimentWriteTool } from './metaToolkitExperimentWrites';
import { EVENT_SOURCE_WRITE_KIND, isMetaEventSourceTool, isMetaEventSourceWrite, runMetaEventSourceTool } from './metaToolkitEventSources';
import { CATALOG_FEED_WRITE_KIND, isMetaCatalogFeedTool, isMetaCatalogFeedWrite, runMetaCatalogFeedTool } from './metaToolkitCatalogFeeds';
import { CATALOG_WRITE_KIND, isMetaCatalogWrite, isMetaCatalogWriteTool, runMetaCatalogWriteTool } from './metaToolkitCatalogWrites';
import { isMetaPagesTool, runMetaPagesTool } from './metaToolkitPages';
import { AD_ACCOUNTS_TOOL_NAME, runMetaAdAccountsTool } from './metaToolkitAdAccounts';
import { isMetaBoostTool, runMetaBoostTool } from './metaToolkitBoost';
import { executeMetaToolkitCreative, isCreativeAssetRequest, prepareZomaUpload } from './metaToolkitCreatives';
import { isLifecycleWriteRequest } from './metaToolkitWriteSurface';
import { executeMetaToolkitLifecycle } from './metaToolkitLifecycle';
import { executeMetaToolkitAudience } from './metaToolkitAudiences';
import { isDatabricksClient } from './zomaDatabricksOrigin';
import {
  databricksApprovalMissing,
  DATABRICKS_APPROVAL_REQUIRED_MESSAGE,
  needsDatabricksApproval,
  previewTokenExpiry,
  withDatabricksApprovalLink,
} from './zomaDatabricksApproval';
import { defaultZomaApprovalStore, type ZomaApprovalStore } from './zomaApprovalStore';
import { withoutPreviewInternals } from './zomaChangeReview';
import { directoryClientOf, type ZomaDirectoryClient } from './zomaDirectoryClients';
import { isCatalogGatedTool, zomaUnavailableToolMessage } from './zomaUnavailableTools';
import { isMissingCatalogPermission, META_CATALOG_STATE, metaCatalogReconnectMessage, metaCatalogsOfferedTo } from './zomaCatalogAccess';
import { noteProductUse, zomaMilestone } from '../services/journeyMilestones';
import { zomaWriteKindFor } from '../services/zomaWriteKind';
import { isZomaAdsReportTool, noteCampaignsNotInAccount, runZomaAdsReport } from './zomaAdsReport';
import { isZomaIndustryBenchmarkTool, runZomaIndustryBenchmark } from './zomaIndustryBenchmark';
import { isZomaMeasurementReportTool, measurementReportsEnabledForUserId, runZomaMeasurementReport } from './zomaMeasurementReport';
import {
  defaultClassifyIndustry,
  enrollReportSchedule,
  assertReportScheduleToolCall,
  isReportScheduleWrite,
  isZomaReportScheduleTool,
  runZomaReportScheduleTool,
  type ScheduleNotice,
  storedIndustry,
} from './zomaReportSchedule';
import crypto from 'crypto';
import { assertZomaPublishAllowed, isBillableResult, isZomaPublishWrite, reportZomaBillableCall } from './zomaBilling';

/**
 * ENG-2906: every toolkit surface (Meta, Google, zoma_ tokens) is the Zoma product. The first
 * successful read / executed write moves the user's zomaStage and emits first_read /
 * first_write once. Fire-and-forget: journey capture never delays or fails a tool call.
 */
const TOOLKIT_PRODUCT = 'zoma' as const;
function journeyAfterCall(userId: string, event: 'first_read' | 'first_write', props: Record<string, unknown>) {
  void zomaMilestone(userId, event, { emit: 'if_advanced', props: { product: TOOLKIT_PRODUCT, ...props } });
}

/**
 * A change was sent to Meta: the call made such a request, and the result, or one item of a bulk result, carries a read-back
 * verdict. The verdict alone is not enough: an ARCHIVE stopped at the read before it is UNCONFIRMED too.
 */
const reachedMeta = (result: any): boolean =>
  metaToolkitWriteSent() && [result, ...(Array.isArray(result?.results) ? result.results : [])].some((write) => typeof write?.verification === 'string');

/** Says on an executed write (or each write of a bulk result) that it is missing from usage. Reads and previews are left alone. */
function markWriteNotRecorded(result: any): void {
  for (const write of Array.isArray(result?.results) ? result.results : [result]) {
    if (typeof write?.verification === 'string') write.metering = 'failed: this write executed but was not recorded in usage';
  }
}

export class MetaToolkitAuthError extends Error {
  readonly status: 401 | 403 | 429 | 503;
  readonly retryAfterSeconds?: number;
  constructor(message: string, status: 401 | 403 | 429 | 503, retryAfterSeconds?: number, readonly connectionRecovery?: ConnectionRecovery) {
    super(message);
    this.name = 'MetaToolkitAuthError';
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** OAuth callers get the same 60/min ceiling as the MCP server; API keys use their own rateLimitPerMin. */
export const META_TOOLKIT_OAUTH_MAX_PER_MINUTE = 60;
const credentialRateLimiter = new RateLimiter();

export interface MetaToolkitCaller {
  userId: string;
  authMethod: McpAuthMethod;
  apiKeyId?: string;
  /** ENG-2865: effective scopes of the aw_ key (api_key callers only). */
  apiKeyScopes?: string[];
  clientId?: string;
  /** ENG-2496 device-flow Zoma token id (never the token). */
  zomaTokenId?: string;
  /** ENG-2747: OAuth client registered from a Databricks workspace; changes that can raise spend need the user's approval (zomaDatabricksApproval.ts). */
  databricksOrigin?: boolean;
  /**
   * OAuth client registered from the Claude connectors directory or the ChatGPT apps directory
   * (zomaDirectoryClients.ts). Billing text for it carries no price, trial, checkout link or upgrade
   * prompt. Undefined for every other caller, which keeps today's text.
   */
  directoryClient?: ZomaDirectoryClient;
}

export interface MetaToolkitGatewayDeps {
  validateApiKey: (raw: string) => Promise<{ userId: string; keyId: string; expiresAt?: string; rateLimitPerMin?: number; scopes?: string[] } | null>;
  validateOAuthToken: (raw: string) => Promise<{ userId: string; clientId: string } | null>;
  /** ENG-2496 per-user Zoma token from device-flow onboarding; defaults to validateZomaToken. */
  validateZomaToken?: (raw: string) => Promise<{ userId: string; tokenId: string } | null>;
  listAccounts: (userId: string) => Promise<ConnectedAccount[]>;
  execute: typeof executeMetaToolkitCall;
  /** ENG-3760: the answer of each confirmed change per preview token, until the token expires. */
  confirmedChanges?: Map<string, { exp: number; outcome: any; call?: string }>;
  recordUsage: typeof recordMcpToolUse;
  /** Databricks "Approve makes the change": where a preview awaiting approval is kept; defaults to AW-ZomaDeviceAuth. */
  approvalStore?: () => ZomaApprovalStore;
  /** Injectable bounded BUC backoff sleep. */
  sleep?: (ms: number) => Promise<void>;
  now: () => number;
  rateLimiter?: Pick<RateLimiter, 'check'>;
  /** ENG-2303 toolkit-local Zoma tools; defaults to runZomaTool. */
  runZomaTool?: typeof runZomaTool;
  /** ENG-2303 P3 guarded writes; defaults to executeMetaToolkitWrite. */
  executeWrite?: (userId: string, args: any) => Promise<any>;
  /** ENG-2303 P4 distinct write metering; defaults to recordMcpWriteExecuted. */
  recordWrite?: typeof recordMcpWriteExecuted;
  /** Creative assets (AD_CREATIVE UPLOAD_IMAGE/UPLOAD_VIDEO/CREATE); defaults to executeMetaToolkitCreative. */
  executeCreative?: (userId: string, args: any) => Promise<any>;
  /** ENG-2922 ARCHIVE/DELETE/COPY; defaults to executeMetaToolkitLifecycle. */
  executeLifecycle?: (userId: string, args: any) => Promise<any>;
  /** ENG-2916 read-only health tools; defaults to runMetaHealthTool. */
  runHealthTool?: typeof runMetaHealthTool;
  /** ENG-2918 read-only catalog tools; defaults to runMetaCatalogTool. */
  runCatalogTool?: typeof runMetaCatalogTool;
  /** ENG-2925 catalog product / product-set writes; defaults to runMetaCatalogWriteTool. */
  runCatalogWriteTool?: typeof runMetaCatalogWriteTool;
  /** ENG-2927 catalog event sources; defaults to runMetaEventSourceTool. */
  runEventSourceTool?: typeof runMetaEventSourceTool;
  /** ENG-2980 experiment eligibility + A/B / lift writes; defaults to runMetaExperimentWriteTool. */
  runExperimentWriteTool?: typeof runMetaExperimentWriteTool;
  /** ENG-3033 ads_boost_ig_post (preview → confirm, created PAUSED); defaults to runMetaBoostTool. */
  runBoostTool?: typeof runMetaBoostTool;
  /** ENG-2926 catalog create/update, feeds, upload sessions, feed rules; defaults to runMetaCatalogFeedTool. */
  runCatalogFeedTool?: typeof runMetaCatalogFeedTool;
  /** ENG-2920 read-only Pages/Instagram/Ad Library tools; defaults to runMetaPagesTool. */
  runPagesTool?: typeof runMetaPagesTool;
  /** ENG-3040 read-only ads_get_ad_accounts; defaults to runMetaAdAccountsTool. */
  runAdAccountsTool?: typeof runMetaAdAccountsTool;
  /** zoma_prepare_upload; defaults to prepareZomaUpload. */
  prepareUpload?: (userId: string, args: any) => Promise<any>;
  /** ENG-2914 zoma_custom_audiences; defaults to executeMetaToolkitAudience. */
  executeAudience?: (userId: string, args: any) => Promise<any>;
  /** ENG-2747: redirect URIs of an OAuth client (null when unknown); defaults to mcpOAuthService.getClient. */
  getOAuthClientRedirectUris?: (clientId: string) => Promise<string[] | null>;
  /** ENG-3130: audit row for a call that failed in-band (never metered); defaults to recordMcpToolFailed. */
  recordFailure?: typeof recordMcpToolFailed;
  /** One row for a call refused or broken before it was metered; defaults to recordMcpToolRefused. */
  recordRefusal?: typeof recordMcpToolRefused;
  /** ENG-3226: refusal for a tool no customer can use today (null = available); defaults to zomaUnavailableToolMessage. */
  unavailableToolMessage?: (toolName: string, catalogsEnabled?: boolean) => string | null;
  /** Readiness check before a catalog change, the same one ads and audience changes run; defaults to assertZomaWriteReady. */
  assertCatalogWriteReady?: (userId: string) => Promise<void>;
  /** Catalog gate (zomaCatalogAccess.ts); defaults to metaCatalogsOfferedTo the caller. */
  metaCatalogsEnabledFor?: (userId: string) => Promise<boolean>;
  /** Meta connect link offered when a catalog call lacks the catalog permissions. */
  catalogReconnectLink?: (userId: string) => Promise<string>;
  /** ENG-3130: one Stripe meter event per successful call; defaults to reportZomaBillableCall (no-op while billing is off). */
  reportBillableCall?: (userId: string, identifier: string) => Promise<unknown>;
  /** ENG-3131: paywall before a write that makes ads live; defaults to assertZomaPublishAllowed (no-op while billing is off). */
  assertPublishAllowed?: (userId: string, context: { platform: string; toolName?: string; directoryClient?: ZomaDirectoryClient }) => Promise<void>;
  /** ENG-3127: last-30-day spend of a connected Meta ad account; defaults to a Graph insights read. */
  accountSpend?: (account: ConnectedAccount, accountId: string) => Promise<number | AccountSpend>;
  /** ENG-3134 zoma_ads_report; defaults to runZomaAdsReport (Graph insights read). */
  runAdsReport?: (account: ConnectedAccount, accountId: string, args: any) => Promise<any>;
  /** ENG-3156 zoma_industry_benchmark; defaults to runZomaIndustryBenchmark (Graph reads + one classification call). */
  runIndustryBenchmark?: (account: ConnectedAccount, accountId: string, userId: string, args: any) => Promise<any>;
  /** ENG-3155 per-user gate (flag or allowlist); defaults to measurementReportsEnabledForUserId. */
  measurementReportsEnabledFor?: (userId: string) => Promise<boolean>;
  /** ENG-3155 zoma_measurement_report (dark until the flag or the allowlist); defaults to runZomaMeasurementReport. */
  runMeasurementReport?: (userId: string, account: ConnectedAccount, accountId: string, args: any) => Promise<any>;
  /** ENG-3155 zoma_report_schedule; defaults to runZomaReportScheduleTool. */
  runReportScheduleTool?: (userId: string, args: any) => Promise<any>;
  /**
   * ENG-3155 auto-enrollment after a confirmed launch; defaults to enrollReportSchedule (null while the flag is off)
   * with a one-time background industry classification when none is stored.
   */
  enrollReportSchedule?: (userId: string, adAccountId: string) => Promise<ScheduleNotice | null>;
  /** ENG-3155 the industry stored on the account's report schedule (null when none or unreadable); defaults to storedIndustry. */
  getStoredIndustry?: (userId: string, adAccountId: string) => Promise<string | null>;
}

/** Per-credential ceiling for each bucket, so one key/token cannot exceed its limit by spreading calls across IPs. */
function enforceCredentialLimit(deps: MetaToolkitGatewayDeps, key: string, limit: number) {
  const result = (deps.rateLimiter ?? credentialRateLimiter).check(`meta-toolkit:${key}`, limit);
  if (!result.allowed) {
    throw new MetaToolkitAuthError(
      'Rate limit exceeded for this credential. Try again shortly.',
      429,
      Math.max(1, Math.ceil(result.resetInMs / 1000)),
    );
  }
}

const defaultDeps: MetaToolkitGatewayDeps = {
  validateApiKey: (raw) => agentApiKeyService.validateKey(raw),
  validateOAuthToken: (raw) => mcpOAuthService.validateAccessToken(raw),
  listAccounts: getAccountsByUserIdIncludingOrgShared,
  execute: executeMetaToolkitCall,
  recordUsage: recordMcpToolUse,
  now: () => Date.now(),
};

function bearerToken(authorization: string | undefined | null): string | null {
  if (!authorization) return null;
  const match = authorization.match(/^Bearer\s+(\S+)\s*$/i);
  return match ? match[1] : null;
}

const connectionUnverified = () => new MetaToolkitAuthError('Could not verify this connection right now. Try again shortly.', 503, 5);

/** A credential or its account that can't be read is a temporary failure: never a sign-out, and never let through. */
async function readCredential<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    console.error('[meta-toolkit] credential lookup failed:', error instanceof Error ? error.message : error);
    throw connectionUnverified();
  }
}

/** Authenticate an external caller. Only account-scoped credentials; the internal static token is refused. */
export async function authenticateMetaToolkitCaller(
  authorization: string | undefined | null,
  deps: MetaToolkitGatewayDeps = defaultDeps,
  /** ENG-3610: tool calls count in their own bucket, so opening many sessions (initialize, tools/list) can't use up a credential's calls. */
  bucket: 'connect' | 'call' = 'connect',
): Promise<MetaToolkitCaller> {
  const token = bearerToken(authorization);
  if (!token) throw new MetaToolkitAuthError('Missing access token.', 401);

  if (token.startsWith('aw_')) {
    const key = await readCredential(() => deps.validateApiKey(token));
    if (!key?.userId) throw new MetaToolkitAuthError('Invalid or revoked API key.', 401);
    if (key.expiresAt && Date.parse(key.expiresAt) <= deps.now()) {
      throw new MetaToolkitAuthError('API key has expired.', 401);
    }
    enforceCredentialLimit(deps, `${bucket}:key:${key.keyId}`, key.rateLimitPerMin ?? META_TOOLKIT_OAUTH_MAX_PER_MINUTE);
    return { userId: key.userId, authMethod: 'api_key', apiKeyId: key.keyId, apiKeyScopes: effectiveApiKeyScopes(key.scopes) };
  }

  if (token.startsWith(ZOMA_TOKEN_PREFIX)) {
    const zoma = await readCredential(() => (deps.validateZomaToken ?? ((raw: string) => validateZomaToken(raw)))(token));
    if (!zoma?.userId) throw new MetaToolkitAuthError('Invalid or revoked Zoma token.', 401);
    enforceCredentialLimit(deps, `${bucket}:zoma:${zoma.tokenId}`, META_TOOLKIT_OAUTH_MAX_PER_MINUTE);
    return { userId: zoma.userId, authMethod: 'zoma_token', zomaTokenId: zoma.tokenId };
  }

  const oauth = await readCredential(() => deps.validateOAuthToken(token));
  if (!oauth?.userId) throw new MetaToolkitAuthError('Invalid access token.', 401);
  enforceCredentialLimit(deps, `${bucket}:oauth:${oauth.userId}`, META_TOOLKIT_OAUTH_MAX_PER_MINUTE);
  // ENG-2747: a client registered from a Databricks workspace; its spend-raising changes need the user's approval (zomaDatabricksApproval.ts).
  // Fail closed: if the client lookup fails, the call is refused (retryable), never let through.
  let origin: OAuthClientOrigin;
  try {
    origin = await oauthClientOrigin(oauth.clientId, deps);
  } catch (error) {
    console.error('[meta-toolkit] OAuth client lookup failed:', error instanceof Error ? error.message : error);
    throw connectionUnverified();
  }
  return {
    userId: oauth.userId,
    authMethod: 'oauth',
    clientId: oauth.clientId,
    databricksOrigin: origin.databricks,
    ...(origin.directoryClient ? { directoryClient: origin.directoryClient } : {}),
  };
}

/** Where an OAuth client was registered from, read from its redirect URIs. */
interface OAuthClientOrigin {
  /** ENG-2747: a Databricks workspace (spend-raising changes need the user's approval). */
  databricks: boolean;
  /** The Claude or ChatGPT app directory (ChatGPT callers get neutral billing text). */
  directoryClient?: ZomaDirectoryClient;
}

function classifyOAuthClient(redirectUris: string[] | null): OAuthClientOrigin {
  const directoryClient = directoryClientOf(redirectUris);
  return { databricks: isDatabricksClient(redirectUris), ...(directoryClient ? { directoryClient } : {}) };
}

/**
 * ENG-2747: an OAuth client's origin. Redirect URIs are only ever appended, so a Databricks answer
 * is cached for the process lifetime; any other answer for a few minutes. Not cached when a test
 * injects its own lookup.
 */
const DATABRICKS_NEGATIVE_TTL_MS = 5 * 60 * 1000;
const oauthClientOriginCache = new Map<string, { origin: OAuthClientOrigin; until: number }>();

async function oauthClientOrigin(clientId: string, deps: MetaToolkitGatewayDeps): Promise<OAuthClientOrigin> {
  if (deps.getOAuthClientRedirectUris) return classifyOAuthClient(await deps.getOAuthClientRedirectUris(clientId));
  const now = Date.now();
  const hit = oauthClientOriginCache.get(clientId);
  if (hit && hit.until > now) return hit.origin;
  const origin = classifyOAuthClient((await mcpOAuthService.getClient(clientId))?.redirectUris ?? null);
  if (oauthClientOriginCache.size > 10_000) oauthClientOriginCache.clear();
  oauthClientOriginCache.set(clientId, { origin, until: origin.databricks ? Number.POSITIVE_INFINITY : now + DATABRICKS_NEGATIVE_TTL_MS });
  return origin;
}

/**
 * ENG-2865: aw_ keys carry the same tools:read / tools:execute boundary here as on the main
 * MCP server (ENG-1083), via the same scope helper. A write-classified call needs
 * tools:execute; a read needs tools:read. Checked before any upstream platform call.
 * OAuth and Zoma-token callers are unchanged.
 */
export function assertMetaToolkitScope(caller: MetaToolkitCaller, toolName: string, write: boolean): void {
  if (caller.authMethod !== 'api_key') return;
  const denial = findScopeDenial(
    { method: 'tools/call', params: { name: toolName } },
    caller.apiKeyScopes ?? effectiveApiKeyScopes(undefined),
    () => ({ readOnly: !write }),
  );
  if (denial) {
    throw new MetaToolkitAuthError(
      `This API key lacks the ${denial.requiredScope} scope required for ${write ? 'write' : 'read'} call ${toolName}.`,
      403,
    );
  }
}

/**
 * Resolve the Meta ad account this call runs against. A requested account must be one the
 * caller can see; without a request, exactly one usable connection must exist.
 * ENG-2823: the rule itself is the provider-neutral resolveProviderAccount (Meta = provider #1).
 */
export async function resolveMetaToolkitAdAccount(
  userId: string,
  requestedAccountId: unknown,
  deps: MetaToolkitGatewayDeps = defaultDeps,
): Promise<string> {
  return (await selectMetaToolkitAdAccount(userId, requestedAccountId, deps)).accountId;
}

type NamedAdAccount = { account_id: string; name?: string };
/** ENG-3529: set only when Zoma chose between several usable accounts, so the answer can say which one it is about. */
type ChosenAdAccount = NamedAdAccount & { chosen_by: 'highest_spend_last_30_days'; other_accounts: NamedAdAccount[] };

const nameAdAccount = (account: ConnectedAccount): NamedAdAccount => ({
  account_id: META_PROVIDER.accountIds(account)[0],
  ...(account.account_name ? { name: account.account_name } : {}),
});

async function selectMetaToolkitAdAccount(
  userId: string,
  requestedAccountId: unknown,
  deps: MetaToolkitGatewayDeps,
): Promise<{ accountId: string; chosen?: ChosenAdAccount }> {
  // ENG-3336: a supplied id must be a string/number of digits (act_ optional). String() would turn ['111'] into a
  // connected id, and an empty string would silently fall back to auto-selection.
  if (requestedAccountId !== undefined && requestedAccountId !== null) {
    const shaped = typeof requestedAccountId === 'string' || typeof requestedAccountId === 'number';
    if (!shaped || !/^\d{1,32}$/.test(META_PROVIDER.normalizeId(requestedAccountId))) {
      throw new MetaToolkitRefusal('account_id must be a Meta ad account id (digits, optionally prefixed act_); omit it to use the connected account.');
    }
  }
  const accounts = await deps.listAccounts(userId);
  const now = deps.now();
  const resolved = resolveProviderAccount(META_PROVIDER, accounts, requestedAccountId, now, userId);
  if (resolved.ok) return { accountId: resolved.accountId };
  if (resolved.kind === 'ambiguous') {
    const usable = accounts.filter((a) => META_PROVIDER.isAdAccount(a) && META_PROVIDER.isUsable(a, now));
    const picked = await pickActiveMetaAccount(userId, usable, deps);
    if (picked) {
      const named = usable.map(nameAdAccount);
      const chosen = named.find((a) => a.account_id === picked) ?? { account_id: picked };
      return {
        accountId: picked,
        chosen: { ...chosen, chosen_by: 'highest_spend_last_30_days', other_accounts: named.filter((a) => a.account_id !== picked) },
      };
    }
    throw new MetaToolkitRefusal(ambiguousAccountMessage(usable));
  }
  throw new MetaToolkitAuthError(resolved.message, 403, undefined, resolved.connectionRecovery);
}

/**
 * ENG-3127: with several usable Meta ad accounts and no account_id, run against the one account
 * that is actually advertising (strictly highest last-30-day spend, > 0). A tie, spend in different
 * currencies or no spend anywhere still refuses, but the refusal names every account so the agent can pick one.
 * Cached per user for 10 minutes so the spend probe is not repeated on every call.
 */
const ACTIVE_ACCOUNT_TTL_MS = 10 * 60 * 1000;
const activeAccountCache = new Map<string, { key: string; accountId: string | null; at: number }>();

export function __resetActiveMetaAccountCache() {
  activeAccountCache.clear();
}

/** Spend is in the ad account's own currency (ENG-3563). */
type AccountSpend = { spend: number; currency?: string };

/** ENG-3554: Meta did not say what an account spent, so no account can be called the biggest spender. */
class AccountSpendUnknown extends Error {}

async function defaultAccountSpend(account: ConnectedAccount, accountId: string): Promise<number | AccountSpend> {
  const token = (account.config as any)?.access_token;
  if (!token) return 0;
  const url = `https://graph.facebook.com/${process.env.META_API_VERSION || 'v25.0'}/act_${accountId}/insights?fields=spend,account_currency&date_preset=last_30d&access_token=${encodeURIComponent(token)}`;
  let res: Response;
  let body: any;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    body = await res.json().catch((error) => {
      // An error page that is not JSON still has its HTTP status; a cut-off or unreadable answer has nothing.
      if (res.ok) throw error;
      return null;
    });
  } catch {
    throw new AccountSpendUnknown();
  }
  if (!res.ok) {
    // Only a known lasting refusal (no permission, bad token, no such account) counts as $0, or one broken account
    // would end the automatic choice. Meta's own code decides when there is one (it also sends rate limits as HTTP
    // 400 or 403), except that HTTP 429 and 5xx are never lasting, whatever the code.
    const failure = classifyMetaReadFailure(body?.error?.code === undefined ? { status: res.status } : { error: body.error });
    const noSuchAccount = Number(body?.error?.code) === 100 && Number(body?.error?.error_subcode) === 33;
    if (res.status === 429 || res.status >= 500 || (failure.kind !== 'credential' && !noSuchAccount)) throw new AccountSpendUnknown();
    return 0;
  }
  if (!Array.isArray(body?.data)) throw new AccountSpendUnknown();
  return { spend: Number(body.data[0]?.spend ?? 0) || 0, currency: body.data[0]?.account_currency };
}

async function pickActiveMetaAccount(
  userId: string,
  usable: ConnectedAccount[],
  deps: MetaToolkitGatewayDeps,
): Promise<string | null> {
  const ids = usable.map((a) => META_PROVIDER.accountIds(a)[0]).filter(Boolean);
  const key = [...ids].sort().join(',');
  const now = deps.now();
  const cached = activeAccountCache.get(userId);
  if (cached && cached.key === key && now - cached.at < ACTIVE_ACCOUNT_TTL_MS) return cached.accountId;

  const spendOf = deps.accountSpend ?? defaultAccountSpend;
  const spends = await Promise.all(
    usable.map(async (a) => {
      const id = META_PROVIDER.accountIds(a)[0];
      try {
        const read = await spendOf(a, id);
        return { id, ...(typeof read === 'number' ? { spend: read } : read) };
      } catch (error) {
        return { id, spend: error instanceof AccountSpendUnknown ? null : 0 };
      }
    }),
  );
  // ENG-3554: the account Meta gave no answer for may be the biggest spender. Not cached, so the next call asks again.
  if (!spends.every((s): s is AccountSpend & { id: string } => s.spend !== null)) return null;
  spends.sort((x, y) => y.spend - x.spend);
  const top = spends[0];
  // An account can have two connection rows (an old `facebook` one); it does not tie with itself.
  const next = spends.find((s) => s.id !== top?.id);
  // ENG-3563: 30,000 JPY is not more than 5,000 USD. Without exchange rates, spend in different currencies has no biggest.
  const sameCurrency = new Set(spends.filter((s) => s.spend > 0).map((s) => s.currency)).size <= 1;
  const accountId = top && top.spend > 0 && sameCurrency && (!next || top.spend > next.spend) ? top.id : null;
  activeAccountCache.set(userId, { key, accountId, at: now });
  return accountId;
}

function ambiguousAccountMessage(usable: ConnectedAccount[]): string {
  const idOf = (a: ConnectedAccount) => META_PROVIDER.accountIds(a)[0];
  const list = usable
    .filter((a, i) => usable.findIndex((b) => idOf(b) === idOf(a)) === i)
    .map((a) => `${(a as any).account_name || 'Meta ad account'} (${idOf(a)})`)
    .join(', ');
  return `Multiple Meta ad accounts are connected and none is clearly the active one; pass account_id. Connected: ${list}.`;
}

// Fail closed: if the manifest cannot be read, let the error propagate so the call is
// refused (and not metered) rather than executing without the resolved account binding.
function toolAcceptsAccountId(name: string): boolean {
  // ENG-3193: the legacy call_meta_marketing_api is no longer listed; its split tools carry the same schema.
  const listed = name === META_MARKETING_API_TOOL ? META_ADS_READ_TOOL : name;
  // Schema lookup only (listing is gated per caller elsewhere): include every gated definition.
  const def = getMetaToolkitManifest(undefined, { measurementReports: true }).find((d: any) => d.name === listed);
  return !!def?.inputSchema?.properties?.account_id;
}

const SECRET_KEYS = new Set(['access_token', 'page_access_token', 'accessToken', 'pageAccessToken', 'refresh_token', 'refreshToken']);

/**
 * Remove credential fields from anything returned to an external agent. Shared Emma
 * readers (e.g. PAGE LIST) return the Page access token for internal use; an external
 * caller must never receive it (found in the 2026-10-26 Zoma creative-upload E2E).
 */
// ENG-2917: Graph paging URLs (paging.next / previous) embed the caller's access token as a
// query parameter, so strings are scrubbed too, not only credential-named keys.
const TOKEN_IN_URL = /([?&](?:access_token|appsecret_proof|input_token)=)[^&#\s"']*/gi;

export function stripCredentials<T>(value: T, depth = 0, failed = false): T {
  // ENG-3459: a token Graph echoed in prose ("Malformed access token EAAB...") is cut out too, but
  // only inside a failure result (success: false). A successful read carries the customer's own
  // names and links, and a token-shaped pattern there rewrote "EAABlackFriday2026Retargeting".
  if (typeof value === 'string') {
    const scrubbed = value.replace(TOKEN_IN_URL, '$1[redacted]');
    return (failed ? redactCredentials(scrubbed) : scrubbed) as unknown as T;
  }
  if (depth > 12 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => stripCredentials(v, depth + 1, failed)) as unknown as T;
  // A preview also has success: false, but its text is the customer's own.
  const inFailure = failed || ((value as Record<string, unknown>).success === false && typeof (value as Record<string, unknown>).preview_token !== 'string');
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEYS.has(k)) continue;
    out[k] = stripCredentials(v, depth + 1, inFailure);
  }
  return out as T;
}

type MetaToolkitCallRequest = {
  authorization?: string | null;
  toolName: string;
  args?: any;
  sessionId?: string;
  userAgent?: string;
  ref?: string;
  /** Told who the authenticated caller is (once, before the call runs), so the transport can shape its reply. */
  onCaller?: (caller: MetaToolkitCaller) => void;
};

/**
 * A failure whose reason the caller must be able to read: a refusal, or a 403 about the caller's own
 * connection ("No usable Meta ad account is connected"). 401, 429 and 503 stay protocol errors because
 * the OAuth challenge and retry handling depend on them.
 */
function isReadableFailure(error: unknown): error is Error {
  return error instanceof MetaToolkitRefusal || (error instanceof MetaToolkitAuthError && error.status === 403);
}

const defaultCatalogReconnectLink = async (userId: string) =>
  (await import('../services/metaConnectUrl')).buildMetaConnectUrl(userId, 'marketing', { ...(await import('./zomaSetupLinks')).zomaMcpStateClaims('meta'), ...META_CATALOG_STATE });

/**
 * Full external call: authenticate → resolve account → execute → meter once on success.
 * A refused or failed call is not metered.
 */
export async function handleMetaToolkitCall(request: MetaToolkitCallRequest, deps: MetaToolkitGatewayDeps = defaultDeps) {
  const caller = await authenticateMetaToolkitCaller(request.authorization, deps, 'call');
  request.onCaller?.(caller);
  return handleAuthenticatedMetaToolkitCall(caller, request, deps);
}

/**
 * The call for an already-authenticated caller. Also used by the Databricks approval page, which makes a previewed
 * change as the caller that previewed it when the user clicks Approve (zomaApprovalExecution.ts).
 */
export async function handleAuthenticatedMetaToolkitCall(
  caller: MetaToolkitCaller,
  request: Omit<MetaToolkitCallRequest, 'authorization' | 'onCaller'>,
  deps: MetaToolkitGatewayDeps = defaultDeps,
) {
  return watchChanges((accepted) => callAndExplain(caller, request, deps, accepted));
}

async function callAndExplain(
  caller: MetaToolkitCaller,
  request: Omit<MetaToolkitCallRequest, 'authorization' | 'onCaller'>,
  deps: MetaToolkitGatewayDeps,
  accepted: () => boolean,
) {
  const reconnectRefusal = async () => {
    const link = await (deps.catalogReconnectLink ?? defaultCatalogReconnectLink)(caller.userId).catch(() => undefined);
    return new MetaToolkitRefusal(metaCatalogReconnectMessage(link));
  };
  // ENG-3760: a client that lost the answer sends the same confirm again. It gets that answer before any tool runs, because
  // a tool looks at the current state first and would answer "already archived" or "campaign already in a study".
  // Only the same login repeating the same call gets it; anything else goes to the tool and its token check.
  const confirmed = (deps.confirmedChanges ??= new Map());
  const given = request.args?.confirm === true ? request.args.preview_token : undefined;
  const token = typeof given === 'string' ? given : undefined;
  const call = token && previewFingerprint({ caller, toolName: request.toolName, args: request.args });
  if (token && confirmed.get(token)?.call === call) {
    const replay = replayTokenOutcome(confirmed, token, deps.now());
    if (replay) return replay;
  }
  const audit = { recorded: false };
  try {
    const ran = await withTokenUse<any>(() => runAuthenticatedMetaToolkitCall(caller, request, deps, audit));
    let result = ran.result;
    // Databricks stage 2: a preview of a change that can raise spend carries the link where the user approves it.
    if (caller.databricksOrigin && needsDatabricksApproval(request.toolName, request.args)) {
      const executesOnApprove = await keepForApproval(caller, request.toolName, request.args, result, deps);
      result = withDatabricksApprovalLink(result, caller.userId, request.toolName, undefined, { executesOnApprove });
    }
    // A catalog write Meta refused in-band (nothing changed) for a missing permission, e.g. catalog_management
    // declined while business_management was granted: same reconnect message as a refused read.
    if (isCatalogGatedTool(request.toolName) && result?.success === false && typeof result?.message === 'string' && isMissingCatalogPermission(result.message)) {
      throw await reconnectRefusal();
    }
    // The change review (sealed into approval_url above) and the cannot-raise-spend mark are Zoma's own; no agent receives them.
    const answer: any = withoutPreviewInternals(result);
    // Only a change that was sent has a verdict. A refused one is not kept: once its cause is solved, it needs a new preview.
    // Nor is the answer of a call whose tool did not check and use the token: a video check must look again each time.
    if (token && call && ran.usedToken === token && typeof answer?.verification === 'string') {
      rememberTokenOutcome(confirmed, token, answer);
      confirmed.get(token)!.call = call;
    }
    return accepted() ? answer : withRetryMarker(answer);
  } catch (raw) {
    // A catalog tool on a Meta connection that did not grant the catalog permissions: say how to fix it
    // (reconnect and approve) instead of passing on Meta's raw "(#100) Requires business_management permission".
    let error = raw;
    if (isCatalogGatedTool(request.toolName) && raw instanceof Error && isMissingCatalogPermission(raw.message)) {
      error = await reconnectRefusal();
    }
    // A call that was refused or broke before it was metered left no trace, so the day's failure count missed it. The kind only, never the text.
    if (!audit.recorded) auditFailedCall(caller, request, deps.recordRefusal ?? recordMcpToolRefused, { errorCode: error instanceof MetaToolkitRefusal ? 'refused' : error instanceof MetaToolkitAuthError ? 'access' : 'internal' });
    // Databricks' gateway replaces the text of every MCP tool error with a generic "The external MCP tool
    // failed" line, so the model and the user never see why a call was refused (a missing approval, Meta
    // rejecting a read, no Meta account connected). Answer those to a Databricks-origin caller as a normal
    // result carrying the reason. Nothing is loosened: the call was still refused or failed, and it is not
    // metered (ENG-2747).
    if (caller.databricksOrigin && isReadableFailure(error)) {
      return { success: false, message: error.message, ...(error instanceof MetaToolkitRefusal ? refusalRetryMarker(error) : {}) };
    }
    throw error;
  }
}

/** One audit row for a call that failed: not metered and not counted as usage. Never delays or fails the call. */
function auditFailedCall(
  caller: MetaToolkitCaller,
  request: Pick<MetaToolkitCallRequest, 'toolName' | 'sessionId' | 'userAgent'>,
  record: typeof recordMcpToolFailed | typeof recordMcpToolRefused,
  why: { platform?: string; errorCode?: string; httpStatus?: number },
): void {
  void Promise.resolve()
    .then(() =>
      record({
        product: TOOLKIT_PRODUCT,
        userId: caller.userId,
        toolName: String(request.toolName).slice(0, 80),
        authMethod: caller.authMethod,
        apiKeyId: caller.apiKeyId,
        clientId: caller.clientId,
        ...(caller.databricksOrigin ? { clientType: 'databricks' as const } : {}),
        sessionId: request.sessionId,
        userAgent: request.userAgent,
        ...why,
      }),
    )
    .catch((error) => console.error('[meta-toolkit] failed-call audit failed:', error instanceof Error ? error.message : error));
}

/** JSON with object keys sorted, so the same arguments compare equal whatever their key order. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));
}

/** The previewed arguments without the confirm fields: what the Approve click repeats with confirm=true. */
function previewedArgs(args: Record<string, any> | undefined): Record<string, unknown> {
  const { confirm: _c, preview_token: _p, approval_code: _a, ...rest } = args ?? {};
  return rest;
}

/**
 * Databricks "Approve makes the change": keep a preview that needs approval so the Approve click can make it
 * (zomaApprovalStore.ts). False when it was not kept (a cut, a result without a preview, too large, or a store
 * error); the link then falls back to showing an approval code.
 */
async function keepForApproval(caller: MetaToolkitCaller, toolName: string, args: Record<string, any> | undefined, result: any, deps: MetaToolkitGatewayDeps): Promise<boolean> {
  if (!result || typeof result !== 'object' || typeof result.preview_token !== 'string' || !result.preview_token || result.spend_cannot_rise === true) return false;
  try {
    const store = (deps.approvalStore ?? defaultZomaApprovalStore)();
    return await store.putPending(result.preview_token, {
      userId: caller.userId,
      toolName,
      args: previewedArgs(args),
      caller: { ...caller },
      expiresAt: previewTokenExpiry(result.preview_token, deps.now()),
    });
  } catch (error) {
    console.error('[meta-toolkit] could not keep the preview for approval:', error instanceof Error ? error.message : error);
    return false;
  }
}

/**
 * A Databricks confirm without a valid code, of a preview kept for the Approve click: the outcome of that click
 * (not made again, not metered again), or that the user has not approved yet. Null when nothing was kept for it.
 */
async function approvalClickOutcome(caller: MetaToolkitCaller, toolName: string, args: Record<string, any> | undefined, deps: MetaToolkitGatewayDeps) {
  const previewToken = args?.preview_token;
  if (typeof previewToken !== 'string' || !previewToken) return null;
  const stored = await (deps.approvalStore ?? defaultZomaApprovalStore)().get(previewToken).catch(() => null);
  // Only the same user repeating the same call (tool and arguments) gets this preview's outcome.
  if (!stored || stored.userId !== caller.userId || stored.toolName !== toolName || stableJson(stored.args) !== stableJson(previewedArgs(args))) return null;
  if (stored.status === 'done' && stored.outcome) {
    const o = stored.outcome;
    const result = o.result && typeof o.result === 'object' ? o.result : { success: o.success, message: o.message };
    const note = o.unconfirmed
      ? 'The user approved this change and Zoma tried to make it, but could not confirm the result. Check the current state before trying again; this call did not change anything.'
      : o.success
        ? 'Zoma made this change when the user clicked Approve; this call did not change anything again.'
        : 'The user approved this change, but it was not made (see message). This call did not change anything; to try again, preview the change again.';
    return { ...(result as object), note };
  }
  return {
    success: false,
    status: stored.status === 'executing' ? 'APPROVED_IN_PROGRESS' : 'AWAITING_APPROVAL',
    message: stored.status === 'executing'
      ? 'The user approved this change and Zoma is making it now. Call again in a few seconds for the result.'
      : 'The user has not approved this change yet, so nothing has changed. Ask them to open approval_url and click Approve, then call again.',
  };
}

/** ENG-3659, ENG-3662: a creative read or an ad preview throws when Meta refuses it, or its answer is missing or unreadable; say so instead of an internal error. */
function failedReadRefusal(error: any): unknown {
  const failure = readableReadFailure({ success: false, error: error?.message });
  if (failure.errorClass) return new MetaToolkitRefusal(failure.message, { errorCode: failure.errorClass });
  const errorCode = noAnswerReason(error) ?? noAnswerInReadResult(failure);
  if (errorCode) return new MetaToolkitRefusal('Meta did not answer this read. Try it again shortly.', { errorCode });
  if (metaGraphCode(error) === undefined || !metaErrorFields(error)) return error;
  const { kind, tokenInvalid } = classifyMetaReadFailure(error);
  // A temporary failure is worded without its code, which would read as "correct the request".
  const message = kind === 'transient'
    ? `${metaErrorFields(error)?.message ?? 'Meta could not complete this read'}. Meta is temporarily unavailable or throttling; try again shortly.`
    : `Meta refused this read: ${describeMetaError(error)}${tokenInvalid ? `. ${META_RECONNECT_MESSAGE}` : ''}`;
  return new MetaToolkitRefusal(message, metaFailureReason(error));
}

/** ENG-3662, ENG-3666: a read whose failed result carries Meta's error says what to do and why it failed, as a campaign list does. */
function refusedListResult(result: any): any {
  if (result?.success !== false || result.errorClass || metaGraphCode({ error: result.details }) === undefined) return result;
  const { kind, errorClass, tokenInvalid } = classifyMetaReadFailure({ status: result.code, structuredError: result.details, message: result.message });
  const hint = kind === 'credential' ? (tokenInvalid ? META_RECONNECT_MESSAGE : META_PERMISSION_MESSAGE)
    : kind === 'transient' ? 'Meta is temporarily unavailable or throttling; try again shortly.' : '';
  // Without Meta's code when it is temporary, as in failedReadRefusal.
  const said = kind === 'transient' ? result.details.message ?? result.message : result.message;
  return { ...result, message: hint ? `${said}. ${hint}` : said, errorClass, errorType: kind === 'credential' ? 'configuration' : kind };
}

/** ENG-3662: a read that needs the user to fix the Meta connection throws a message written for the user; never answer an internal error. */
const connectionRefusal = (error: any): unknown =>
  error?.isMetaAuthError ? new MetaToolkitRefusal(error.message, { errorCode: 'auth' }) : error;

async function runAuthenticatedMetaToolkitCall(caller: MetaToolkitCaller, advertised: Omit<MetaToolkitCallRequest, 'authorization' | 'onCaller'>, deps: MetaToolkitGatewayDeps, audit: { recorded: boolean }) {
  // ENG-3463: every advertised `action` is a string enum. A non-text action (e.g. {"toString":1}) is refused here,
  // before any tool coerces it with String() and answers an internal TypeError instead of a refusal (Opslane run 3249).
  const action = advertised.args?.action;
  if (action !== undefined && action !== null && typeof action !== 'string') {
    throw new MetaToolkitRefusal(`${String(advertised.toolName).slice(0, 80)} action must be a string.`);
  }
  // ENG-3778: some clients send true as the text "true", which every tool reads as not set: a confirm like that got a new
  // preview each time. It is refused and not converted, so text never confirms a change. "false", 0 and an empty text go
  // on to the tool, which reads them as not set, as they were meant.
  for (const flag of ['confirm', 'confirm_in_use', 'update_only', 'include_inactive']) {
    const value = advertised.args?.[flag];
    const meansFalse = typeof value !== 'object' && ['', 'false', '0'].includes(String(value).trim().toLowerCase());
    if (value !== undefined && value !== null && value !== true && !meansFalse) {
      throw new MetaToolkitRefusal(`${flag} must be true or false, not ${typeof value === 'string' ? 'text' : `a ${Array.isArray(value) ? 'list' : typeof value}`}. Nothing was changed.`);
    }
  }
  // ENG-3650: the same for an entity_type that String() can't read. Any other wrong entity_type gets its tool's own refusal.
  try {
    String(advertised.args?.entity_type);
  } catch {
    throw new MetaToolkitRefusal(`${String(advertised.toolName).slice(0, 80)} entity_type must be a string.`);
  }
  // ENG-3193: a split ads tool (meta_ads_read, google_ads_write, ...) first passes its own action-set check, then
  // runs as its legacy tool through the unchanged dispatch below. Gating, scope and metering use the advertised name.
  // Databricks stage 2: approval_code is checked here and never passed on, so it is not part of the change a
  // preview_token is bound to (the confirm must match its preview exactly).
  const approvalCode = advertised.args?.approval_code;
  if (advertised.args && 'approval_code' in advertised.args) {
    const { approval_code: _approvalCode, ...rest } = advertised.args;
    advertised = { ...advertised, args: rest };
  }
  const legacyToolName = resolveSplitAdsToolCall(advertised.toolName, advertised.args);
  const dispatchName = legacyToolName ?? advertised.toolName;
  const request = { ...advertised, toolName: dispatchName, args: withMetaReadIds(dispatchName, advertised.args) };
  const toolName = advertised.toolName;
  // ENG-3226: a tool no customer can use today (Meta permission not granted) is refused before any Meta call
  // or metering, on every client (Databricks included, so it is not told to switch clients), with the reason instead of Meta's raw permission error.
  // Catalog tools are on only where zomaCatalogAccess says so (not for a directory still reviewing Zoma).
  const catalogsEnabled = isCatalogGatedTool(toolName)
    && (await (deps.metaCatalogsEnabledFor ? deps.metaCatalogsEnabledFor(caller.userId) : metaCatalogsOfferedTo(caller)));
  const unavailable = (deps.unavailableToolMessage ?? zomaUnavailableToolMessage)(toolName, catalogsEnabled);
  if (unavailable) throw new MetaToolkitRefusal(unavailable);
  // Databricks stage 2: every tool is open, but confirming a change that can raise spend needs the approval code the
  // signed-in user got from the preview's approval link. Checked before any upstream call or metering.
  if (caller.databricksOrigin && databricksApprovalMissing(caller.userId, toolName, request.args, approvalCode)) {
    const clicked = await approvalClickOutcome(caller, toolName, request.args, deps);
    if (clicked) return clicked;
    // Tool name and action only: arguments can hold ad copy and ids. Shows a model confirming without the user.
    console.warn('[meta-toolkit] databricks approval missing', {
      tool: String(toolName).slice(0, 80),
      action: typeof request.args?.action === 'string' ? request.args.action.slice(0, 40) : undefined,
    });
    throw new MetaToolkitRefusal(DATABRICKS_APPROVAL_REQUIRED_MESSAGE);
  }
  // ENG-3130: a call is billable only when it succeeded. Thrown calls never get here; a result
  // that reports failure in-band (success:false, not a preview or a dispatched write) is not
  // metered either. Each metered call is one Stripe meter event (no-op while billing is off);
  // a billing failure is logged and never fails the call.
  // ENG-3527: neither does a usage row that cannot be saved. The change is already applied by then,
  // and an error would invite a retry and a duplicate.
  let metered = false;
  // ENG-3760: a repeated confirm got the stored outcome of the first one, which was already recorded and billed.
  let replayed = false;
  const meter = async (platform?: string, result?: unknown) => {
    metered = true;
    audit.recorded = true;
    if (replayed) return true;
    // ENG-3673, ENG-3674: a handler that caught the rate limit returns a failure without a reason, a wrong one, or an ordinary
    // preview or report. The caller gets the rate limit, so the call failed, unless a change reached Meta first.
    const limited = platform === 'meta' ? metaToolkitLimit() : undefined;
    if ((limited && !reachedMeta(result)) || (result !== undefined && !isBillableResult(result))) {
      const noAnswer = platform === 'meta' && !limited ? noAnswerInReadResult(result) : undefined;
      // Not metered and not counted as usage, but still audited: any call that failed in-band (read or write) leaves a row.
      auditFailedCall(caller, advertised, deps.recordFailure ?? recordMcpToolFailed, {
        ...(platform ? { platform } : {}),
        ...failedCallReason(limited ? { errorCode: 'rate_limit', code: limited[META_LIMITED_STATUS] } : result),
        ...(noAnswer ? { errorCode: noAnswer } : {}),
        ...(!limited && (result as any)?.status === 'PREVIEW_MISMATCH' ? { errorCode: previewMismatchReason(request.args?.preview_token, deps.now()) } : {}),
      });
      return false;
    }
    void noteProductUse(caller.userId, TOOLKIT_PRODUCT);
    void Promise.resolve()
      .then(() => (deps.reportBillableCall ?? reportZomaBillableCall)(caller.userId, `zoma-${crypto.randomUUID()}`))
      .catch((error) => console.error('[meta-toolkit] billing meter failed:', error instanceof Error ? error.message : error));
    try {
      return await deps.recordUsage({
        product: TOOLKIT_PRODUCT,
        userId: caller.userId,
        toolName,
        ...(platform ? { platform } : {}),
        authMethod: caller.authMethod,
        apiKeyId: caller.apiKeyId,
        clientId: caller.clientId,
        // ENG-2747: the gateway has no client name; tag Databricks-origin OAuth callers directly.
        ...(caller.databricksOrigin ? { clientType: 'databricks' as const } : {}),
        sessionId: request.sessionId,
        userAgent: request.userAgent,
        ref: request.ref,
      });
    } catch (error) {
      console.error('[meta-toolkit] usage metering failed:', error instanceof Error ? error.message : error);
      markWriteNotRecorded(result);
      return false;
    }
  };

  // ENG-3131: the paywall sits in front of writes that make ads live (preview included, so the
  // user never approves a launch that cannot run). Reads, drafts and paused creates never reach it.
  const assertPublishAllowed = async (platform: 'meta' | 'google_ads' | 'x_ads' | 'linkedin_ads') => {
    try {
      await (deps.assertPublishAllowed ?? assertZomaPublishAllowed)(caller.userId, {
        platform,
        toolName,
        // ChatGPT callers get the refusal without a price or checkout link.
        ...(caller.directoryClient ? { directoryClient: caller.directoryClient } : {}),
      });
    } catch (error) {
      if (error instanceof ZomaNotReadyError) throw new MetaToolkitRefusal(error.message);
      throw error;
    }
  };

  // ENG-2303 P4: a write that reached Meta (it has a read-back verdict) is metered as its
  // own event kind. Previews, mismatched confirms and refused/failed writes are not.
  // A metering failure must not make an executed write look failed (that invites a retry
  // and a duplicate), so it is logged and surfaced on the result instead of thrown.
  const recordExecutedWrite = async (entityType: string, action: string, result: any, params?: unknown) => {
    if (result?.replayed === true) replayed = true;
    if (replayed || typeof result?.verification !== 'string') return;
    await (deps.recordWrite ?? recordMcpWriteExecuted)({
      product: TOOLKIT_PRODUCT,
      userId: caller.userId,
      toolName,
      authMethod: caller.authMethod,
      apiKeyId: caller.apiKeyId,
      clientId: caller.clientId,
      sessionId: request.sessionId,
      userAgent: request.userAgent,
      platform: 'meta',
      entityType,
      action,
      verification: result.verification,
      objectId: result.id ?? result.creative_id ?? result.image_hash ?? result.video_id ?? undefined,
      writeKind: zomaWriteKindFor(action, params),
      ...unconfirmedReason(result),
    }).then(() => {
      journeyAfterCall(caller.userId, 'first_write', { platform: 'meta', toolName });
    }).catch((error) => {
      console.error('[meta-toolkit] write metering failed:', error instanceof Error ? error.message : error);
      markWriteNotRecorded(result);
    });
  };

  // Creative upload staging needs no Meta account (it only mints an S3 PUT for the caller's own prefix).
  if (request.toolName === 'zoma_prepare_upload') {
    assertMetaToolkitScope(caller, request.toolName, true);
    const result = await (deps.prepareUpload ?? prepareZomaUpload)(caller.userId, request.args ?? {});
    await meter(undefined, result);
    return result;
  }

  // ENG-3155: the measurement-report schedule is Zoma's own setting (no Meta call). Not routed unless the flag is
  // on or the caller is allowlisted, so otherwise the call falls through to the v1 refusal like any unknown tool.
  const reportsEnabled = () => (deps.measurementReportsEnabledFor ?? measurementReportsEnabledForUserId)(caller.userId);
  if (isZomaReportScheduleTool(request.toolName) && (await reportsEnabled())) {
    assertReportScheduleToolCall(request.toolName, request.args);
    assertMetaToolkitScope(caller, request.toolName, isReportScheduleWrite(request.args));
    const result = await (deps.runReportScheduleTool ?? runZomaReportScheduleTool)(caller.userId, request.args ?? {});
    await meter(undefined, result);
    return result;
  }

  // ENG-2914: custom audiences run against the resolved Meta ad account. Reads need
  // tools:read; every write (and any unknown action) needs tools:execute.
  const audienceTool = request.toolName === AUDIENCE_TOOL_NAME;

  // ENG-2303: onboarding tools must work before Meta is connected, so they skip account resolution.
  if (isZomaTool(request.toolName) && !audienceTool) {
    assertMetaToolkitScope(caller, request.toolName, request.toolName === 'zoma_support_ticket');
    let result;
    try {
      // A Databricks-origin caller gets the same setup state as every client, plus a note on approvals.
      result = await (deps.runZomaTool ?? runZomaTool)(request.toolName, request.args ?? {}, {
        userId: caller.userId,
        ...(caller.databricksOrigin ? { databricks: true } : {}),
        // ChatGPT callers get plan and usage text without prices or checkout links.
        ...(caller.directoryClient ? { directoryClient: caller.directoryClient } : {}),
      });
    } catch (error) {
      if (error instanceof ZomaNotReadyError) throw new MetaToolkitRefusal(error.message);
      throw error;
    }
    // zoma_status wait=true that ended with no change is the agent waiting on the user in the browser: it is
    // repeated every ~45 seconds, so it is neither billed nor counted in the user's usage (a log line keeps the
    // trace). The call that sees the change is metered as usual.
    const idleWait = request.toolName === 'zoma_status' && (result as any)?.waited?.changed === false;
    if (idleWait) {
      console.info('[zoma] idle setup wait', { userId: caller.userId, seconds: (result as any)?.waited?.seconds, clientId: caller.clientId });
    } else {
      await meter(undefined, result);
    }
    return result;
  }

  // ENG-2823: Google Ads provider (dark until ZOMA_GOOGLE_ENABLED=true). Loaded lazily so
  // the Meta path never imports the Google stack.
  if (googleToolkitEnabled()) {
    const google = await import('./googleToolkitGateway');
    if (google.isGoogleToolkitTool(request.toolName)) {
      const googleWrite = google.isGoogleToolkitWrite(request.toolName, request.args ?? {});
      assertMetaToolkitScope(caller, toolName, googleWrite);
      if (googleWrite && isZomaPublishWrite('google_ads', request.args)) await assertPublishAllowed('google_ads');
      const recordWrite = deps.recordWrite ?? recordMcpWriteExecuted;
      const googleResult = await google.handleGoogleToolkitCall(caller, request, {
        listAccounts: deps.listAccounts,
        now: deps.now,
        meter: (result) => meter('google_ads', result),
        recordWrite: async (input) => {
          const recorded = await recordWrite({ ...input, product: TOOLKIT_PRODUCT, toolName });
          journeyAfterCall(caller.userId, 'first_write', { platform: 'google_ads', toolName });
          return recorded;
        },
        accessError: (message, recovery) => new MetaToolkitAuthError(message, 403, undefined, recovery),
      });
      if (!googleWrite) journeyAfterCall(caller.userId, 'first_read', { platform: 'google_ads', toolName });
      return stripCredentials(googleResult);
    }
  }

  // YouTube Ads (dark until ZOMA_YOUTUBE_ADS_ENABLED is "read" or "true" and Google is on), loaded lazily like Google.
  // youtube_ads_read is a read: read scope, never the paywall. youtube_ads_write is offered only in full mode: in read mode it
  // reaches this branch only to be refused (before the scope check and the paywall). A write needs the write scope, and
  // enabling anything is a go-live (status ENABLED) that passes the paywall like every Google write.
  if (youtubeAdsToolkitEnabled()) {
    const youtube = await import('./youtubeAdsToolkitGateway');
    if (youtube.isYouTubeAdsToolkitTool(request.toolName)) {
      const ytWrite = youtube.isYouTubeAdsToolkitWrite(request.toolName);
      youtube.refuseYouTubeWriteWhenNotOffered(request.toolName);
      assertMetaToolkitScope(caller, toolName, ytWrite);
      if (ytWrite && isZomaPublishWrite('google_ads', request.args)) await assertPublishAllowed('google_ads');
      const recordWrite = deps.recordWrite ?? recordMcpWriteExecuted;
      const youtubeResult = await youtube.handleYouTubeAdsToolkitCall(caller, request, {
        listAccounts: deps.listAccounts,
        now: deps.now,
        meter: (result) => meter('google_ads', result),
        recordWrite: async (input) => {
          const recorded = await recordWrite({ ...input, product: TOOLKIT_PRODUCT, toolName });
          journeyAfterCall(caller.userId, 'first_write', { platform: 'google_ads', toolName });
          return recorded;
        },
        accessError: (message, recovery) => new MetaToolkitAuthError(message, 403, undefined, recovery),
      });
      if (!ytWrite && youtubeResult?.success !== false) journeyAfterCall(caller.userId, 'first_read', { platform: 'google_ads', toolName });
      return stripCredentials(youtubeResult);
    }
  }

  // ENG-3142: X Ads provider (dark until ZOMA_X_ADS_ENABLED=true), loaded lazily like Google.
  if (xAdsToolkitEnabled()) {
    const x = await import('./xAdsToolkitGateway');
    if (x.isXAdsToolkitTool(request.toolName)) {
      const xWrite = x.isXAdsToolkitWrite(request.toolName);
      assertMetaToolkitScope(caller, request.toolName, xWrite);
      if (xWrite && isZomaPublishWrite('x_ads', request.args)) await assertPublishAllowed('x_ads');
      const recordWrite = deps.recordWrite ?? recordMcpWriteExecuted;
      const xResult = await x.handleXAdsToolkitCall(caller, request, {
        listAccounts: deps.listAccounts,
        now: deps.now,
        meter: (result) => meter('x_ads', result),
        recordWrite: async (input) => {
          const recorded = await recordWrite({ ...input, product: TOOLKIT_PRODUCT });
          journeyAfterCall(caller.userId, 'first_write', { platform: 'x_ads', toolName: request.toolName });
          return recorded;
        },
        accessError: (message, recovery) => new MetaToolkitAuthError(message, 403, undefined, recovery),
        assertPublishAllowed: () => assertPublishAllowed('x_ads'),
      });
      if (!xWrite) journeyAfterCall(caller.userId, 'first_read', { platform: 'x_ads', toolName: request.toolName });
      return stripCredentials(xResult);
    }
  }

  // LinkedIn Ads provider (dark until ZOMA_LINKEDIN_ADS_ENABLED is "read" or "true"), loaded lazily like Google and X.
  // In read mode the write tool reaches this branch only to be refused (before any lookup); it is not advertised.
  // A caller from a directory still reviewing Zoma is not routed here: its LinkedIn call is refused like any unknown tool.
  if (linkedInAdsOfferedTo(caller)) {
    const li = await import('./linkedInAdsToolkitGateway');
    if (li.isLinkedInAdsToolkitTool(request.toolName)) {
      const liWrite = li.isLinkedInAdsToolkitWrite(request.toolName);
      li.refuseLinkedInWriteWhenNotOffered(request.toolName); // read mode: refused before the scope check and the paywall
      // Shape before anything coerces an argument: a non-string action is refused here, not stringified by the paywall below.
      li.assertLinkedInAdsToolkitCall(request.toolName, request.args ?? {});
      assertMetaToolkitScope(caller, request.toolName, liWrite);
      if (liWrite && isZomaPublishWrite('linkedin_ads', request.args)) await assertPublishAllowed('linkedin_ads');
      const recordWrite = deps.recordWrite ?? recordMcpWriteExecuted;
      const liResult = await li.handleLinkedInAdsToolkitCall(caller, request, {
        listAccounts: deps.listAccounts,
        now: deps.now,
        meter: (result) => meter('linkedin_ads', result),
        recordWrite: async (input) => {
          const recorded = await recordWrite({ ...input, product: TOOLKIT_PRODUCT });
          journeyAfterCall(caller.userId, 'first_write', { platform: 'linkedin_ads', toolName: request.toolName });
          return recorded;
        },
        accessError: (message, recovery) => new MetaToolkitAuthError(message, 403, undefined, recovery),
        sleep: deps.sleep,
      });
      if (!liWrite && liResult?.success !== false) journeyAfterCall(caller.userId, 'first_read', { platform: 'linkedin_ads', toolName: request.toolName });
      return stripCredentials(liResult);
    }
  }

  const args = { ...(request.args ?? {}) };
  assertMetaToolkitScope(
    caller,
    toolName,
    audienceTool
      ? isAudienceWriteRequest(args)
      : isCreativeAssetRequest(request.toolName, args) || isGuardedWriteRequest(request.toolName, args)
        || isLifecycleWriteRequest(request.toolName, args) || isMetaCatalogWrite(request.toolName)
        || isMetaEventSourceWrite(request.toolName) || isMetaCatalogFeedWrite(request.toolName)
        || isMetaExperimentWrite(request.toolName) || isMetaBoostTool(request.toolName),
  );
  assertMetaAccountReadArgs(request.toolName, args);
  // ENG-2921: the error explainer is pure (static table) and needs no ad account.
  if (request.toolName === 'ads_get_errors' || request.toolName === 'ads_get_help_article') {
    const result = request.toolName === 'ads_get_errors' ? explainMetaError(args) : getMetaHelpArticles(args);
    await meter('meta', result);
    return result;
  }
  // ENG-3040: lists the caller's connected (own + org-shared) usable Meta ad accounts. It runs
  // before account resolution on purpose: with several accounts connected every other tool
  // answers "pass account_id", and this is how a caller finds the ids. It takes no account
  // argument, so it cannot be pointed at an account the caller has not connected.
  if (request.toolName === AD_ACCOUNTS_TOOL_NAME) {
    // Metered on what the backoff wrapper returns, not inside it: a per-account read that hit a
    // Meta rate limit is caught by the runner, and the wrapper then swaps the whole result for
    // the rate-limit one. That call failed and must not be charged.
    const outcome = await withMetaToolkitBackoff(false, deps.sleep, async () => {
      const now = deps.now();
      const own = (await deps.listAccounts(caller.userId)).filter((a) => META_PROVIDER.isAdAccount(a));
      const connected = own
        .filter((a) => META_PROVIDER.isUsable(a, now))
        .map((a) => ({ accountId: META_PROVIDER.accountIds(a)[0], name: (a as any).account_name, currency: (a.config as any)?.currency, accessToken: (a.config as any)?.access_token }))
        .filter((a) => !!a.accountId);
      const notUsable = own.filter((a) => !META_PROVIDER.isUsable(a, now)).map((a) => META_PROVIDER.accountIds(a)[0]).filter(Boolean);
      // Same rule as resolveProviderAccount: a lone connection that reconnecting cannot fix says who can.
      const unusableReason = own.length === 1 ? META_PROVIDER.unusableMessage?.(own[0], now) : undefined;
      return stripCredentials(await (deps.runAdAccountsTool ?? runMetaAdAccountsTool)(caller.userId, connected, args, undefined, unusableReason, notUsable));
    });
    // ENG-3623: as on the other reads, a login Meta says is gone is marked, so zoma_status asks for a reconnect.
    for (const row of ((outcome as any)?.accounts ?? []) as Array<{ account_id: string; read_error?: string }>) {
      if (!row.read_error) continue;
      await noteMetaLoginGone({ success: false, error: row.read_error }, caller.userId, async () => {
        const used = resolveProviderAccount(META_PROVIDER, await deps.listAccounts(caller.userId), row.account_id, deps.now(), caller.userId);
        return used.ok ? used.account : undefined;
      });
    }
    // An empty list read nothing from Meta, so it is not a metered call.
    if ((outcome as any)?.count !== 0) await meter('meta', outcome);
    return outcome;
  }
  const metaWrite = audienceTool ? isAudienceWriteRequest(args)
    : isCreativeAssetRequest(request.toolName, args) || isGuardedWriteRequest(request.toolName, args)
      || isLifecycleWriteRequest(request.toolName, args) || isMetaCatalogWrite(request.toolName)
      || isMetaEventSourceWrite(request.toolName) || isMetaCatalogFeedWrite(request.toolName)
        || isMetaExperimentWrite(request.toolName) || isMetaBoostTool(request.toolName);
  // ENG-3650: a wrong entity_type or action is named before Meta is asked which ad account to use.
  if (request.toolName === 'call_meta_marketing_api' && !metaWrite) assertMetaToolkitV1Call(request.toolName, args);
  let chosenAccount: ChosenAdAccount | undefined;
  let usedAccountId: string | undefined;
  // ENG-3623: a call Meta refused because the login is gone also marks the connection, so zoma_status asks for a reconnect.
  const noteLoginGone = async (failure: unknown) => {
    if (usedAccountId === undefined) return;
    await noteMetaLoginGone(failure, caller.userId, async () => {
      const used = resolveProviderAccount(META_PROVIDER, await deps.listAccounts(caller.userId), usedAccountId, deps.now(), caller.userId);
      return used.ok ? used.account : undefined;
    });
  };
  const answer: any = await withMetaToolkitBackoff(metaWrite, deps.sleep, async () => {
  const { accountId, chosen } = await selectMetaToolkitAdAccount(caller.userId, args.account_id, deps);
  chosenAccount = chosen;
  usedAccountId = accountId;
  if (audienceTool || toolAcceptsAccountId(toolName)) args.account_id = accountId;
  // ENG-3532, ENG-3535: a read on a campaign of another ad account says so.
  const noteMissing = (read: any) => noteCampaignsNotInAccount(request.toolName, read, args, async () => (await deps.listAccounts(caller.userId)).find(
    (a) => META_PROVIDER.isAdAccount(a) && META_PROVIDER.isUsable(a, deps.now()) && META_PROVIDER.accountIds(a).includes(accountId),
  ), accountId);

  // ENG-3134: reporting on the resolved (owned, usable) account with that connection's own token.
  // ENG-3156: the industry benchmark reads the same report on the same account.
  if (isZomaAdsReportTool(request.toolName) || isZomaIndustryBenchmarkTool(request.toolName)) {
    const account = (await deps.listAccounts(caller.userId)).find(
      (a) => META_PROVIDER.isAdAccount(a) && META_PROVIDER.isUsable(a, deps.now()) && META_PROVIDER.accountIds(a).includes(accountId),
    );
    if (!account) throw new MetaToolkitAuthError('No usable Meta ad account is connected. Connect or reconnect Meta.', 403);
    const report = isZomaIndustryBenchmarkTool(request.toolName)
      ? await (deps.runIndustryBenchmark ?? ((acc, id, uid, a) => runZomaIndustryBenchmark(acc, id, uid, a)))(account, accountId, caller.userId, args)
      : await (deps.runAdsReport ?? ((acc, id, a) => runZomaAdsReport(acc, id, a)))(account, accountId, args);
    await meter('meta');
    journeyAfterCall(caller.userId, 'first_read', { platform: 'meta', toolName });
    return stripCredentials(report);
  }

  // ENG-3155: the full measurement report (campaigns, CRM leads, breakdowns, hosted HTML) on the resolved account.
  if (isZomaMeasurementReportTool(request.toolName) && (await reportsEnabled())) {
    const account = (await deps.listAccounts(caller.userId)).find(
      (a) => META_PROVIDER.isAdAccount(a) && META_PROVIDER.isUsable(a, deps.now()) && META_PROVIDER.accountIds(a).includes(accountId),
    );
    if (!account) throw new MetaToolkitAuthError('No usable Meta ad account is connected. Connect or reconnect Meta.', 403);
    // Caller omitted the industry: use the one stored on the report schedule (user-set or classified), if any.
    const industry = args.industry === undefined ? await (deps.getStoredIndustry ?? storedIndustry)(caller.userId, accountId) : null;
    const reportArgs = industry ? { ...args, industry } : args;
    const report = await (deps.runMeasurementReport ?? runZomaMeasurementReport)(caller.userId, account, accountId, reportArgs);
    await meter('meta');
    journeyAfterCall(caller.userId, 'first_read', { platform: 'meta', toolName });
    return stripCredentials(report);
  }

  if (isSignalsRead(request.toolName)) {
    const { agentModeService } = await import('../services/agentModeService');
    const result = await agentModeService.readToolkitMetaSignals(caller.userId, request.toolName, args);
    // A Meta failure comes back as success:false (not thrown); like a refusal, it is not metered.
    await meter('meta', result);
    return stripCredentials(result);
  }

  // ENG-2916: read-only account health / learning phase on the resolved (owned) account.
  if (isMetaHealthTool(request.toolName)) {
    const health = await noteMissing(await (deps.runHealthTool ?? runMetaHealthTool)(request.toolName, caller.userId, accountId, args));
    await meter('meta', health);
    return stripCredentials(health);
  }

  // Every catalog change, preview included, needs what other changes need (a card where one is required, a usable account).
  if (isMetaCatalogWrite(request.toolName) || isMetaCatalogFeedWrite(request.toolName) || isMetaEventSourceWrite(request.toolName)) {
    try {
      await (deps.assertCatalogWriteReady ?? assertZomaWriteReady)(caller.userId);
    } catch (error) {
      if (error instanceof ZomaNotReadyError) throw new MetaToolkitRefusal(error.message);
      throw error;
    }
  }

  // ENG-2918: read-only catalog tools, scoped to the resolved account's business catalogs.
  if (isMetaCatalogTool(request.toolName)) {
    const catalogs = await (deps.runCatalogTool ?? runMetaCatalogTool)(request.toolName, caller.userId, accountId, args);
    await meter('meta', catalogs);
    return stripCredentials(catalogs);
  }

  // ENG-2925: catalog product / product-set writes (+ the read-only filter helper), scoped to
  // the resolved account's business catalogs; executed writes are metered like other writes.
  if (isMetaCatalogWriteTool(request.toolName)) {
    const result: any = await (deps.runCatalogWriteTool ?? runMetaCatalogWriteTool)(request.toolName, caller.userId, accountId, args);
    const kind = CATALOG_WRITE_KIND[request.toolName];
    if (kind) await recordExecutedWrite(kind.entityType, kind.action, result);
    await meter('meta', result);
    return stripCredentials(result);
  }

  // ENG-2927: catalog event sources (reads + preview-confirmed connect/disconnect).
  if (isMetaEventSourceTool(request.toolName)) {
    const result: any = await (deps.runEventSourceTool ?? runMetaEventSourceTool)(request.toolName, caller.userId, accountId, args);
    const kind = EVENT_SOURCE_WRITE_KIND[request.toolName];
    if (kind) await recordExecutedWrite(kind.entityType, kind.action, result);
    await meter('meta', result);
    return stripCredentials(result);
  }

  // ENG-2926: catalog create/update, product feeds, upload sessions, feed rules.
  if (isMetaCatalogFeedTool(request.toolName)) {
    const result: any = await (deps.runCatalogFeedTool ?? runMetaCatalogFeedTool)(request.toolName, caller.userId, accountId, args);
    const kind = CATALOG_FEED_WRITE_KIND[request.toolName];
    if (kind) await recordExecutedWrite(kind.entityType, kind.action, result);
    await meter('meta', result);
    return stripCredentials(result);
  }

  // ENG-2920: read-only Pages / Instagram / Ad Library tools, scoped to the resolved account.
  if (isMetaPagesTool(request.toolName)) {
    const pages = await (deps.runPagesTool ?? runMetaPagesTool)(request.toolName, caller.userId, accountId, args);
    await meter('meta', pages);
    return stripCredentials(pages);
  }

  // ENG-3033: boost an Instagram post. A write tool: preview → confirm, every entity created PAUSED.
  if (isMetaBoostTool(request.toolName)) {
    const result: any = await (deps.runBoostTool ?? runMetaBoostTool)(request.toolName, caller.userId, accountId, args);
    await recordExecutedWrite('AD', 'CREATE', result);
    await meter('meta', result);
    return stripCredentials(result);
  }

  // ENG-2980: experiment eligibility (read) + preview-confirmed A/B and lift writes.
  if (isMetaExperimentWriteTool(request.toolName)) {
    const result: any = await (deps.runExperimentWriteTool ?? runMetaExperimentWriteTool)(request.toolName, caller.userId, accountId, args);
    const kind = EXPERIMENT_WRITE_KIND[request.toolName];
    if (kind) await recordExecutedWrite(kind.entityType, kind.action, result);
    await meter('meta', result);
    return stripCredentials(result);
  }

  // ENG-2919: read-only experiment (ad study) tools; tools:read scope, no write metering.
  if (isExperimentRead(request.toolName)) {
    const { agentModeService } = await import('../services/agentModeService');
    const result = await agentModeService.readToolkitMetaExperiments(caller.userId, request.toolName, args);
    // A Meta failure comes back as success:false (not thrown); like a refusal, it is not metered.
    await meter('meta', result);
    return stripCredentials(result);
  }

  // ENG-2921: read-only account activity log; tools:read scope, no write metering.
  if (isDiagnosticsRead(request.toolName)) {
    const { agentModeService } = await import('../services/agentModeService');
    const result = await agentModeService.readToolkitMetaActivityLog(caller.userId, args);
    await meter('meta', result);
    return stripCredentials(result);
  }

  // ENG-2303 P3: CAMPAIGN/AD_SET/AD CREATE + status/budget UPDATE go through the guarded
  // preview→confirm path; every other write stays refused by assertMetaToolkitV1Call.
  // ENG-2922: ARCHIVE/DELETE/COPY use the same preview→confirm guard (metaToolkitLifecycle.ts).
  const creativeAsset = isCreativeAssetRequest(request.toolName, args);
  const lifecycle = !audienceTool && isLifecycleWriteRequest(request.toolName, args);
  const guardedWrite = audienceTool || creativeAsset || lifecycle || isGuardedWriteRequest(request.toolName, args);
  if (!audienceTool && !creativeAsset && !lifecycle && guardedWrite && isZomaPublishWrite('meta', args)) await assertPublishAllowed('meta');
  let result: any;
  if (audienceTool) result = await (deps.executeAudience ?? executeMetaToolkitAudience)(caller.userId, args);
  else if (creativeAsset) result = await (deps.executeCreative ?? executeMetaToolkitCreative)(caller.userId, args);
  else if (lifecycle) result = await (deps.executeLifecycle ?? executeMetaToolkitLifecycle)(caller.userId, args);
  else if (guardedWrite) result = await (deps.executeWrite ?? executeMetaToolkitWrite)(caller.userId, args);
  else result = pagedCreativeList(args, refusedListResult(readableReadFailure(await deps.execute(request.toolName, args, { userId: caller.userId, sessionId: request.sessionId }))));
  result = await noteMissing(result);

  // ENG-2915: a BULK_CREATE result carries one verdict per creative; each is its own write event.
  if (guardedWrite) {
    const entityType = audienceTool ? 'CUSTOM_AUDIENCE' : String(args.entity_type);
    const executedWrites: any[] = Array.isArray((result as any)?.results) ? (result as any).results : [result];
    for (const write of executedWrites) await recordExecutedWrite(entityType, String(args.action), write, args.params);
    // ENG-3155: a confirmed launch enrolls the account in measurement reports (idempotent; no-op unless the flag
    // is on or the caller is allowlisted). A schedule failure is logged and never makes the executed write look failed.
    if (!audienceTool && !creativeAsset && !lifecycle && isZomaPublishWrite('meta', args) && result?.verification === 'CONFIRMED') {
      try {
        const notice = await (deps.enrollReportSchedule ?? ((u, a) => enrollReportSchedule(u, a, { classifyIndustry: defaultClassifyIndustry })))(caller.userId, accountId);
        if (notice) result.report_schedule = notice;
      } catch (error) {
        console.error('[meta-toolkit] measurement report enrollment failed:', error instanceof Error ? error.message : error);
      }
    }
  }

  await meter('meta', result);
  if (!guardedWrite) journeyAfterCall(caller.userId, 'first_read', { platform: 'meta', toolName });
  return stripCredentials(result);
  }).catch(async (thrown) => {
    await noteLoginGone(thrown);
    const error = metaWrite ? thrown : connectionRefusal(request.toolName === 'call_meta_marketing_api' ? failedReadRefusal(thrown) : thrown);
    // ENG-3638: a call Meta refused or never answered can be thrown, so it is recorded here. Zoma's own refusals are not failures.
    const failure = error instanceof MetaToolkitRefusal ? error.failure : metaErrorFields(error) || noAnswerReason(error) ? metaFailureReason(error) : undefined;
    if (failure?.errorCode && !metered) await meter('meta', { success: false, ...failure });
    throw error;
  });
  await noteLoginGone(answer);
  // A thrown rate limit comes back as an answer, after the metering above was skipped.
  if (answer?.rate_limited === true && !metered) await meter('meta', { ...answer, errorCode: 'rate_limit', code: answer[META_LIMITED_STATUS] });
  return chosenAccount && answer && typeof answer === 'object' && !Array.isArray(answer)
    ? { ...answer, ad_account_used: stripCredentials(chosenAccount) }
    : answer;
}
