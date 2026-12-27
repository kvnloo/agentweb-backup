/**
 * SSRF guard: rejects URLs whose hostnames resolve to private/internal IPs.
 *
 * Used by routes that fetch a user-supplied URL server-side (e.g. /api/crm/.../
 * group-email/load-from-url). Without this guard, an authenticated user can
 * point us at internal services (cloud metadata, RFC1918 hosts, loopback) and
 * exfiltrate internal data through the response body.
 *
 * Strategy:
 *   1. Reject obvious internal hostname literals (`localhost`,
 *      metadata.{google,aws}.internal).
 *   2. Resolve the hostname (or accept the literal IP if the host *is* an IP).
 *   3. Reject if any resolved address falls into a private/internal range
 *      (RFC1918, loopback, link-local, CGNAT, ULA, IPv4-mapped private).
 *
 * Pure Node stdlib — no new npm deps.
 */

import { lookup as dnsLookup } from 'dns/promises';
import { isIP, isIPv4, isIPv6 } from 'net';

// Hostnames that should never be accepted, even if DNS would resolve them
// to a public IP (defence in depth — these are "we don't ever want to fetch
// this" labels).
const FORBIDDEN_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.aws.internal',
  'metadata',
]);

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  /* istanbul ignore next — callers gate on isIPv4(ip), so malformed inputs never reach here */
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    const octet = Number(p);
    /* istanbul ignore next — callers gate on isIPv4(ip) */
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    n = (n << 8) + octet;
  }
  // Force unsigned 32-bit
  return n >>> 0;
}

function isPrivateIPv4(ip: string): boolean {
  const raw = ipv4ToInt(ip);
  /* istanbul ignore next — ipv4ToInt only returns null on malformed IPs, which the callers' isIPv4 guard rejects upstream */
  if (raw === null) return false;
  // JS bitwise ops produce 32-bit signed values; force unsigned with `>>> 0`
  // before comparing against unsigned literal network addresses.
  // 10.0.0.0/8
  if (((raw & 0xff000000) >>> 0) === 0x0a000000) return true;
  // 172.16.0.0/12
  if (((raw & 0xfff00000) >>> 0) === 0xac100000) return true;
  // 192.168.0.0/16
  if (((raw & 0xffff0000) >>> 0) === 0xc0a80000) return true;
  // 127.0.0.0/8 (loopback)
  if (((raw & 0xff000000) >>> 0) === 0x7f000000) return true;
  // 169.254.0.0/16 (link-local / cloud metadata)
  if (((raw & 0xffff0000) >>> 0) === 0xa9fe0000) return true;
  // 100.64.0.0/10 (CGNAT)
  if (((raw & 0xffc00000) >>> 0) === 0x64400000) return true;
  // 0.0.0.0/8 (this-network — including 0.0.0.0)
  if (((raw & 0xff000000) >>> 0) === 0x00000000) return true;
  // 224.0.0.0/4 (multicast)
  if (((raw & 0xf0000000) >>> 0) === 0xe0000000) return true;
  // 192.0.0.0/24 (IETF protocol assignments)
  if (((raw & 0xffffff00) >>> 0) === 0xc0000000) return true;
  // 198.18.0.0/15 (benchmarking; reachable inside some networks)
  if (((raw & 0xfffe0000) >>> 0) === 0xc6120000) return true;
  // 240.0.0.0/4 (class E reserved — includes 255.255.255.255 broadcast)
  if (((raw & 0xf0000000) >>> 0) === 0xf0000000) return true;
  return false;
}

