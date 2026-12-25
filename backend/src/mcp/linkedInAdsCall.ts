/**
 * Zoma LinkedIn Ads: how one LinkedIn call is made, and how its failures are told to the customer.
 * Zoma layer only: linkedInAdsService.ts (shared with Emma) is not changed and keeps its own behaviour.
 *
 *  - LinkedIn answers 403 "not configured to access the related advertiser account(s)" when the app
 *    (Development tier) has not been enabled for an ad account. The shared service rewrites that into
 *    a note for AgentWeb staff; here it becomes a customer message, per endpoint, and never a claim
 *    that anything was applied.
 *  - 429: the service returns only the status (no response headers), so Retry-After cannot be read
 *    here. The result is a structured `rate_limited` with a fixed `retry_after_seconds`; nothing is
 *    retried in a loop, and never automatically.
 *  - 401 on a token that was minted moments ago (ENG-2663: LinkedIn can reject a just-refreshed token
 *    for a while) is retried exactly once after a short delay. A 401 on an older token renews it once with
 *    the refresh token first (ENG-3517). A 401 left after that is a reconnect message. A 401 creates
 *    nothing, so repeating the call is safe for writes too.
 *  - Nothing here puts a token in a message: every message built from LinkedIn text goes through
 *    redactLinkedInText.
 */
import { LinkedInConnectionError } from '../services/linkedInAdsCredentials';
import { withLinkedInRequestTimeout } from '../services/linkedInRequestTimeout';
import { MetaToolkitRefusal, type PlatformFailure } from './metaToolkitErrors';

export const LINKEDIN_ALLOWLIST_PATTERN = /not configured to access the related advertiser account/i;

export type LinkedInFailureKind = 'not_enabled' | 'rate_limited' | 'unauthorized' | 'outcome_unknown' | 'rejected';

export interface LinkedInCallResult {
  success: boolean;
  data?: any;
  error?: string;
  status?: number;
  errorType?: string;
  fields?: string[];
}

/**
 * Classify a failed linkedInAdsService result. A failure with no definite answer (no response, 5xx,
 * 408, or a 2xx whose answer stopped halfway) is `outcome_unknown`: a write may have applied, so it is UNCONFIRMED, never "did not apply".
 */
export function classifyLinkedInFailure(result: LinkedInCallResult): LinkedInFailureKind {
  const status = result.status;
  if (status === 403 && LINKEDIN_ALLOWLIST_PATTERN.test(result.error ?? '')) return 'not_enabled';
  if (status === 429) return 'rate_limited';
  if (status === 401) return 'unauthorized';
  if (status === undefined || status < 300 || status >= 500 || status === 408) return 'outcome_unknown';
  return 'rejected';
}

/** ENG-3634: why LinkedIn failed a call, as the short code and HTTP status a failed-call row holds. Never LinkedIn's text. */
export const linkedInFailureReason = (result: LinkedInCallResult): PlatformFailure => ({
  // A success without what was asked for is no usable answer.
  errorCode: result.success ? 'outcome_unknown' : classifyLinkedInFailure(result), code: result.status || undefined,
});

/** Read mode (ZOMA_LINKEDIN_ADS_ENABLED=read): changes are not offered at all. */
export const LINKEDIN_WRITES_NOT_AVAILABLE =
  'LinkedIn Ads changes are not available yet. Creating or editing needs LinkedIn Standard-tier approval for the Zoma app, and then only works on ad accounts LinkedIn has enabled for it. Reading and reporting work.';

/** Customer message for a write LinkedIn refused because the app is not enabled for the ad account. */
export const LINKEDIN_WRITE_NOT_ENABLED =
  'LinkedIn write access is not enabled for this ad account yet, so nothing was changed. Reporting (GET_ANALYTICS) still works.';

/** Customer message for a read LinkedIn refused for the same reason, naming the endpoint. */
export const linkedInReadNotEnabled = (endpoint: string) =>
  `LinkedIn has not enabled the Zoma app for this ad account yet, so its ${endpoint} cannot be read here. Reporting (GET_ANALYTICS) still works.`;

export const linkedInReconnectMessage = (changedNothing: boolean) =>
  `LinkedIn rejected the saved connection for this ad account (it was revoked or has expired), so the LinkedIn Ads account needs to be reconnected.${changedNothing ? ' Nothing was changed.' : ''}`;

/** The saved login was refused. `loginGone`: LinkedIn said so definitely, so the gateway may mark the connection. */
export class LinkedInReconnectRefusal extends MetaToolkitRefusal {
  constructor(changedNothing: boolean, readonly loginGone: boolean) {
    super(linkedInReconnectMessage(changedNothing), { errorCode: 'unauthorized', code: 401 });
  }
}

/** LinkedIn's three answers about a dead access token (codes 65600, 65601, 65602). */
const DEAD_ACCESS_TOKEN = /invalid access token|token[^.]*\b(revoked|expired)\b/i;

/** Fixed, because the shared service does not expose LinkedIn's response headers (see the file comment). */
export const LINKEDIN_RATE_LIMIT_RETRY_SECONDS = 60;

