import axios from 'axios';
import * as cheerio from 'cheerio';
import robotsParser from 'robots-parser';
import { resolvePinnedPublicAddress, SsrfBlockedError } from '../utils/ssrfGuard';

type Pinned = { hostname: string; address: string; family: number };
type Method = 'GET' | 'HEAD';
type HttpReply = { status: number; headers: Record<string, unknown>; data?: unknown };

export interface SiteLinkCrawlerDeps {
  resolvePinned?: (url: string) => Promise<Pinned>;
  request?: (url: string, pinned: Pinned, method: Method, timeoutMs: number, maxBytes: number) => Promise<HttpReply>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface SiteLinkScanResult {
  success: boolean;
  startUrl: string;
  crawlOrigin: string;
  pagesScanned: number;
  linksChecked: number;
  brokenLinkCount: number;
  brokenLinks: Array<{ url: string; kind: 'internal' | 'outbound'; status?: number; error?: string; foundOn: string[] }>;
  unverifiableLinkCount: number;
  unverifiableLinks: Array<{ url: string; status?: number; error?: string }>;
  robotsSkipped: string[];
  truncated: boolean;
  deadlineExceeded: boolean;
  /** Concrete reason robots.txt could not be read (DNS failure, HTTP 429/5xx, fetch error). */
  robotsError?: string;
}

const UA = 'AgentWebLinkChecker';
const TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 1_000_000;
const MAX_REDIRECTS = 5;
const MAX_URL_LENGTH = 2_048;

class ScanDeadlineError extends Error {}
class RobotsDeniedError extends Error { constructor(readonly url: string) { super('Blocked by robots.txt'); } }

async function byDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  try { return await Promise.race([work, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new ScanDeadlineError('Site scan deadline exceeded')), ms); })]); }
  finally { clearTimeout(timer!); }
}

function bounded(value: number | undefined, fallback: number, max: number): number {
  return Number.isFinite(value) ? Math.min(Math.max(Math.floor(value!), 1), max) : fallback;
}