function isPrivateIPv6(ip: string): boolean {
  const lower = ip.toLowerCase();

  // ::1 (loopback)
  if (lower === '::1') return true;

  // ::  (unspecified — never legitimate as a destination)
  if (lower === '::') return true;

  // Expand ::ffff:a.b.c.d (IPv4-mapped) — Node accepts both ::ffff:1.2.3.4 and
  // ::ffff:0102:0304 forms; the first is most common and easy to detect.
  const v4mapped = lower.match(/^::ffff:([0-9.]+)$/);
  if (v4mapped) {
    return isPrivateIPv4(v4mapped[1]);
  }
  // Hex form ::ffff:hhhh:hhhh — convert to IPv4 dotted and re-check
  const v4mappedHex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (v4mappedHex) {
    const hi = parseInt(v4mappedHex[1], 16);
    const lo = parseInt(v4mappedHex[2], 16);
    const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isPrivateIPv4(dotted);
  }

  // ENG-2915: addresses that embed an IPv4 address the network may translate and route to:
  // 64:ff9b::/96 (NAT64), 2002::/16 (6to4) and ::/96 (deprecated IPv4-compatible). Check the
  // embedded address; ::/96 itself is never a legitimate destination.
  const hextets = expandIPv6(lower);
  if (hextets) {
    const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
    if (hextets[0] === 0x64 && hextets[1] === 0xff9b && hextets.slice(2, 6).every((h) => h === 0)) {
      return isPrivateIPv4(v4(hextets[6], hextets[7]));
    }
    if (hextets[0] === 0x2002) return isPrivateIPv4(v4(hextets[1], hextets[2]));
    if (hextets.slice(0, 6).every((h) => h === 0)) return true;
  }

  // fc00::/7 (Unique Local Address): first byte 0xfc or 0xfd
  if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true;

  // fe80::/10 (link-local): first 10 bits = 1111111010xx
  // i.e. fe80::, fe90::, fea0::, feb0:: (any `feXx` where Xx in 80..bf)
  const llMatch = lower.match(/^fe([0-9a-f]{2}):/);
  if (llMatch) {
    const second = parseInt(llMatch[1], 16);
    if (second >= 0x80 && second <= 0xbf) return true;
  }

  // ff00::/8 (multicast)
  if (/^ff[0-9a-f]{2}:/.test(lower)) return true;

  return false;
}

