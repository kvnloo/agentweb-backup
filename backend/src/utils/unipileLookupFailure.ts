import { isUnipilePathRejection } from './unipileIds';

/** Wording, in a message or a provider error type, that points at the account making the lookup. */
const ACCOUNT_FAULT =
  /disconnected|session (?:expired|invalid)|not connected|please reconnect|credentials|checkpoint|restricted|account[ _]not[ _]found|too[ _]many[ _]requests|rate[ _]limit/i;

/** 401 and 403, 429, and our own lookup timeout. */
const TRANSIENT_OR_ACCOUNT = new Set(['AUTH_ERROR', 'RATE_LIMIT_ERROR', 'TIMEOUT_ERROR']);

/**
 * Whether a failed profile or company lookup may be stored in the shared lookup caches. A row
 * there answers every customer, so only a failure that is about what was asked for gets the
 * error backoff (5xx, validation). Everything else is left for the next lookup to try live:
 *   - a request refused here, which was never sent (ENG-2840);
 *   - a timeout (ENG-144): the same lookup usually succeeds minutes later;
 *   - a failure of the account that made the lookup (disconnected or expired session,
 *     credentials, checkpoint, restriction, rate limit, removed account). It would otherwise
 *     fail every target looked up through it, for every customer, even after it recovers.
 * When in doubt the answer is no: that costs one more live lookup.
 */
export function isCacheableUnipileLookupFailure(error: any): boolean {
  if (isUnipilePathRejection(error) || error?.isTimeout === true) return false;
  if (TRANSIENT_OR_ACCOUNT.has(error?.classification || error?.structuredError?.classification)) return false;
  const message: string = error?.message ?? String(error);
  return !ACCOUNT_FAULT.test(`${message} ${error?.structuredError?.code ?? ''}`);
}
