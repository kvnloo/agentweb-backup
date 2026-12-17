/**
 * Read-only StackAdapt GraphQL client (ENG-2491).
 *
 * Read-only by construction: `stackAdaptQuery` refuses, before any network call, every document that is not made
 * only of `query` operations (and fragments). A mutation, a subscription, any other top-level definition, or a
 * document this module cannot read with certainty is refused: when in doubt, nothing is sent. The documents sent
 * today are fixed strings in stackadaptReporting.ts (the model never writes GraphQL), so the guard is the second
 * line, not the only one.
 *
 * The token goes only into the Authorization header. It is never logged, and every error message that leaves this
 * module has it scrubbed.
 */

export const STACKADAPT_GRAPHQL_URL = 'https://api.stackadapt.com/graphql';

const TIMEOUT_MS = 20_000;

export type StackAdaptErrorKind = 'unauthorized' | 'rate_limited' | 'refused' | 'api_error';

export class StackAdaptError extends Error {
  constructor(message: string, readonly kind: StackAdaptErrorKind, readonly status?: number, readonly retryAfterSeconds?: number) {
    super(message);
    this.name = 'StackAdaptError';
  }
}

/** Removes the token and any bearer credential from text that may be logged or shown. */
export function scrubStackAdaptSecrets(text: string, token?: string): string {
  let out = String(text);
  if (token && token.length >= 4) out = out.split(token).join('[redacted]');
  return out.replace(/bearer\s+[^\s"',]+/gi, 'Bearer [redacted]');
}

/** Blanks out strings and comments so their contents cannot look like keywords or braces. */
function stripStringsAndComments(doc: string): string {
  let out = '';
  let i = 0;
  while (i < doc.length) {
    if (doc.startsWith('"""', i)) {
      const end = doc.indexOf('"""', i + 3);
      if (end < 0) throw new Error('unterminated block string');
      out += ' ';
      i = end + 3;
    } else if (doc[i] === '"') {
      let j = i + 1;
      while (j < doc.length && doc[j] !== '"' && doc[j] !== '\n') j += doc[j] === '\\' ? 2 : 1;
      if (doc[j] !== '"') throw new Error('unterminated string');
      out += ' ';
      i = j + 1;
    } else if (doc[i] === '#') {
      while (i < doc.length && doc[i] !== '\n') i++;
    } else {
      out += doc[i++];
    }
  }
  return out;
}

/**
 * Throws unless every top-level definition of `doc` is a `query` operation (named or shorthand `{ ... }`) or a
 * fragment. Unparseable input is refused too.
 */
export function assertQueryOnly(doc: string): void {
  if (typeof doc !== 'string' || !doc.trim()) throw new StackAdaptError('Refused: empty GraphQL document.', 'refused');
  let body: string;
  try {
    body = stripStringsAndComments(doc);
  } catch {
    throw new StackAdaptError('Refused: the GraphQL document could not be read.', 'refused');
  }
  // Belt and braces: the words are refused anywhere outside strings and comments, field names included.
  if (/\b(mutation|subscription)\b/i.test(body)) {
    throw new StackAdaptError('Refused: only read (query) operations may be sent to StackAdapt.', 'refused');
  }
  const tokens = body.match(/[A-Za-z_][A-Za-z0-9_]*|[{}()]|[^\sA-Za-z_{}(),]/g) ?? [];
  let state: 'start' | 'header' | 'body' = 'start';
  let braces = 0;
  let parens = 0;
  let definitions = 0;
  for (const t of tokens) {
    if (state === 'start') {
      if (t === '{') { state = 'body'; braces = 1; definitions++; continue; }
      if (t === 'query' || t === 'fragment') { state = 'header'; parens = 0; definitions++; continue; }
      throw new StackAdaptError('Refused: only read (query) operations may be sent to StackAdapt.', 'refused');
    }
    if (state === 'header') {
      if (t === '(') parens++;
      else if (t === ')') parens--;
      else if (t === '{' && parens === 0) { state = 'body'; braces = 1; }
      if (parens < 0) throw new StackAdaptError('Refused: the GraphQL document could not be read.', 'refused');
      continue;
    }
    if (t === '{') braces++;
    else if (t === '}' && --braces === 0) state = 'start';
  }
  if (state !== 'start' || definitions === 0) {
    throw new StackAdaptError('Refused: the GraphQL document could not be read.', 'refused');
  }
}

export interface StackAdaptQueryOptions {
  /** Dashboard reads require positive pagination evidence, including on empty pages. */
  requireCompletePageInfo?: boolean;
  fetchImpl?: typeof fetch;
}

/**
 * Sends one read-only GraphQL request with the org's token and returns `data`. Maps HTTP 401/403 and an
 * UNAUTHENTICATED GraphQL error to `unauthorized`, 429 (or a throttling error) to `rate_limited`, everything else
 * to `api_error`.
 */
export async function stackAdaptQuery<T = any>(
  token: string,
  query: string,
  variables: Record<string, unknown> = {},
  opts: StackAdaptQueryOptions = {},
): Promise<T> {
  assertQueryOnly(query);
  if (!token) throw new StackAdaptError('No StackAdapt API token.', 'unauthorized');
  const doFetch = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(STACKADAPT_GRAPHQL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    const detail = scrubStackAdaptSecrets(error instanceof Error ? error.message : String(error), token);
    throw new StackAdaptError(`Could not reach StackAdapt (${detail}).`, 'api_error');
  }

  if (res.status === 401 || res.status === 403) {
    throw new StackAdaptError('StackAdapt rejected the API token.', 'unauthorized', res.status);
  }
  if (res.status === 429) {
    const retry = Number(res.headers?.get?.('retry-after'));
    throw new StackAdaptError('StackAdapt is rate-limiting requests.', 'rate_limited', 429, Number.isFinite(retry) && retry > 0 ? retry : undefined);
  }
  let payload: any;
  try {
    payload = await res.json();
  } catch {
    throw new StackAdaptError(`StackAdapt answered ${res.status} with a body that is not JSON.`, 'api_error', res.status);
  }
  const errors: any[] = Array.isArray(payload?.errors) ? payload.errors : [];
  if (errors.length > 0) {
    const codes = errors.map((e) => String(e?.extensions?.code ?? '').toUpperCase());
    if (codes.some((c) => c === 'UNAUTHENTICATED' || c === 'FORBIDDEN')) {
      throw new StackAdaptError('StackAdapt rejected the API token.', 'unauthorized', res.status);
    }
    if (codes.some((c) => c.includes('THROTTL') || c.includes('RATE_LIMIT'))) {
      throw new StackAdaptError('StackAdapt is rate-limiting requests.', 'rate_limited', res.status);
    }
    const first = scrubStackAdaptSecrets(String(errors[0]?.message ?? 'unknown error'), token).slice(0, 300);
    throw new StackAdaptError(`StackAdapt returned an error: ${first}`, 'api_error', res.status);
  }
  if (!res.ok) throw new StackAdaptError(`StackAdapt answered ${res.status}.`, 'api_error', res.status);
  if (!payload || typeof payload !== 'object' || payload.data == null) {
    throw new StackAdaptError('StackAdapt answered without data.', 'api_error', res.status);
  }
  return payload.data as T;
}