function normalizeUrl(raw: string, base?: string): URL {
  const url = new URL(raw, base);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Unsupported URL protocol: ${url.protocol}`);
  if (url.username || url.password) throw new Error('URL credentials are not allowed');
  if (url.port) throw new Error('Nonstandard URL ports are not allowed');
  url.hash = '';
  if (url.toString().length > MAX_URL_LENGTH) throw new Error('URL exceeds maximum length');
  return url;
}

/**
 * What a browser resolves the page's links against: its `<base href>` when that is a valid http(s) address, else the page itself (ENG-3849).
 * A base over the length limit is ignored: it is parsed again for every link, so a 500 KB one could block the server for 50 seconds.
 */
function linkBase(baseHref: string | undefined, pageUrl: string): string {
  try {
    const base = new URL(baseHref ?? '', pageUrl);
    return /^https?:$/.test(base.protocol) && base.href.length <= MAX_URL_LENGTH ? base.href : pageUrl;
  } catch {
    return pageUrl;
  }
}

/** A host in a message. DNS allows 253 characters; a longer one can never resolve and would push the reason out of a length-limited answer (ENG-3849). */
function brief(host: string): string { return host.length > 270 ? `${host.slice(0, 100)}...` : host; }

function siteHost(hostname: string): string { return hostname.startsWith('www.') ? hostname.slice(4) : hostname; }
function isSameSite(url: URL, host: string): boolean { return siteHost(url.hostname) === host; }

function header(headers: Record<string, unknown>, name: string): string {
  const entry = Object.entries(headers || {}).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry ? String(entry[1] ?? '') : '';
}

/* istanbul ignore next -- tests inject a transport; production pins DNS here. */
async function defaultRequest(url: string, pinned: Pinned, method: Method, timeoutMs: number, maxBytes: number): Promise<HttpReply> {
  try {
    return await sendRequest(url, pinned, method, timeoutMs, maxBytes);
  } catch (err: any) {
    // The abort signal below ends a request at its time limit; say so in the words of axios's own timeout, not "canceled".
    if (err?.code === 'ERR_CANCELED' || err?.name === 'CanceledError') throw new Error(`timeout of ${timeoutMs}ms exceeded`);
    throw err;
  }
}

/* istanbul ignore next -- tests inject a transport; production pins DNS here. */
async function sendRequest(url: string, pinned: Pinned, method: Method, timeoutMs: number, maxBytes: number): Promise<HttpReply> {
  return axios.request({
    url,
    method,
    responseType: method === 'GET' ? 'text' : undefined,
    timeout: timeoutMs,
    // axios's timeout only fires after that long with no data; the signal ends the whole request at timeoutMs, so a site that sends a
    // byte every few seconds cannot keep a socket (and up to maxBytes) open after the scan has given up on it (ENG-2840).
    signal: AbortSignal.timeout(timeoutMs),
    maxContentLength: maxBytes,
    maxBodyLength: maxBytes,
    maxRedirects: 0,
    validateStatus: (status: number) => status >= 200 && status < 600,
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*;q=0.2' },
    lookup: (_hostname: string, options: any, callback: any) => {
      if (typeof options === 'function') callback = options;
      callback(null, pinned.address, pinned.family);
    },
  } as any) as any;
}

async function requestFollowingRedirects(
  start: string,
  method: Method,
  deps: SiteLinkCrawlerDeps,
  deadlineAt: number,
  delayMs: number,
  beforeRequest?: (url: string) => Promise<void>
): Promise<HttpReply & { finalUrl: string }> {
  const resolvePinned = deps.resolvePinned ?? resolvePinnedPublicAddress;
  const request = deps.request ?? defaultRequest;
  const now = deps.now ?? Date.now;
  const seen = new Set<string>();
  let url = normalizeUrl(start).toString();
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (seen.has(url)) throw new Error('Redirect loop detected');
    seen.add(url);
    if (now() >= deadlineAt) throw new ScanDeadlineError('Site scan deadline exceeded');
    let remaining = deadlineAt - now();
    if (remaining <= 0) throw new ScanDeadlineError('Site scan deadline exceeded');
    const pinned = await byDeadline(resolvePinned(url), remaining);
    await beforeRequest?.(url);
    remaining = deadlineAt - now();
    if (remaining <= 0) throw new ScanDeadlineError('Site scan deadline exceeded');
    if (delayMs) await byDeadline((deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(delayMs), remaining);
    remaining = deadlineAt - now();
    if (remaining <= 0) throw new ScanDeadlineError('Site scan deadline exceeded');
    const reply = await byDeadline(request(url, pinned, method, Math.min(TIMEOUT_MS, remaining), MAX_BODY_BYTES), remaining);
    if (method === 'GET' && Buffer.byteLength(String(reply.data ?? '')) > MAX_BODY_BYTES) throw new Error('Response body exceeds maximum size');
    if (reply.status < 300 || reply.status >= 400) return { ...reply, finalUrl: url };
    const location = header(reply.headers, 'location');
    if (!location) throw new Error(`Redirect ${reply.status} with no Location header`);
    url = normalizeUrl(location, url).toString();
  }
  throw new Error(`Too many redirects (>${MAX_REDIRECTS})`);
}

function isBrokenStatus(status: number): boolean { return status === 404 || status === 410; }
function isUnverifiableStatus(status: number): boolean { return status < 200 || status >= 300; }
function isTerminalDns(error: unknown): boolean { return /(?:ENOTFOUND|ENODATA|NXDOMAIN|Hostname did not resolve)/i.test(error instanceof Error ? error.message : String(error)); }

/** Most outbound links checked at once, and the most at once on any one host (only when the caller asks for concurrency). */
const OUTBOUND_CONCURRENCY = 8;
const OUTBOUND_PER_HOST = 2;
/** Pages listed under each broken link as "found on". */
const MAX_SOURCES = 5;

export async function crawlWebsiteLinks(
  startUrl: string,
  options: { maxPages?: number; maxLinks?: number; requestDelayMs?: number; deadlineMs?: number; concurrency?: number } = {},
  deps: SiteLinkCrawlerDeps = {}
): Promise<SiteLinkScanResult> {
  const start = normalizeUrl(startUrl).toString();
  const canonicalHost = siteHost(new URL(start).hostname);
  const maxPages = bounded(options.maxPages, 100, 1_000);
  const maxLinks = bounded(options.maxLinks, 500, 3_000);
  // Same-site pages fetched at once. Default 1 keeps every caller that does not ask for more exactly as before.
  const concurrency = bounded(options.concurrency, 1, 6);
  const delayMs = options.requestDelayMs === 0 ? 0 : bounded(options.requestDelayMs, 100, 1_000);
  // One address lookup per host for the whole scan (a few minutes at most), shared by every request in flight. Each request still
  // connects to the address that lookup validated, so the SSRF pin is unchanged; a failed lookup is not remembered. This keeps the
  // threadpool that DNS shares with files and crypto from filling up when several requests run at once.
  const baseResolve = deps.resolvePinned ?? resolvePinnedPublicAddress;
  const resolvedHosts = new Map<string, Promise<Pinned>>();
  const scanDeps: SiteLinkCrawlerDeps = {
    ...deps,
    resolvePinned: (url) => {
      const host = new URL(url).hostname;
      let lookup = resolvedHosts.get(host);
      if (!lookup) {
        const fresh = baseResolve(url);
        lookup = fresh;
        resolvedHosts.set(host, fresh);
        fresh.catch(() => { if (resolvedHosts.get(host) === fresh) resolvedHosts.delete(host); });
      }
      return lookup;
    },
  };
  const now = deps.now ?? Date.now;
  const deadlineAt = now() + bounded(options.deadlineMs, 60_000, 300_000);
  const robotsByOrigin = new Map<string, ReturnType<typeof robotsParser> | null>();
  let robotsUnavailable = false;
  let robotsError: string | undefined;

  async function robotsAllows(url: URL): Promise<boolean> {
    if (robotsByOrigin.has(url.origin)) return robotsByOrigin.get(url.origin)?.isAllowed(url.toString(), UA) === true;
    try {
      const robotsUrl = `${url.origin}/robots.txt`;
      const reply = await requestFollowingRedirects(robotsUrl, 'GET', scanDeps, deadlineAt, delayMs, async (hop) => {
        if (!isSameSite(new URL(hop), canonicalHost)) throw new Error('Off-site robots redirect blocked');
      });
      if (reply.status === 429 || reply.status >= 500) {
        robotsUnavailable = true;
        robotsError ??= `robots.txt for ${brief(url.origin)} returned HTTP ${reply.status}`;
        robotsByOrigin.set(url.origin, null);
        return false;
      }
      const rules = robotsParser(robotsUrl, reply.status >= 200 && reply.status < 300 ? String(reply.data ?? '') : '');
      robotsByOrigin.set(url.origin, rules);
      return rules.isAllowed(url.toString(), UA) !== false;
    } catch (error) {
      // ENG-3197: any DNS failure (incl. transient EAI_AGAIN) must surface as the robots reason,
      // not escape as a bare SSRF error that hides why the scan could not run.
      const dnsFailure = isTerminalDns(error) || /^DNS lookup failed/i.test(error instanceof Error ? error.message : String(error));
      if (error instanceof SsrfBlockedError && !dnsFailure) throw error;
      if (error instanceof ScanDeadlineError) throw error;
      robotsUnavailable = true;
      robotsError ??= dnsFailure
        ? `robots.txt for ${brief(url.origin)} was unavailable because the host ${brief(url.hostname)} could not be resolved (DNS lookup failed)`
        : `robots.txt for ${brief(url.origin)} could not be fetched (${(error instanceof Error ? error.message : String(error)).slice(0, 160)})`;
      robotsByOrigin.set(url.origin, null);
      return false;
    }
  }

  let crawlOrigin = new URL(start).origin;
  const queue = [start];
  const queued = new Set(queue);
  const seenPages = new Set<string>();
  const sources = new Map<string, Set<string>>();
  const outbound = new Set<string>();
  const checked = new Set<string>();
  const brokenLinks: SiteLinkScanResult['brokenLinks'] = [];
  const unverifiableLinks: SiteLinkScanResult['unverifiableLinks'] = [];
  const robotsSkipped: string[] = [];
  const unsafeHrefs = new Set<string>();
  let pagesScanned = 0;
  let truncated = false;
  let deadlineExceeded = false;

  const rememberSource = (target: string, foundOn: string) => {
    const set = sources.get(target) ?? new Set<string>();
    if (!set.has(foundOn)) {
      if (set.size < MAX_SOURCES) set.add(foundOn);
      else {
        // Keep the 5 smallest, so which pages a broken link is listed on does not depend on which worker finished first.
        const largest = [...set].sort().pop()!;
        if (foundOn < largest) { set.delete(largest); set.add(foundOn); }
      }
    }
    sources.set(target, set);
  };
  const addBroken = (url: string, kind: 'internal' | 'outbound', status?: number, error?: string) => {
    brokenLinks.push({ url, kind, ...(status ? { status } : {}), ...(error ? { error: error.slice(0, 200) } : {}), foundOn: [...(sources.get(url) ?? [])] });
  };
  const addUnverifiable = (url: string, status?: number, error?: string) => {
    unverifiableLinks.push({ url, ...(status ? { status } : {}), ...(error ? { error: error.slice(0, 200) } : {}) });
  };

  // Same-site pages are fetched by up to `pageConcurrency` workers at once. Shared state is only changed between awaits, so two
  // workers never interleave inside one update. A 429 or 503 from the site drops the rest of the scan to one request at a time.
  let pageConcurrency = concurrency;
  let stopPages = false;
  let fatal: unknown;

  async function crawlPage(requestedUrl: string): Promise<void> {
    try {
      let reply: HttpReply & { finalUrl: string };
      try {
        reply = await requestFollowingRedirects(requestedUrl, 'GET', scanDeps, deadlineAt, delayMs, async (hop) => {
          const destination = new URL(hop);
          if (!isSameSite(destination, canonicalHost)) throw new Error('Off-site page redirect blocked');
          if (!(await robotsAllows(destination))) throw new RobotsDeniedError(hop);
        });
      } catch (error) {
        if (error instanceof ScanDeadlineError) { deadlineExceeded = truncated = true; stopPages = true; return; }
        if (error instanceof RobotsDeniedError) { robotsSkipped.push(error.url); return; }
        const seedDnsFailure = pagesScanned === 0 && requestedUrl === start
          && (isTerminalDns(error) || /^DNS lookup failed/i.test(error instanceof Error ? error.message : String(error)));
        if (pagesScanned === 0 && error instanceof SsrfBlockedError && !isTerminalDns(error) && !seedDnsFailure) throw error;
        if (seedDnsFailure) {
          // ENG-3197: the seed host never resolved, so robots.txt and every page were unreachable.
          // Report that as a failed scan with a concrete reason instead of a "successful" empty scan
          // (ENOTFOUND) or a bare SSRF throw (EAI_AGAIN) — either way the model never learned why.
          const seed = new URL(start);
          robotsUnavailable = true;
          robotsError ??= `robots.txt for ${brief(seed.origin)} was unavailable because the host ${brief(seed.hostname)} could not be resolved (DNS lookup failed)`;
        }
        if (requestedUrl !== start) checked.add(requestedUrl);
        const message = error instanceof Error ? error.message : 'Request failed';
        if (/maximum size/i.test(message)) truncated = true;
        if (isTerminalDns(error)) addBroken(requestedUrl, 'internal', undefined, message);
        else addUnverifiable(requestedUrl, undefined, message);
        return;
      }
      pagesScanned++;
      if (reply.status === 429 || reply.status === 503) pageConcurrency = 1;
      if (requestedUrl !== start) checked.add(requestedUrl);
      const finalUrl = normalizeUrl(reply.finalUrl).toString();
      const final = new URL(finalUrl);
      seenPages.add(finalUrl);
      if (pagesScanned === 1) crawlOrigin = final.origin;
      if (isBrokenStatus(reply.status)) addBroken(requestedUrl, 'internal', reply.status);
      else if (isUnverifiableStatus(reply.status)) addUnverifiable(requestedUrl, reply.status);
      if (reply.status < 200 || reply.status >= 300 || !isSameSite(final, canonicalHost)) return;
      const contentType = header(reply.headers, 'content-type');
      const body = String(reply.data ?? '');
      if (contentType ? !/text\/html|application\/xhtml/i.test(contentType) : !/<(?:html|a)\b/i.test(body)) return;
      const $ = cheerio.load(body);
      const base = linkBase($('base[href]').first().attr('href'), finalUrl);
      for (const element of $('a[href]').toArray()) {
        const href = $(element).attr('href');
        if (!href || href.startsWith('#')) continue;
        let target: URL;
        try { target = normalizeUrl(href, base); } catch (error) {
          if (/credentials|port|maximum length/i.test(error instanceof Error ? error.message : '')) {
            // Each distinct unsafe link is listed once and counts toward max_links, so a page full of them cannot grow the report without bound.
            const unsafe = String(href).slice(0, MAX_URL_LENGTH);
            if (unsafeHrefs.has(unsafe)) continue;
            if (sources.size + unsafeHrefs.size >= maxLinks) { truncated = true; break; }
            unsafeHrefs.add(unsafe);
            addUnverifiable(unsafe, undefined, error instanceof Error ? error.message : 'Unsafe URL');
          }
          continue;
        }
        const targetUrl = target.toString();
        if (targetUrl === finalUrl || targetUrl === requestedUrl) continue;
        if (!sources.has(targetUrl) && sources.size >= maxLinks) {
          truncated = true;
          break;
        }
        rememberSource(targetUrl, finalUrl);
        if (seenPages.has(targetUrl)) continue;
        if (isSameSite(target, canonicalHost)) {
          if (!queued.has(targetUrl)) {
            queue.push(targetUrl);
            queued.add(targetUrl);
          }
        } else {
          outbound.add(targetUrl);
        }
      }
    } catch (error) {
      fatal ??= error;
      stopPages = true;
    }
  }

  const pagesInFlight = new Set<Promise<void>>();
  for (;;) {
    while (!stopPages && queue.length && pagesInFlight.size < pageConcurrency && pagesScanned + pagesInFlight.size < maxPages) {
      const requestedUrl = queue.shift()!;
      if (seenPages.has(requestedUrl)) continue;
      seenPages.add(requestedUrl);
      const task: Promise<void> = crawlPage(requestedUrl).finally(() => { pagesInFlight.delete(task); });
      pagesInFlight.add(task);
    }
    if (pagesInFlight.size === 0) break;
    await Promise.race(pagesInFlight);
  }
  if (fatal) throw fatal;
  if (queue.length) truncated = true;

  async function checkOutbound(url: string): Promise<void> {
    let reply: (HttpReply & { finalUrl: string }) | undefined;
    let usedGet = false;
    try {
      try {
        reply = await requestFollowingRedirects(url, 'HEAD', scanDeps, deadlineAt, delayMs);
      } catch (error) {
        if (error instanceof SsrfBlockedError || error instanceof ScanDeadlineError || isTerminalDns(error)) throw error;
        usedGet = true;
        reply = await requestFollowingRedirects(url, 'GET', scanDeps, deadlineAt, delayMs);
      }
      if (!usedGet && (reply.status < 200 || reply.status >= 300)) {
        reply = await requestFollowingRedirects(url, 'GET', scanDeps, deadlineAt, delayMs);
      }
      checked.add(url);
      if (isBrokenStatus(reply.status)) addBroken(url, 'outbound', reply.status);
      else if (isUnverifiableStatus(reply.status)) addUnverifiable(url, reply.status);
    } catch (error) {
      if (error instanceof ScanDeadlineError) { deadlineExceeded = truncated = true; return; }
      checked.add(url);
      const message = error instanceof Error ? error.message : 'Request failed';
      if (isTerminalDns(error)) addBroken(url, 'outbound', undefined, message);
      else addUnverifiable(url, undefined, message);
    }
  }

  // Outbound links are checked by up to OUTBOUND_CONCURRENCY workers, never more than OUTBOUND_PER_HOST on one host, so a page that
  // links the same site many times is not hammered. With concurrency 1 this is the old one-at-a-time loop.
  const outboundQueue = [...outbound];
  const outboundWorkers = concurrency > 1 ? OUTBOUND_CONCURRENCY : 1;
  const perHostLimit = concurrency > 1 ? OUTBOUND_PER_HOST : 1;
  const hostBusy = new Map<string, number>();
  const outboundInFlight = new Set<Promise<void>>();
  for (;;) {
    while (!deadlineExceeded && outboundQueue.length && outboundInFlight.size < outboundWorkers) {
      const index = outboundQueue.findIndex((candidate) => (hostBusy.get(new URL(candidate).hostname) ?? 0) < perHostLimit);
      if (index === -1) break;
      const [url] = outboundQueue.splice(index, 1);
      const host = new URL(url).hostname;
      hostBusy.set(host, (hostBusy.get(host) ?? 0) + 1);
      const task: Promise<void> = checkOutbound(url).finally(() => {
        hostBusy.set(host, (hostBusy.get(host) ?? 1) - 1);
        outboundInFlight.delete(task);
      });
      outboundInFlight.add(task);
    }
    if (outboundInFlight.size === 0) break;
    await Promise.race(outboundInFlight);
  }
  // Workers finish in any order, so sort: the same site gives the same report every run.
  const byUrl = (x: { url: string }, y: { url: string }) => (x.url < y.url ? -1 : x.url > y.url ? 1 : 0);
  brokenLinks.sort(byUrl);
  unverifiableLinks.sort(byUrl);
  robotsSkipped.sort();
  for (const link of brokenLinks) link.foundOn = [...(sources.get(link.url) ?? [])].sort();

  return {
    success: !robotsUnavailable && !deadlineExceeded,
    startUrl: start,
    crawlOrigin,
    pagesScanned,
    linksChecked: checked.size,
    brokenLinkCount: brokenLinks.length,
    brokenLinks,
    unverifiableLinkCount: unverifiableLinks.length,
    unverifiableLinks,
    robotsSkipped,
    truncated,
    deadlineExceeded,
    ...(robotsError ? { robotsError } : {}),
  };
}
