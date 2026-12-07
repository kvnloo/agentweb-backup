/**
 * What may be written to the log about a failed call. An HTTP client's error object carries the request it made, headers and body
 * included, so only the stack (or message) and the provider's error code are kept.
 */
export function errorForLog(err: any): string {
  const code = err?.response?.data?.error?.code;
  return [String(err?.stack || err?.message || err), code && `(${code})`].filter(Boolean).join(" ");
}
