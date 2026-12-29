/**
 * ENG-3142 — minimal X (Twitter) Ads API client, OAuth 1.0a user context (utils/oauth1.ts).
 *
 *   - 3-legged connect: requestToken → authorize URL → accessToken (api.x.com/oauth/*).
 *   - xAdsRequest: one signed call to https://ads-api.x.com/<version>/..., query params signed,
 *     JSON body (POST/PUT) is not part of the signature (per X's OAuth 1.0a rules).
 *
 * The transport is injectable; nothing here reads secrets or storage.
 */
import { buildOAuth1Header, type OAuth1Credentials } from '../utils/oauth1';
import { redactCredentials } from '../utils/redactCredentials';

export const X_ADS_API_VERSION = '12';
export const X_ADS_API_BASE = `https://ads-api.x.com/${X_ADS_API_VERSION}`;
export const X_OAUTH_BASE = 'https://api.x.com/oauth';

export type XFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{
  status: number;
  text: () => Promise<string>;
}>;

/** ENG-3657: one request, reading its answer included, gives up after this long. X is asked by Zoma only. */
const X_REQUEST_TIMEOUT_MS = 30_000;
const defaultFetch: XFetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(X_REQUEST_TIMEOUT_MS) }) as any;

/** A failed Ads API call. `status` 0 = no response (network/timeout): the outcome is unknown. */
export class XAdsApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
    this.name = 'XAdsApiError';
  }
}

/** ENG-3630: why an X call failed, as a short code and HTTP status; undefined when it was not X that failed. */
export const xAdsFailureReason = (error: unknown) => (error instanceof XAdsApiError
  ? { errorCode: error.code ?? (error.status === 0 ? 'no_response' : undefined), code: error.status || undefined }
  : undefined);

function toQuery(params: Record<string, unknown> | undefined): string {
  if (!params) return '';
  const entries = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : String(v)] as [string, string]);
  return entries.length ? `?${new URLSearchParams(entries).toString()}` : '';
}

/** An answer that stops halfway is no answer: the outcome is unknown. */
async function answerText(res: { text: () => Promise<string> }, api: string): Promise<string> {
  try {
    return await res.text();
  } catch (error) {
    throw new XAdsApiError(`${api}: the response was cut off (${error instanceof Error ? error.message : String(error)})`, 0);
  }
}

/** X Ads error body → one readable message. */
function errorMessage(status: number, text: string, clean: (s: string) => string): { message: string; code?: string } {
  try {
    const body = JSON.parse(text);
    const first = Array.isArray(body?.errors) ? body.errors[0] : undefined;
    if (!first && Array.isArray(body?.operation_errors)) {
      // Batch endpoints: item-level errors, one array per input item (X preserves order).
      const items = (body.operation_errors as any[]).flatMap((errs, i) => (Array.isArray(errs) ? errs : []).map((e: any) => `item ${i + 1}: ${e?.code ?? ''} ${e?.message ?? ''}`.trim()));
      if (items.length) return { message: `X Ads API ${status}: ${clean(items.join('; '))}`.replace(/\s+/g, ' ').slice(0, 600), code: 'OPERATION_ERRORS' };
    }
    if (first) return { message: `X Ads API ${status}: ${first.code ?? ''} ${clean(String(first.message ?? ''))}`.replace(/\s+/g, ' ').trim(), code: first.code };
  } catch {
    /* not JSON */
  }
  return { message: `X Ads API ${status}: ${clean(text).slice(0, 200)}` };
}

export interface XAdsRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Path below the versioned base, e.g. "/accounts/abc/campaigns". */
  path: string;
  query?: Record<string, unknown>;
  /** JSON body (batch endpoints / PUT); not signed. */
  json?: unknown;
  credentials: OAuth1Credentials;
  fetchImpl?: XFetch;
}

export async function xAdsRequest<T = any>(opts: XAdsRequestOptions): Promise<T> {
  const method = opts.method ?? 'GET';
  const url = `${X_ADS_API_BASE}${opts.path}${toQuery(opts.query)}`;
  const headers: Record<string, string> = {
    Authorization: buildOAuth1Header({ method, url, credentials: opts.credentials }),
  };
  if (opts.json !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await (opts.fetchImpl ?? defaultFetch)(url, { method, headers, ...(opts.json !== undefined ? { body: JSON.stringify(opts.json) } : {}) });
  } catch (error) {
    throw new XAdsApiError(`X Ads API: no response was received (${error instanceof Error ? error.message : String(error)})`, 0);
  }
  const text = await answerText(res, 'X Ads API');
  if (res.status < 200 || res.status >= 300) {
    // Cleaned before errorMessage shortens it: half a credential would no longer be recognised (ENG-3449).
    const { message, code } = errorMessage(res.status, text, (s) => redactCredentials(s, Object.values(opts.credentials)));
    throw new XAdsApiError(message, res.status, code);
  }
  try {
    return (text ? JSON.parse(text) : {}) as T;
  } catch {
    throw new XAdsApiError('X Ads API returned a response that is not JSON.', res.status);
  }
}

/**
 * ENG-3555: the rows of an X list or stats answer. An answer without a list is a failed read, never an empty
 * one, so "no line items" or "no spend" can only come from X itself.
 */