export function linkedInRateLimitedResult(what: string, changedNothing: boolean, retryAfterSeconds = LINKEDIN_RATE_LIMIT_RETRY_SECONDS) {
  return {
    success: false as const,
    error_type: 'rate_limited' as const,
    code: 429,
    retry_after_seconds: retryAfterSeconds,
    message:
      `LinkedIn is rate limiting this app right now, so ${what} was not done${changedNothing ? ' and nothing was changed' : ''}. ` +
      `Wait about ${retryAfterSeconds} seconds, then try once more. Do not retry in a loop.`,
  };
}

/** Zoma's own per-user throttle answered, so LinkedIn was not called at all. */
export function linkedInThrottledResult(retryAfterSeconds: number) {
  return {
    success: false as const,
    error_type: 'rate_limited' as const,
    retry_after_seconds: retryAfterSeconds,
    message: `Too many LinkedIn Ads calls from this account in the last minute, so this call was not made and nothing was changed. Wait about ${retryAfterSeconds} seconds, then try again.`,
  };
}

/** A read LinkedIn refused because the app is not enabled for the ad account (structured, never thrown). */
export function linkedInNotEnabledReadResult(endpoint: string) {
  return {
    success: false as const,
    error_type: 'ad_account_not_enabled' as const,
    code: 403,
    endpoint,
    reporting_available: true,
    message: linkedInReadNotEnabled(endpoint),
  };
}

/**
 * Scrub anything shaped like a credential from text that came from or about LinkedIn, and any exact
 * secret the caller knows (the access token of the session).
 */
export function redactLinkedInText(text: string, secrets: readonly string[] = []): string {
  let out = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b(access_token|refresh_token|client_secret)\b(["']?\s*[=:]\s*["']?)[^\s"'&,}]+/gi, '$1$2[redacted]');
  for (const secret of secrets) if (secret && secret.length >= 8) out = out.split(secret).join('[redacted]');
  return out.slice(0, 1200);
}

export interface LinkedInAdsSession {
  /** Resolved LinkedIn ad account id (owned by the caller, connection usable). */
  accountId: string;
  /** Fresh access token for that connection. Never leaves the server. */
  accessToken: string;
  /** The ad account's currency (stored at connect time); empty when the connection has none. */
  currency: string;
  /** The token was minted moments ago (ENG-2663): a first 401 may be LinkedIn lag, so it is retried once. */
  freshToken?: boolean;
  /** Renews the access token with the stored refresh token and returns it; absent when there is no refresh token. */
  renewToken?: () => Promise<string>;
  /**
   * Ad account ids the caller has connected (own and org-shared). LIST_ACCOUNTS shows only these: the
   * token of an org-shared connection belongs to a teammate and can see that teammate's other accounts.
   */
  connectedAccountIds?: string[];
  /** Scopes stored with the connection; undefined for a connection that never recorded them. */
  scopes?: string[];
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Wait before the single fresh-token retry. */
  authRetryDelayMs?: number;
}

export const LINKEDIN_AUTH_RETRY_DELAY_MS = 5_000;

/**
 * Run one LinkedIn call. A 401 on an older token renews it once; a 401 on a freshly minted token is
 * retried exactly once after a short delay. With `unauthorized: 'throw'` (the default) a 401 that survives is a reconnect refusal;
 * with 'return' (the read-back after a write) it is returned so the caller reports UNCONFIRMED.
 */
export async function callLinkedIn<T extends LinkedInCallResult>(
  session: LinkedInAdsSession,
  fn: (accessToken: string) => Promise<T>,
  opts: { unauthorized?: 'throw' | 'return'; changedNothing?: boolean } = {},
): Promise<T> {
  // A failure with an errorType is the service's own update read-back (verifyUpdate) talking: the update POST
  // already SUCCEEDED and it is the follow-up GET that was answered 401. That is not a rejected write: it is
  // never retried (a second POST) and never told to the customer as "nothing was changed".
  const writeRejected = (r: T) => !r.success && r.status === 401 && r.errorType === undefined;
  const mayThrow = (opts.unauthorized ?? 'throw') === 'throw';
  const call = () => withLinkedInRequestTimeout(() => fn(session.accessToken));
  let result = await call();
  if (writeRejected(result) && !session.freshToken && session.renewToken && mayThrow) {
    try {
      session.accessToken = await session.renewToken();
    } catch (error) {
      if (!(error instanceof LinkedInConnectionError)) throw error;
      if (error.kind === 'reconnect') throw new LinkedInReconnectRefusal(opts.changedNothing ?? false, error.loginGone);
      throw new MetaToolkitRefusal(error.message, { errorCode: 'login_temporary' });
    }
    session.freshToken = true;
    result = await call();
  }
  if (writeRejected(result) && session.freshToken) {
    console.warn('[linkedin-ads-toolkit] 401 on a freshly minted token; retrying once');
    await (session.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(session.authRetryDelayMs ?? LINKEDIN_AUTH_RETRY_DELAY_MS);
    result = await call();
  }
  if (writeRejected(result) && mayThrow) {
    // A token that can be renewed, or was minted moments ago, may be refused while the login is fine.
    const loginGone = !session.freshToken && !session.renewToken && DEAD_ACCESS_TOKEN.test(result.error ?? '');
    throw new LinkedInReconnectRefusal(opts.changedNothing ?? false, loginGone);
  }
  return result;
}