/** Eight 16-bit groups of an IPv6 address (handles `::` and a trailing dotted IPv4), or null. */
function expandIPv6(ip: string): number[] | null {
  let text = ip.split('%')[0];
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const n = ipv4ToInt(dotted[2]);
    if (n === null) return null;
    text = `${dotted[1]}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return null;
  const parts = [...head, ...Array(fill).fill('0'), ...tail];
  if (parts.length !== 8 || parts.some((h) => !/^[0-9a-f]{1,4}$/.test(h))) return null;
  return parts.map((h) => parseInt(h, 16));
}

function isPrivateIP(ip: string): boolean {
  if (isIPv4(ip)) return isPrivateIPv4(ip);
  if (isIPv6(ip)) return isPrivateIPv6(ip);
  // Unknown family — be conservative and reject. Both call sites already
  // gate with isIP(), so this is unreachable through the public API.
  /* istanbul ignore next */
  return true;
}

export class SsrfBlockedError extends Error {
  constructor(message = 'URL resolves to a private/internal address') {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

/**
 * Validates a URL's hostname is not internal and resolves only to public
 * IPs, and returns the validated hostname plus ONE resolved address/family.
 *
 * Greptile finding: assertPublicHostname alone validates one DNS answer, but
 * a caller that does its own SEPARATE lookup afterward to actually connect
 * (e.g. axios.get without pinning) is vulnerable to DNS rebinding — an
 * attacker-controlled DNS server can return a public IP for the validation
 * lookup and a private IP for the connection lookup, since they're two
 * independent queries. Callers that need to be rebinding-safe should use
 * this function and pin their connection to the returned address (see
 * agentModeService.fetchAndParseCsvRows) instead of re-resolving the
 * hostname a second time.
 */
export async function resolvePinnedPublicAddress(rawUrl: string): Promise<{ hostname: string; address: string; family: number }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError('Invalid URL');
  }

  // NOTE: URL.hostname KEEPS the brackets of an IPv6 literal (`[::1]`) and net.isIP('[::1]') is 0, so an IPv6 literal does not reach the
  // range checks below: it falls through to a DNS lookup of the bracketed name, which fails, and is refused. That fails closed, which is why it
  // has gone unnoticed, but literals are not judged by range. Do NOT just strip the brackets: isPrivateIPv6 has gaps (site-local fec0::/10,
  // ::ffff:0:a.b.c.d, 64:ff9b:1::/48, Teredo, 2001:db8::/32, 100::/64) that would then become reachable by literal.
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    throw new SsrfBlockedError('Invalid URL');
  }

  // Block obvious labels regardless of DNS
  if (FORBIDDEN_HOSTNAMES.has(hostname)) {
    throw new SsrfBlockedError();
  }

  // If the hostname is itself a literal IP, check it directly — DNS never runs.
  if (isIP(hostname)) {
    if (isPrivateIP(hostname)) {
      throw new SsrfBlockedError();
    }
    return { hostname, address: hostname, family: isIPv4(hostname) ? 4 : 6 };
  }

  // Otherwise resolve via DNS (`all: true` returns every A/AAAA record).
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await dnsLookup(hostname, { all: true });
  } catch (err: any) {
    throw new SsrfBlockedError(`DNS lookup failed: ${err?.message || 'unknown'}`);
  }

  /* istanbul ignore next — dns.promises.lookup either resolves with an array or rejects; the !addresses branch is defensive */
  if (!addresses || addresses.length === 0) {
    throw new SsrfBlockedError('Hostname did not resolve');
  }

  for (const addr of addresses) {
    if (isPrivateIP(addr.address)) {
      throw new SsrfBlockedError();
    }
  }

  return { hostname, address: addresses[0].address, family: addresses[0].family };
}

/**
 * Throws SsrfBlockedError if the URL's hostname is internal or resolves to
 * a private/internal IP. Returns void on success. Callers that then connect
 * with a SEPARATE DNS lookup (rather than pinning to the address this
 * validated) remain exposed to DNS rebinding — see resolvePinnedPublicAddress.
 */
export async function assertPublicHostname(rawUrl: string): Promise<void> {
  await resolvePinnedPublicAddress(rawUrl);
}

/** The `lookup` of an axios request that connects to the address that was checked, instead of asking DNS again. */
export function pinnedLookup(pinned: { address: string; family: number }) {
  return (_hostname: string, options: any, callback: any) => {
    if (typeof options === 'function') callback = options;
    callback(null, pinned.address, pinned.family);
  };
}

/** Minimal response shape shared by the injected and real HTTP transports. */
export interface HttpResponseLike {
  status: number;
  headers: Record<string, any>;
  data: any;
}

export interface RedirectFetchDeps {
  resolvePinned?: (url: string) => Promise<{ hostname: string; address: string; family: number }>;
  request?: (
    url: string,
    pinned: { address: string; family: number },
    timeoutMs: number,
    maxBytes: number
  ) => Promise<HttpResponseLike>;
  /** Request headers for the real transport, sent on every hop. Never put a credential here: a redirect can lead to another host. */
  headers?: Record<string, string>;
}

export const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 30000;

/**
 * Hard ceiling on a fetched image. The caller feeds this agent-supplied URLs, so
 * a hostile (or merely careless) origin could otherwise stream an unbounded body
 * that we buffer whole and hand to sharp — memory/CPU exhaustion that can take
 * the backend down. 40MB leaves generous headroom over the largest images we
 * actually see (~17MB from gemini-3.1-flash-image at 4K) while keeping a single
 * describe_image call's footprint bounded.
 */
export const DEFAULT_MAX_IMAGE_BYTES = 40 * 1024 * 1024;

/**
 * Fetch a URL's bytes SSRF-safely, following redirects hop by hop.
 *
 * Pinning the connection to a pre-validated address (resolvePinnedPublicAddress)
 * is DNS-rebinding-safe but only for the hop it validated: a public URL that
 * 302s to 169.254.169.254 walks straight past it, which is why the naive guard
 * pairs pinning with `maxRedirects: 0`. Refusing all redirects closes that hole
 * and simultaneously false-blocks every legitimate one-hop URL — Google Drive
 * `uc?export=view` links 303 once to drive.usercontent.google.com, and
 * describe_image was failing on exactly those (ENG-834).
 *
 * Following hop-by-hop with a fresh resolvePinned on EVERY hop keeps both
 * properties: SSRF-safe across redirects, and correct for legitimately
 * redirecting media URLs. Same shape as
 * googleAdsTrackingPreflight.fetchHtmlFollowingRedirects, which learned this
 * lesson first — this is its byte-returning sibling.
 *
 * Deps are injectable so redirect/SSRF behaviour is unit-testable without real
 * network or DNS. Content-type is returned verbatim (params stripped) and is
 * NEVER defaulted — fabricating a media type would short-circuit sharp's format
 * detection downstream (ENG-370).
 */
export async function fetchBufferFollowingRedirects(
  startUrl: string,
  deps: RedirectFetchDeps = {},
  maxRedirects: number = DEFAULT_MAX_REDIRECTS,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  maxBytes: number = DEFAULT_MAX_IMAGE_BYTES
): Promise<{ buffer: Buffer; contentType: string; finalUrl: string }> {
  const resolvePinned = deps.resolvePinned ?? resolvePinnedPublicAddress;
  const request = deps.request ?? ((u, pinned, ms, max) => defaultPinnedRequest(u, pinned, ms, max, deps.headers));

  // timeoutMs bounds the WHOLE fetch, not each hop. Per-hop it would multiply by
  // the redirect limit (6 hops x 30s = 180s), and this download runs OUTSIDE
  // describe_image's 90s vision bound — so a slow chain could stall a tool call
  // for minutes and eat the run's generation budget (the unbounded-media-call
  // failure ENG-294 exists to prevent).
  const deadline = Date.now() + timeoutMs;

  let url = startUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`Timed out following redirects after ${timeoutMs}ms`);
    }
    // Re-validate the resolved host at EVERY hop, not just the first.
    const pinned = await resolvePinned(url);
    const res = await request(url, pinned, remainingMs, maxBytes);

    if (res.status >= 200 && res.status < 300) {
      // The transport already caps the response, but re-check here so an injected
      // or future transport that ignores the cap still cannot hand an unbounded
      // buffer to sharp. Declared Content-Length is checked first because it
      // rejects without inspecting the body at all.
      const declared = Number(res.headers?.['content-length'] ?? res.headers?.['Content-Length']);
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error(`Image too large: declared ${declared} bytes exceeds the ${maxBytes}-byte limit`);
      }
      const buffer = Buffer.isBuffer(res.data) ? res.data : Buffer.from(res.data ?? []);
      if (buffer.length > maxBytes) {
        throw new Error(`Image too large: ${buffer.length} bytes exceeds the ${maxBytes}-byte limit`);
      }
      const rawType = res.headers?.['content-type'] ?? res.headers?.['Content-Type'] ?? '';
      return {
        buffer,
        contentType: String(rawType).split(';')[0].trim(),
        finalUrl: url,
      };
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.location ?? res.headers?.Location;
      if (!location) throw new Error(`Redirect ${res.status} with no Location header`);
      const next = new URL(String(location), url); // resolve relative Location against current URL
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        throw new Error(`Refusing to follow non-http(s) redirect to ${next.protocol}`);
      }
      url = next.toString();
      continue;
    }

    throw new Error(`Request failed with status code ${res.status}`);
  }
  throw new Error(`Too many redirects (>${maxRedirects})`);
}

/* istanbul ignore next — network boundary; unit tests inject `request` instead. */
async function defaultPinnedRequest(
  url: string,
  pinned: { address: string; family: number },
  timeoutMs: number,
  maxBytes: number,
  headers?: Record<string, string>
): Promise<HttpResponseLike> {
  const axios = (await import('axios')).default;
  return axios.get(url, {
    responseType: 'arraybuffer',
    ...(headers ? { headers } : {}),
    timeout: timeoutMs,
    // axios `timeout` is a socket-idle timer on Node; the signal bounds total time, so a server
    // that trickles bytes cannot hold the call open.
    signal: AbortSignal.timeout(timeoutMs),
    // Abort mid-stream once the body exceeds the cap, so an unbounded response
    // is never fully buffered into memory (Greptile P1).
    maxContentLength: maxBytes,
    maxBodyLength: maxBytes,
    // This transport handles redirects itself (above) so it can re-validate each
    // hop; axios must therefore never follow one on its own.
    maxRedirects: 0,
    validateStatus: (s: number) => s >= 200 && s < 400,
    lookup: pinnedLookup(pinned),
  } as any);
}

export interface PublicStream {
  /** Declared Content-Length, when the server sent one. */
  contentLength?: number;
  contentType: string;
  body: AsyncIterable<Uint8Array>;
  /** Abort the transfer (refusals before the body is consumed). */
  close: () => void;
}

/**
 * ENG-3231: open a public URL as a byte STREAM (no buffering), with the same hop-by-hop pinned
 * redirect rule as fetchBufferFollowingRedirects. A declared Content-Length above `maxBytes` is
 * refused before the body is read; the body itself is cut off past `maxBytes`, so a server that
 * lies about (or omits) its length still cannot push more. `timeoutMs` bounds the whole transfer;
 * `deps.idleTimeoutMs`, when set, is how long a silent server is waited for.
 */
export async function openPublicStreamFollowingRedirects(
  startUrl: string,
  maxBytes: number,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  deps: { resolvePinned?: RedirectFetchDeps['resolvePinned']; idleTimeoutMs?: number } = {},
  maxRedirects: number = DEFAULT_MAX_REDIRECTS,
): Promise<PublicStream> {
  const resolvePinned = deps.resolvePinned ?? resolvePinnedPublicAddress;
  const signal = AbortSignal.timeout(timeoutMs);
  let url = startUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const pinned = await resolvePinned(url);
    const res = await defaultPinnedStreamRequest(url, pinned, deps.idleTimeoutMs ?? timeoutMs, signal);
    const stream: any = res.data;
    if (res.status >= 300 && res.status < 400) {
      stream?.destroy?.();
      const location = res.headers?.location ?? res.headers?.Location;
      if (!location) throw new Error(`Redirect ${res.status} with no Location header`);
      const next = new URL(String(location), url);
      if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new Error(`Refusing to follow non-http(s) redirect to ${next.protocol}`);
      url = next.toString();
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      stream?.destroy?.();
      throw new Error(`Request failed with status code ${res.status}`);
    }
    // We ask for identity, but a server may ignore Accept-Encoding. A compressed body would not
    // be the file, and its length would not match what the upload declares, so refuse it.
    const encodingHeader = res.headers?.['content-encoding'] ?? res.headers?.['Content-Encoding'];
    if (encodingHeader !== undefined && encodingHeader !== null) {
      const encoding = String(encodingHeader).trim().toLowerCase();
      // S3 keeps "aws-chunked" from the upload as a header, but serves the file itself.
      if (encoding !== 'identity' && encoding !== 'aws-chunked') {
        stream?.destroy?.();
        throw new Error(`Refusing response with Content-Encoding "${String(encodingHeader).trim()}": the file must be served uncompressed (identity)`);
      }
    }
    const declared = Number(res.headers?.['content-length'] ?? res.headers?.['Content-Length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      stream?.destroy?.();
      throw new Error(`file too large: declared ${declared} bytes exceeds the ${maxBytes}-byte limit`);
    }
    async function* capped(): AsyncGenerator<Uint8Array> {
      let seen = 0;
      for await (const chunk of stream as AsyncIterable<Uint8Array>) {
        seen += chunk.byteLength;
        if (seen > maxBytes) {
          stream.destroy?.();
          throw new Error(`file too large: more than ${maxBytes} bytes`);
        }
        yield chunk;
      }
    }
    return {
      ...(Number.isFinite(declared) && declared >= 0 ? { contentLength: declared } : {}),
      contentType: String(res.headers?.['content-type'] ?? res.headers?.['Content-Type'] ?? '').split(';')[0].trim().toLowerCase(),
      body: capped(),
      close: () => stream?.destroy?.(),
    };
  }
  throw new Error(`Too many redirects (>${maxRedirects})`);
}

/** Exported for tests (the request options); the network call itself is the boundary. */
export async function defaultPinnedStreamRequest(
  url: string,
  pinned: { address: string; family: number },
  timeoutMs: number,
  signal: AbortSignal,
): Promise<HttpResponseLike> {
  const axios = (await import('axios')).default;
  return axios.get(url, {
    responseType: 'stream',
    timeout: timeoutMs,
    signal,
    maxRedirects: 0,
    validateStatus: () => true,
    // The bytes on the wire must be the file itself: a compressed response would not match its
    // Content-Length once decoded, and the upload declares that length to X up front.
    headers: { 'Accept-Encoding': 'identity' },
    decompress: false,
    lookup: pinnedLookup(pinned),
  } as any);
}

/** Body cap for user-supplied HTML imports (load-from-url). Routes truncate the
 * extracted body to 200k chars anyway; 5MB bounds memory without false-blocking
 * real newsletter pages (ENG-2425). */
export const DEFAULT_MAX_HTML_BYTES = 5 * 1024 * 1024;

/**
 * SSRF-safe HTML fetch for endpoints that return a user-supplied URL's body to
 * the caller (ENG-2425). DNS-pinned, every redirect hop re-validated, size and
 * total-time bounded. Throws SsrfBlockedError for private/loopback/link-local/
 * metadata targets before any outbound request is made.
 */
export async function fetchPublicHtml(
  url: string,
  deps: RedirectFetchDeps = {},
  timeoutMs: number = 15000,
  maxBytes: number = DEFAULT_MAX_HTML_BYTES
): Promise<string> {
  const { buffer } = await fetchBufferFollowingRedirects(url, deps, DEFAULT_MAX_REDIRECTS, timeoutMs, maxBytes);
  return buffer.toString('utf8');
}

export interface MediaProbeDeps {
  resolvePinned?: (url: string) => Promise<{ hostname: string; address: string; family: number }>;
  /** Response status + headers only; the body must not be read. */
  requestHeaders?: (
    url: string,
    pinned: { address: string; family: number },
    timeoutMs: number,
  ) => Promise<{ status: number; headers: Record<string, any> }>;
}

/**
 * ENG-2915: SSRF-safe header probe of a remote media URL before it is handed to a fetcher we do
 * not control (Meta pulls video file_urls itself; the image upload re-fetches the URL). Same
 * hop-by-hop rule as fetchBufferFollowingRedirects: every redirect hop is re-resolved and
 * pinned, so a public URL that redirects to a private address is refused. Only https hops are
 * followed. Uses GET (not HEAD: presigned and many CDN URLs are signed for GET only) and never
 * reads the body. Returns the final URL so the fetcher starts at the validated hop.
 */
export async function probePublicMediaUrl(
  startUrl: string,
  deps: MediaProbeDeps = {},
  maxRedirects: number = DEFAULT_MAX_REDIRECTS,
  timeoutMs: number = 15000,
): Promise<{ finalUrl: string; status: number; contentType: string; contentLength?: number }> {
  const resolvePinned = deps.resolvePinned ?? resolvePinnedPublicAddress;
  const requestHeaders = deps.requestHeaders ?? defaultPinnedHeaderRequest;
  const deadline = Date.now() + timeoutMs;
  let url = startUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (new URL(url).protocol !== 'https:') throw new SsrfBlockedError('Only https URLs are followed');
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw new Error(`Timed out following redirects after ${timeoutMs}ms`);
    const pinned = await resolvePinned(url);
    const res = await requestHeaders(url, pinned, remainingMs);
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.location ?? res.headers?.Location;
      if (!location) throw new Error(`Redirect ${res.status} with no Location header`);
      url = new URL(String(location), url).toString();
      continue;
    }
    const rawType = res.headers?.['content-type'] ?? res.headers?.['Content-Type'] ?? '';
    const declared = Number(res.headers?.['content-length'] ?? res.headers?.['Content-Length']);
    return {
      finalUrl: url,
      status: res.status,
      contentType: String(rawType).split(';')[0].trim().toLowerCase(),
      ...(Number.isFinite(declared) && declared >= 0 ? { contentLength: declared } : {}),
    };
  }
  throw new Error(`Too many redirects (>${maxRedirects})`);
}

/* istanbul ignore next — network boundary; unit tests inject `requestHeaders` instead. */
async function defaultPinnedHeaderRequest(
  url: string,
  pinned: { address: string; family: number },
  timeoutMs: number,
): Promise<{ status: number; headers: Record<string, any> }> {
  const axios = (await import('axios')).default;
  const res = await axios.get(url, {
    responseType: 'stream',
    timeout: timeoutMs,
    signal: AbortSignal.timeout(timeoutMs),
    maxRedirects: 0,
    validateStatus: () => true,
    lookup: pinnedLookup(pinned),
  } as any);
  (res.data as any)?.destroy?.();
  return { status: res.status, headers: res.headers as any };
}
