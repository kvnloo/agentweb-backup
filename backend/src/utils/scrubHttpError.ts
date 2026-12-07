/**
 * Removes the request from a failed HTTP call's error, in place, before anything can log it: its headers and body carry tokens
 * and client secrets. The error stays the same object, with its message, code and the provider's answer, so callers read it as before.
 */
export function scrubRequestSecrets(err: unknown): unknown {
  const failed = err as any;
  if (!failed || typeof failed !== "object") return err;
  if (failed.config) failed.config = { method: failed.config.method, url: failed.config.url };
  if (failed.request) failed.request = undefined;
  if (failed.response) {
    failed.response.config = failed.config;
    failed.response.request = undefined;
  }
  return err;
}

/** For `.catch(...)` on a call that sends a secret. */
export function rethrowWithoutRequest(err: unknown): never {
  throw scrubRequestSecrets(err);
}
