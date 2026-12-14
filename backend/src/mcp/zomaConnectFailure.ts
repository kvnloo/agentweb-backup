/**
 * A browser connect that ended on a failure page: the user declined, the login has no ad account, or Meta,
 * Google, X or LinkedIn returned an error. The page tells the user what went wrong, but the agent waiting in
 * zoma_status (wait=true) used to hear only "No change yet" for up to 10 minutes. The last failure is kept on
 * the user row (`zomaLastConnectFailure`), the next successful connect clears it, and zoma_status reports it:
 * a new failure ends a wait like any other change, with the page's own words.
 *
 * Kept import-free (the user table is loaded lazily) so every connect flow can depend on it.
 * Recording is best effort: a failed write never changes the page the user sees.
 */
import { logZomaSetup } from './zomaSetupLog';

export type ZomaFailurePlatform = 'meta' | 'google_ads' | 'x_ads' | 'linkedin_ads';

export interface ZomaConnectFailure {
  platform: ZomaFailurePlatform;
  /** The failure page's title and message, as the user saw them (without the "go back to your agent" line). */
  title: string;
  message: string;
  /** ISO time the page was shown. */
  at: string;
}

export interface ZomaConnectFailureStore {
  record(userId: string, failure: ZomaConnectFailure): Promise<void>;
  clear(userId: string): Promise<void>;
}

const PLATFORM_NAMES: Record<ZomaFailurePlatform, string> = {
  meta: 'Meta',
  google_ads: 'Google Ads',
  x_ads: 'X Ads',
  linkedin_ads: 'LinkedIn Ads',
};

const MAX_TEXT = 600;

/** The stored value, or null when it is missing or not a failure this module wrote. */
export function parseZomaConnectFailure(raw: unknown): ZomaConnectFailure | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.platform !== 'string' || !Object.prototype.hasOwnProperty.call(PLATFORM_NAMES, r.platform)) return null;
  if (typeof r.title !== 'string' || typeof r.message !== 'string' || typeof r.at !== 'string' || !r.at) return null;
  return { platform: r.platform as ZomaFailurePlatform, title: r.title, message: r.message, at: r.at };
}

/** One line for the zoma_status checklist and the wait: which connect failed and what its page said. */
export function zomaConnectFailureText(f: ZomaConnectFailure): string {
  return `The last ${PLATFORM_NAMES[f.platform]} connect did not finish. The page told the user: "${f.title}. ${f.message}"`;
}

export const defaultZomaConnectFailureStore: ZomaConnectFailureStore = {
  async record(userId, failure) {
    const { userDb } = await import('../services/db');
    await userDb.updateUser(userId, { zomaLastConnectFailure: failure });
  },
  async clear(userId) {
    const { userDb } = await import('../services/db');
    // null is a REMOVE in updateUser.
    await userDb.updateUser(userId, { zomaLastConnectFailure: null });
  },
};

/** Meta Graph `error_subcode` for "This authorization code has been used." (code 100, OAuthException). */
const META_CODE_ALREADY_USED = 36009;

/**
 * True only when the provider says the authorization code was already exchanged: what a reloaded callback page
 * sends after its first visit spent the code, so the page may follow a connect that succeeded and is not reported.
 * Reads the provider's answer as axios surfaces it (`response.data`):
 *   - OAuth 2 `invalid_grant` (RFC 6749 §5.2; Google's token endpoint answers 400 {"error":"invalid_grant"}),
 *   - Meta's OAuthException subcode 36009 "This authorization code has been used."
 * Everything else is a real failure the agent must hear about, including Meta's expired code (subcode 36007),
 * LinkedIn's `invalid_request` for a bad or expired code, client/redirect errors, 5xx and no response.
 */
export function isSpentAuthorizationCode(error: unknown): boolean {
  const data = (error as { response?: { data?: unknown } } | null)?.response?.data;
  if (!data || typeof data !== 'object') return false;
  const e = (data as { error?: unknown }).error;
  if (e === 'invalid_grant') return true;
  if (!e || typeof e !== 'object') return false;
  const meta = e as { error_subcode?: unknown; message?: unknown };
  return meta.error_subcode === META_CODE_ALREADY_USED
    || (typeof meta.message === 'string' && /^This authorization code has been used\.?$/i.test(meta.message.trim()));
}

/** Record the failure page the user is looking at. Never throws. */
export async function noteZomaConnectFailure(
  store: ZomaConnectFailureStore | undefined,
  userId: string,
  platform: ZomaFailurePlatform,
  page: { title: string; message: string },
  now: number = Date.now(),
): Promise<void> {
  if (!store) return;
  try {
    await store.record(userId, {
      platform,
      title: page.title.slice(0, MAX_TEXT),
      message: page.message.slice(0, MAX_TEXT),
      at: new Date(now).toISOString(),
    });
  } catch (error) {
    logZomaSetup({ userId, step: `${platform}_connect_failure`, outcome: 'error', reason: error });
  }
}

/** A connect finished: an earlier failure no longer describes where setup stands. Never throws. */
export async function clearZomaConnectFailure(store: ZomaConnectFailureStore | undefined, userId: string): Promise<void> {
  if (!store) return;
  try {
    await store.clear(userId);
  } catch (error) {
    logZomaSetup({ userId, step: 'connect_failure_clear', outcome: 'error', reason: error });
  }
}
