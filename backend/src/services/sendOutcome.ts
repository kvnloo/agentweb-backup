/**
 * ENG-3551: when a send fails, was the email certainly not sent, or may it have gone out all the same?
 *
 * A caller that emails many people must not try the second kind again by itself. Everything counts as "may have been sent" unless it is proven here:
 *   - it failed before the provider was asked to send (sendAsSender marks those: no account, no permission, the daily limit, the pause, ...), or
 *   - the provider answered the send with a refusal: one of the HTTP statuses below. Not among them: 408 and 5xx (the request arrived and its fate is
 *     open) and 409 (Resend: another request with this idempotency key was accepted or is running).
 */
const REFUSED = new Set([400, 401, 402, 403, 404, 405, 406, 410, 411, 413, 414, 415, 422, 429, 431, 451]);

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
  const status = err.httpStatus ?? err.response?.status ?? err.statusCode ?? err.status;
  return REFUSED.has(Number(status));
}
