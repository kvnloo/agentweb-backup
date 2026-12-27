/**
 * Fetching a URL that a caller (an agent, or an outside agent through the MCP) chose.
 *
 * Several agent tools take a URL as an argument and read it with the server's own network position: the HTML template and
 * `update_html_file` tools, `generate_book_content`, and the HTTP branch of `perform_data_analysis`. With a bare `fetch(url)` or
 * `axios.get(url)` the caller picks where the server connects, so a private address, a cloud metadata address, or a public URL that
 * redirects to one is reachable from the backend host, and the body comes back to the caller (as tool output, a saved template, or an
 * edited file).
 *
 * The tools named above fetch a caller URL only through this file. (Other tools that still fetch a caller URL with a bare client are not
 * covered by it; they are listed as follow-up work, so do not read "uses this wrapper" as "every URL tool is guarded".) It sits over the
 * existing guarded helpers in `ssrfGuard.ts` (DNS pinned to a public address, every redirect hop checked again, size and total time
 * bounded) and adds three things the tools need:
 *   - only http(s) is fetched;
 *   - a blocked URL becomes ONE generic error that carries no address, no DNS answer and no reason, so the answer cannot be used to
 *     map the internal network (a host that does not resolve and a host that resolves to a private address look the same);
 *   - the refusal is logged with the caller and the host only, never the path or query (they can hold tokens).
 *
 * No special case for our own bucket: a plain GET of one of our own public object URLs uses no server privilege, so it takes the same
 * guarded fetch (S3 resolves publicly) and needs no ownership check. Reads made with the server's credentials (SDK reads, presigned
 * URLs, writes) are a different rule: see `emma/impl/toolStorageAccess.ts`.
 *
 * Kept out of `ssrfGuard.ts` on purpose: that file stays free of anything that logs or knows about tools.
 */
import {
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_REDIRECTS,
  PublicStream,
  RedirectFetchDeps,
  SsrfBlockedError,
  fetchBufferFollowingRedirects,
  openPublicStreamFollowingRedirects,
} from './ssrfGuard';

/** Default cap for a caller URL whose body is text we hand to a model or edit (HTML pages, research text). */
export const CALLER_URL_MAX_TEXT_BYTES = 20 * 1024 * 1024;

/** Default total time for one caller URL, redirects included. */
export const CALLER_URL_TIMEOUT_MS = 30_000;

/** What a caller is told when the URL cannot be fetched for any safety reason. Deliberately says nothing about why. */
export const CALLER_URL_BLOCKED_MESSAGE = 'That URL cannot be fetched. Use a public https link.';

/** The URL was refused before or while fetching (not http(s), private or internal target, did not resolve, bad redirect). */
export class CallerUrlBlockedError extends Error {
  constructor() {
    super(CALLER_URL_BLOCKED_MESSAGE);
    this.name = 'CallerUrlBlockedError';
  }
}

/** The body is larger than the cap the tool allows. The limit is not secret, so it is part of the message. */
export class CallerUrlTooLargeError extends Error {
  constructor(public readonly maxBytes: number) {
    super(`The file is larger than the ${maxBytes}-byte limit for this tool.`);
    this.name = 'CallerUrlTooLargeError';
  }
}

export interface CallerUrlFetchOptions {
  /** Tool name, for the log line only. */
  tool: string;
  /** The caller, for the log line only. */
  userId?: string | null;
  /** Largest body accepted. */
  maxBytes: number;
  /** Total time for the whole fetch, redirects included. */
  timeoutMs?: number;
  /** Test seam for the resolver and the transport (same as the underlying helper). */
  deps?: RedirectFetchDeps;
}

/** Messages the transport and the helper use when a body is over the cap. */
const TOO_LARGE = /too large|maxContentLength|maxBodyLength/i;

/** The helper's plain error for a redirect to a non-http(s) scheme. A refusal like any other: it gets the same generic answer. */
const NON_HTTP_REDIRECT = /non-http\(s\) redirect/i;

function refuse(opts: CallerUrlFetchOptions, host: string, notAUrl = false): never {
  // Host only: a path or query can carry a token, and the rest is chosen by the caller. A string that is not a URL at all is a caller's
  // mistake (a file name), not an attempt on an address, so it is logged under its own event and kept out of the blocked-URL count.
  const event = notAUrl ? 'caller_url_invalid' : 'caller_url_blocked';
  console.warn(JSON.stringify({ event, tool: opts.tool, userId: opts.userId ?? null, host: host.slice(0, 100) }));
  throw new CallerUrlBlockedError();
}

