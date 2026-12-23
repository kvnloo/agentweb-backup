/**
 * ENG-3623: a Meta login the customer revoked keeps its token and end date on our side, so the connection looks usable
 * until that date passes. When a Meta call fails like that, this asks Meta about the login itself and marks it, so
 * zoma_status offers a connect link. The failed call's own answer is not changed.
 */
import type { ConnectedAccount } from '../services/connectedAccountsDb';
import { markRevokedLogin } from './adsLoginMark';
import { META_PROVIDER } from './zomaProviders';

/** How Meta, metaService and the report tools word a refused login. It only decides whether to ask; Meta's answer decides the rest. */
const LOGIN_REFUSED = /\bcode (190|102)\b|error validating access token|session has expired|access token (has )?expired|expired or was revoked/i;

/**
 * Subcodes of Meta's code 190 that only a new sign-in fixes: app removed, password changed, expired, logged out.
 * 459 and 464 are left out: the user clears those on Facebook, and the same token works again.
 */
const LOGIN_GONE_SUBCODES = new Set([458, 460, 463, 467]);

async function loginIsGone(token: string): Promise<boolean> {
  try {
    const res = await fetch(`https://graph.facebook.com/${process.env.META_API_VERSION || 'v25.0'}/me?fields=id`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    const error = ((await res.json()) as { error?: { code?: unknown; error_subcode?: unknown } } | null)?.error;
    return error?.code === 190 && LOGIN_GONE_SUBCODES.has(Number(error.error_subcode));
  } catch {
    return false;
  }
}

/** The text of a failed call: what it threw, or what a `success: false` result says. */
const failureText = (failure: unknown): string => {
  if (failure instanceof Error) return failure.message;
  const r = failure as { success?: unknown; error?: unknown; message?: unknown } | null | undefined;
  return r?.success === false ? [r.error, r.message].filter((v) => typeof v === 'string').join(' ') : '';
};

/** Marks the login behind `account` when `failure` says Meta refused it and Meta confirms that it is gone. Never throws. */
export async function noteMetaLoginGone(failure: unknown, callerUserId: string, findAccount: () => Promise<ConnectedAccount | undefined>): Promise<void> {
  if (!LOGIN_REFUSED.test(failureText(failure))) return;
  const account = await findAccount().catch(() => undefined);
  const token = (account?.config as { access_token?: string } | undefined)?.access_token;
  if (!account || !token || !(await loginIsGone(token))) return;
  // An org-shared account belongs to a teammate: it is marked on the owner's record.
  await markRevokedLogin((account as { userId?: string }).userId ?? callerUserId, META_PROVIDER, 'access_token', account);
}
