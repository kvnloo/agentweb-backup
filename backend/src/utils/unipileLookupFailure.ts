import { isUnipilePathRejection } from './unipileIds';

/**
 * Whether a failed profile or company lookup may be stored in the shared lookup caches. A row
 * there answers every customer, so only a failure that is about what was asked for gets the
 * error backoff (5xx, validation). Everything else is left for the next lookup to try live:
 *   - a request refused here, which was never sent (ENG-2840);
 *   - a timeout (ENG-144): the same lookup usually succeeds minutes later;
 *   - a failure of the account that made the lookup (disconnected or expired session,
 *     credentials, restriction). A dead session would otherwise fail every target looked up
 *     through it, for every customer, even after the account reconnects.
 */
export function isCacheableUnipileLookupFailure(error: any): boolean {
  if (isUnipilePathRejection(error) || error?.isTimeout === true) return false;
  const classification = error?.classification || error?.structuredError?.classification;
  if (classification === 'TIMEOUT_ERROR' || classification === 'AUTH_ERROR') return false;
  const message: string = error?.message ?? String(error);
  return !/disconnected|session (?:expired|invalid)|not connected|please reconnect/i.test(message);
}