/** Runs `fetchIt` for an http(s) address and turns every refusal of the guard into the one generic error. */
async function guarded<T>(rawUrl: string, opts: CallerUrlFetchOptions, fetchIt: () => Promise<T>): Promise<T> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return refuse(opts, 'invalid', true);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return refuse(opts, 'not-http');

  try {
    return await fetchIt();
  } catch (error: any) {
    if (error instanceof SsrfBlockedError || NON_HTTP_REDIRECT.test(String(error?.message || ''))) return refuse(opts, parsed.hostname);
    if (TOO_LARGE.test(String(error?.message || ''))) throw new CallerUrlTooLargeError(opts.maxBytes);
    throw error;
  }
}

/**
 * Fetch `rawUrl` as bytes. Throws `CallerUrlBlockedError` for anything the SSRF guard refuses (one generic message),
 * `CallerUrlTooLargeError` over the cap, and the underlying error unchanged for everything else (a 404, a timeout), so a tool keeps
 * telling those apart as it did before.
 */
export async function fetchCallerUrlBuffer(
  rawUrl: string,
  opts: CallerUrlFetchOptions,
): Promise<{ buffer: Buffer; contentType: string; finalUrl: string }> {
  return guarded(rawUrl, opts, () =>
    fetchBufferFollowingRedirects(rawUrl, opts.deps ?? {}, DEFAULT_MAX_REDIRECTS, opts.timeoutMs ?? CALLER_URL_TIMEOUT_MS, opts.maxBytes),
  );
}

/**
 * Open `rawUrl` as a stream, for a file too big to hold in memory. Refuses like `fetchCallerUrlBuffer`. A body that turns out larger than
 * the cap while it is read ends the stream with the helper's own "file too large" error.
 */
export async function openCallerUrlStream(
  rawUrl: string,
  opts: Omit<CallerUrlFetchOptions, 'deps'> & { idleTimeoutMs?: number },
): Promise<PublicStream> {
  return guarded(rawUrl, opts, () =>
    openPublicStreamFollowingRedirects(rawUrl, opts.maxBytes, opts.timeoutMs ?? CALLER_URL_TIMEOUT_MS, { idleTimeoutMs: opts.idleTimeoutMs }),
  );
}

/** Decodes %XX in place, byte by byte: String.replace with a callback runs out of memory on a body of 50 MB. */
function percentDecode(bytes: Buffer): Buffer {
  const hex = (c: number) => (c >= 48 && c <= 57 ? c - 48 : (c | 32) >= 97 && (c | 32) <= 102 ? (c | 32) - 87 : -1);
  let end = 0;
  for (let i = 0; i < bytes.length; i++) {
    const high = bytes[i] === 37 && i + 2 < bytes.length ? hex(bytes[i + 1]) : -1;
    const low = high >= 0 ? hex(bytes[i + 2]) : -1;
    if (low >= 0) i += 2;
    bytes[end++] = low >= 0 ? high * 16 + low : bytes[i];
  }
  return bytes.subarray(0, end);
}

/**
 * A picture an image tool was given. Some hosts (Wikimedia) refuse the HTTP client's own user agent, so this sends the one the image
 * tools have always sent. An inline picture (data:) holds its bytes itself, so it is decoded and nothing is requested.
 */
export async function fetchCallerImage(
  rawUrl: string,
  opts: Pick<CallerUrlFetchOptions, 'tool' | 'userId' | 'timeoutMs' | 'deps'>,
): Promise<{ buffer: Buffer; contentType: string; finalUrl: string }> {
  const inline = /^data:([^;,]*)((?:;[^,]*)?),/i.exec(rawUrl);
  if (inline) {
    const body = rawUrl.slice(inline[0].length);
    // Percent escapes stand for bytes, not for characters: a picture written that way isn't valid UTF-8.
    const bytes = percentDecode(Buffer.from(body, 'utf8'));
    const buffer = /; *base64 *$/i.test(inline[2]) ? Buffer.from(bytes.toString('latin1'), 'base64') : bytes;
    if (buffer.length > DEFAULT_MAX_IMAGE_BYTES) throw new CallerUrlTooLargeError(DEFAULT_MAX_IMAGE_BYTES);
    return { buffer, contentType: inline[1].toLowerCase(), finalUrl: rawUrl };
  }
  return fetchCallerUrlBuffer(rawUrl, {
    ...opts,
    maxBytes: DEFAULT_MAX_IMAGE_BYTES,
    deps: { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AgentWeb/1.0)' }, ...opts.deps },
  });
}

/** Same as `fetchCallerUrlBuffer`, decoded as UTF-8 text. */
export async function fetchCallerUrlText(rawUrl: string, opts: CallerUrlFetchOptions): Promise<string> {
  const { buffer } = await fetchCallerUrlBuffer(rawUrl, opts);
  return buffer.toString('utf8');
}
