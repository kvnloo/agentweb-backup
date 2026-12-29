/**
 * Item #1 — Web page content fetcher.
 *
 * After a SERP search, the top 1–2 result snippets are 100–200 chars and frequently
 * miss the actual data we want (funding figures, employee counts, tech stack).
 * This service fetches the page and extracts main content, appending up to ~4KB
 * of clean text to the web context for the LLM.
 *
 * Bounds:
 *   - 5s timeout per fetch
 *   - only the first 1MB of a page is read for text; a page over 20MB is skipped
 *   - 4000 char output cap (per page)
 *   - Skips known low-value domains (login walls, paywalls)
 *   - Only public addresses, checked again on every redirect (utils/callerUrlFetch)
 */

import * as cheerio from 'cheerio';
import { CALLER_URL_MAX_TEXT_BYTES, fetchCallerUrlBuffer } from '../utils/callerUrlFetch';

const FETCH_TIMEOUT_MS = 5000;
const MAX_BODY_BYTES = 1_000_000;
const MAX_OUTPUT_CHARS = 4000;
const USER_AGENT = 'Mozilla/5.0 (compatible; AgentWebEnrichBot/1.0)';

const SKIP_DOMAINS = new Set([
  'linkedin.com',          // requires auth, snippets are often enough
  'login.microsoftonline.com',
  'accounts.google.com',
  'twitter.com',           // login walls
  'x.com',
  'facebook.com',
  'instagram.com',
  'tiktok.com',
]);

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

function shouldSkip(url: string): boolean {
  try {
    const u = new URL(url);
    if (!ALLOWED_PROTOCOLS.has(u.protocol)) return true;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (!host) return true;
    if (SKIP_DOMAINS.has(host)) return true;
    // Skip image / pdf / non-HTML
    if (/\.(pdf|jpg|jpeg|png|gif|mp4|zip|rar)$/i.test(u.pathname)) return true;
    return false;
  } catch {
    return true;
  }
}

/**
 * Strip HTML and return main-content text. Uses cheerio (fast, no DOM)
 * with a heuristic: prefer <main>, <article>, then <body>; remove <script>,
 * <style>, <nav>, <footer>, <header>, <aside>.
 */
function extractMainText(html: string): { title: string; text: string } {
  const $ = cheerio.load(html);
  const title = ($('title').first().text() || '').trim();

  // Strip noise elements
  ['script', 'style', 'nav', 'footer', 'header', 'aside', 'iframe', 'noscript'].forEach(sel => {
    $(sel).remove();
  });

  // Pick the main content root in priority order
  let root = $('main').first();
  if (root.length === 0) root = $('article').first();
  if (root.length === 0) root = $('body');

  const text = root.text()
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { title, text };
}

export async function fetchAndExtract(url: string): Promise<{ title: string; text: string; url: string } | null> {
  if (shouldSkip(url)) return null;
  try {
    const { buffer, contentType } = await fetchCallerUrlBuffer(url, {
      tool: 'lead_enrichment_page',
      maxBytes: CALLER_URL_MAX_TEXT_BYTES,
      timeoutMs: FETCH_TIMEOUT_MS,
      deps: { headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' } },
    });
    if (!/text\/html|application\/xhtml/i.test(contentType)) return null;
    const html = new TextDecoder('utf-8').decode(buffer.subarray(0, MAX_BODY_BYTES));

    const { title, text } = extractMainText(html);
    if (!text) return null;
    const capped = text.length > MAX_OUTPUT_CHARS ? text.slice(0, MAX_OUTPUT_CHARS) + '…' : text;
    return { title, text: capped, url };
  } catch {
    return null;
  }
}

/**
 * Fetch top N URLs in parallel with bounded concurrency. Returns successful pages only.
 */
export async function fetchTopPages(
  urls: string[],
  topN = 2
): Promise<Array<{ title: string; text: string; url: string }>> {
  const candidates = urls.slice(0, topN);
  const results = await Promise.all(candidates.map(u => fetchAndExtract(u)));
  return results.filter((r): r is { title: string; text: string; url: string } => r !== null);
}
