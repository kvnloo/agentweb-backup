/**
 * What may be written to the log about a failed call. An HTTP client's error object carries the request it made, headers and body
 * included, so only the stack (or message) and the provider's own error code and explanation, from its answer, are kept.
 */
export function errorForLog(err: any): string {
  const data = err?.response?.data;
  const code = data?.error?.code;
  const said = [data?.error?.message, data?.message].find((text) => typeof text === "string");
  return [String(err?.stack || err?.message || err), code && `(${code})`, said && `- ${said.slice(0, 300)}`].filter(Boolean).join(" ");
}
