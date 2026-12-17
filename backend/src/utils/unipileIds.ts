/**
 * ENG-2840: Unipile account ids and URL path segments.
 *
 * Every Unipile call carries the platform API key, and the SDK builds URLs by joining path
 * segments unencoded; the URL parser then resolves dot segments and treats a backslash as a
 * slash. A caller-supplied id must therefore never be able to leave its own segment.
 */

const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Separators, query and fragment starts, and control characters (the URL parser drops tabs and newlines). */
const UNSAFE_CHARACTER = /[\/\\?#\u0000-\u001F\u007F-\u009F]/;

/** Percent-encoded dot, slash and backslash. Other escapes (non-ASCII public ids) are fine. */
const UNSAFE_ESCAPE = /%(2e|2f|5c)/i;

export function isValidUnipileAccountId(id: unknown): id is string {
  return typeof id === 'string' && ACCOUNT_ID.test(id);
}

export function isSafeUnipilePathSegment(segment: unknown): boolean {
  if (typeof segment === 'number') return Number.isFinite(segment);
  if (typeof segment !== 'string') return false;
  const trimmed = segment.trim();
  // An empty segment matters as much as a dot segment: it turns "get one account" into "list all".
  if (trimmed === '' || trimmed === '.' || trimmed === '..') return false;
  return !UNSAFE_CHARACTER.test(segment) && !UNSAFE_ESCAPE.test(segment);
}

export class UnipilePathRejectedError extends Error {
  readonly status = 400;
  readonly isUnipilePathRejection = true;

  constructor() {
    super('Invalid LinkedIn identifier: it is empty or contains characters that are not allowed.');
    this.name = 'UnipilePathRejectedError';
  }
}

/** True for a request refused here: nothing was sent, so there is no provider outcome to cache. */
export function isUnipilePathRejection(error: unknown): boolean {
  return (error as { isUnipilePathRejection?: boolean } | null | undefined)?.isUnipilePathRejection === true;
}

/**
 * The single choke point: every SDK resource sends through `client.request.send`, so checking
 * the path there covers all of them. A client without that method cannot send at all.
 */
export function guardUnipileRequestPaths<T>(client: T): T {
  const sender = (client as unknown as { request?: { send?: (options: any) => Promise<any> } })?.request;
  const send = sender?.send;
  if (!sender || typeof send !== 'function') return client;
  // A proxy, so the method stays itself in every respect except what it refuses to send.
  sender.send = new Proxy(send, {
    apply(target, _thisArg, args: [any]) {
      const path: unknown = args[0]?.path;
      if (!Array.isArray(path) || !path.every(isSafeUnipilePathSegment)) {
        return Promise.reject(new UnipilePathRejectedError());
      }
      return Reflect.apply(target, sender, args);
    },
  });
  return client;
}
