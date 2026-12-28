/**
 * ENG-3551: when a send fails, was the email certainly not sent, or may it have gone out all the same?
 *
 * A caller that emails many people must not try the second kind again by itself. Everything counts as "may have been sent" unless it is proven here:
 *   - it failed before the provider was asked to send (sendAsSender marks those: no account, no permission, the daily limit, the pause, ...), or
 *   - no connection to the provider was ever made, so there was nothing to send it over: see neverConnected, or
 *   - the provider answered the send with a refusal: one of the HTTP statuses below. Not among them: 408 and 5xx (the request arrived and its fate is
 *     open) and 409 (Resend: another request with this idempotency key was accepted or is running).
 */
const REFUSED = new Set([400, 401, 402, 403, 404, 405, 406, 410, 411, 413, 414, 415, 422, 429, 431, 451]);

/** The name was not found, nothing listens there, there is no route, or the server could not prove who it is (checked before anything is sent). */
const NO_CONNECTION = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EHOSTDOWN', 'EADDRNOTAVAIL',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/**
 * True when the error proves that no connection was made. A reset or a timeout proves it only when it is of the connecting itself: axios keeps that in
 * the cause, node-fetch (Gmail) in the text. Resend's library hides the error of a failed request, so nothing can be proven there.
 */
export function neverConnected(err: any): boolean {
  if (!err || err.response) return false;
  const causes = [err, err.cause].filter(Boolean);
  return causes.some((e) => NO_CONNECTION.has(e.code) || e.syscall === 'connect' || e.syscall === 'getaddrinfo' || /(^|reason: )(connect|getaddrinfo) E[A-Z]/.test(String(e.message)));
}

const notSent = new WeakSet<object>();

/** Marks an error of a send that certainly did not go out. Returns it. */
export function markNotSent<T>(err: T): T {
  if (typeof err === 'object' && err !== null) notSent.add(err);
  return err;
}

/** True only when the failed send certainly did not go out. */
export const certainlyNotSent = (err: unknown): boolean => typeof err === 'object' && err !== null && notSent.has(err);

/** The provider's own answer proves it. `mayHaveBeenSent`: set by a sender that retries, when an earlier attempt may have landed. */
export function provesNotSent(err: any): boolean {
  if (certainlyNotSent(err)) return true;
  if (!err || err.mayHaveBeenSent === true) return false;
  // Gmail's one retry only follows a 429, so two of them mean two refusals. The other typed Gmail errors are raised before the request.
  if (['GmailQuotaError', 'GmailNotConnectedError', 'GmailTokenRevokedError', 'GmailSendNotAuthorizedError'].includes(err.constructor?.name)) return true;
  return neverConnected(err) || REFUSED.has(statusOf(err));
}

const statusOf = (err: any): number => Number(err?.httpStatus ?? err?.response?.status ?? err?.statusCode ?? err?.status);

/** How long the provider asked to wait (its Retry-After: seconds or a date), in milliseconds; 0 when it did not. Resend's library does not pass it on. */
export function retryAfterMs(err: any): number {
  const headers = err?.response?.headers;
  const value = err?.retryAfter ?? headers?.['retry-after'] ?? (typeof headers?.get === 'function' ? headers.get('retry-after') : undefined);
  if (value === undefined || value === null || value === '') return 0;
  const ms = Number.isFinite(Number(value)) ? Number(value) * 1000 : new Date(String(value)).getTime() - Date.now();
  return ms > 0 ? ms : 0;
}

/**
 * What a failed send says about the NEXT one, for a caller that emails many people.
 *   'address': the provider refused this one email. The next can well go out.
 *   'sender':  the account may not send (login revoked, no permission, blocked). So will the next one be.
 *   'provider': no connection, no answer, a server error, too many requests, or anything unknown. Most likely the same for the next one.
 */
export function failureKind(err: any): 'address' | 'sender' | 'provider' {
  const status = statusOf(err);
  if ([400, 404, 410, 413, 414, 415, 422].includes(status)) return 'address';
  if ([401, 402, 403].includes(status)) return 'sender';
  if (/(NotConnected|TokenRevoked|SendNotAuthorized)Error$/.test(err?.constructor?.name ?? '')) return 'sender';
  return err?.constructor?.name === 'SenderSendError' && certainlyNotSent(err) ? 'sender' : 'provider';
}