export function xAdsRows(body: any): any[] {
  if (!Array.isArray(body?.data)) throw new XAdsApiError('X Ads API 200: the answer has no list', 200);
  return body.data;
}

/** ENG-3566: the object in an X single-object answer. Without one the read failed; it does not mean "not found". */
export function xAdsObject(body: any): any {
  const row = body?.data;
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new XAdsApiError('X Ads API 200: the answer has no object', 200);
  return row;
}

/** Follow `next_cursor` up to `maxPages` (X caps count at 1000 per page). `truncated`: X had more rows than were read. */
export async function xAdsListPages(opts: XAdsRequestOptions, maxPages = 5): Promise<{ rows: any[]; truncated: boolean }> {
  const rows: any[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const body = await xAdsRequest({ ...opts, query: { count: 200, ...(opts.query ?? {}), ...(cursor ? { cursor } : {}) } });
    rows.push(...xAdsRows(body));
    cursor = body?.next_cursor || undefined;
    if (!cursor) break;
  }
  return { rows, truncated: cursor !== undefined };
}

export const xAdsListAll = async (opts: XAdsRequestOptions, maxPages?: number): Promise<any[]> => (await xAdsListPages(opts, maxPages)).rows;

const parseForm = (text: string): Record<string, string> => Object.fromEntries(new URLSearchParams(text).entries());

async function oauthStep(url: string, credentials: OAuth1Credentials, extra: Record<string, string>, fetchImpl?: XFetch) {
  let res;
  try {
    res = await (fetchImpl ?? defaultFetch)(url, {
      method: 'POST',
      headers: { Authorization: buildOAuth1Header({ method: 'POST', url, credentials, extraOAuthParams: extra }) },
    });
  } catch (error) {
    throw new XAdsApiError(`X OAuth: no response was received (${error instanceof Error ? error.message : String(error)})`, 0);
  }
  const text = await answerText(res, 'X OAuth');
  if (res.status < 200 || res.status >= 300) throw new XAdsApiError(`X OAuth ${res.status}: ${redactCredentials(text, Object.values(credentials)).slice(0, 200)}`, res.status);
  return parseForm(text);
}

/** Step 1: a temporary request token bound to our callback URL. */
export async function xRequestToken(
  app: { consumerKey: string; consumerSecret: string },
  callbackUrl: string,
  fetchImpl?: XFetch,
): Promise<{ token: string; tokenSecret: string }> {
  const form = await oauthStep(`${X_OAUTH_BASE}/request_token`, app, { oauth_callback: callbackUrl }, fetchImpl);
  if (form.oauth_callback_confirmed !== 'true' || !form.oauth_token || !form.oauth_token_secret) {
    throw new XAdsApiError('X OAuth: request_token was not confirmed. Is the callback URL registered on the X app?', 400);
  }
  return { token: form.oauth_token, tokenSecret: form.oauth_token_secret };
}

/** Step 2: where the user approves access. */
export function xAuthorizeUrl(requestToken: string): string {
  return `${X_OAUTH_BASE}/authorize?oauth_token=${encodeURIComponent(requestToken)}`;
}

/** Step 3: exchange the approved request token + verifier for the user's access token. */
export async function xAccessToken(
  app: { consumerKey: string; consumerSecret: string },
  requestToken: { token: string; tokenSecret: string },
  verifier: string,
  fetchImpl?: XFetch,
): Promise<{ token: string; tokenSecret: string; userId?: string; screenName?: string }> {
  const form = await oauthStep(
    `${X_OAUTH_BASE}/access_token`,
    { ...app, token: requestToken.token, tokenSecret: requestToken.tokenSecret },
    { oauth_verifier: verifier },
    fetchImpl,
  );
  if (!form.oauth_token || !form.oauth_token_secret) throw new XAdsApiError('X OAuth: access_token response had no token.', 400);
  return { token: form.oauth_token, tokenSecret: form.oauth_token_secret, userId: form.user_id, screenName: form.screen_name };
}

/**
 * After a 401 on some call: has the user's X login really been revoked? One 401 is not proof. It
 * can also be a single badly signed request, or our own app keys being refused, and acting on it
 * would then disconnect customers whose login is fine. True only when listing the login's ad
 * accounts (the connect flow's own first read) is refused with 401 as well, while X still accepts
 * the app keys on their own. The list, not one account: a single refused account is not a dead login.
 */
export async function confirmXLoginRevoked(
  session: { credentials: OAuth1Credentials; fetchImpl?: XFetch },
  callbackUrl: string,
): Promise<boolean> {
  const { credentials, fetchImpl } = session;
  try {
    await xAdsRequest({ path: '/accounts', credentials, fetchImpl });
    return false;
  } catch (error) {
    if (!(error instanceof XAdsApiError) || error.status !== 401) return false;
  }
  try {
    // The same app-only first step as a connect. The token it returns is never used and expires on its own.
    await xRequestToken({ consumerKey: credentials.consumerKey, consumerSecret: credentials.consumerSecret }, callbackUrl, fetchImpl);
    return true;
  } catch {
    return false;
  }
}
