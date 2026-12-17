import { emmaToolRegistry } from './registry';
import type { McpToolHandler } from '../mcp/server/registry';
import { crawlWebsiteLinks, type SiteLinkCrawlerDeps } from '../services/siteLinkCrawlerService';

/**
 * ENG-1098 — scan_website_links: a read-only, site-wide broken-link scan.
 *
 * Thin adapter over crawlWebsiteLinks (SSRF-pinned, robots-aware, bounded by
 * page/link caps and a deadline, a few requests at a time). Usable from any agent-mode run, including
 * scheduled chats, so a recurring "check my site for broken links" schedule is
 * just a scheduled chat that calls this tool. Whether the scheduled report is
 * emailed is decided from this tool's executed result
 * (services/linkScanNotificationPolicy.ts), so the result shape is load-bearing.
 */
export const SCAN_WEBSITE_LINKS_TOOL_NAME = 'scan_website_links';

/**
 * Emma's scan limits. A real customer site (xCures, about 240 pages) did not fit the old 100 pages / 60 s one-request-at-a-time
 * scan, so it always came back incomplete, which by design is never "clean" and so was emailed on every scheduled run. These limits
 * let a site of a few hundred pages finish inside one call. Larger sites are still reported as incomplete, never as clean.
 */
export const SCAN_DEFAULT_MAX_PAGES = 300;
export const SCAN_DEFAULT_MAX_LINKS = 1_500;
export const SCAN_DEFAULT_DEADLINE_SECONDS = 240;
export const SCAN_MAX_DEADLINE_SECONDS = 300;
/** Same-site pages fetched at once (the crawler checks outbound links more widely, at most 2 per host). */
export const SCAN_PAGE_CONCURRENCY = 3;

const finiteOr = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);

export function createScanWebsiteLinksTool(
  crawl: typeof crawlWebsiteLinks = crawlWebsiteLinks,
  deps: SiteLinkCrawlerDeps = {}
): McpToolHandler {
  return {
    name: SCAN_WEBSITE_LINKS_TOOL_NAME,
    readOnly: true,
    definition: {
      name: SCAN_WEBSITE_LINKS_TOOL_NAME,
      description:
        'Crawl a website (same-site pages only, respecting robots.txt) and check every internal and outbound link for broken targets (404/410 or unresolvable host). ' +
        'Read-only: makes HTTP requests only, changes nothing. Use for one-off or scheduled broken-link checks. ' +
        'Returns pagesScanned, linksChecked, brokenLinkCount + brokenLinks (url, status/error, pages it was found on), unverifiableLinkCount + unverifiableLinks (could not be confirmed either way), robotsSkipped, truncated and deadlineExceeded. ' +
        'If truncated or deadlineExceeded is true the scan was incomplete — say so; never report an incomplete scan as "no broken links".',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Start URL of the site to scan, e.g. "https://example.com/". http(s) only, standard ports.' },
          max_pages: { type: 'number', description: `Maximum same-site pages to crawl (default ${SCAN_DEFAULT_MAX_PAGES}, max 1000).` },
          max_links: { type: 'number', description: `Maximum distinct links to check (default ${SCAN_DEFAULT_MAX_LINKS}, max 3000).` },
          deadline_seconds: { type: 'number', description: `Time limit for the whole scan in seconds (default ${SCAN_DEFAULT_DEADLINE_SECONDS}, max ${SCAN_MAX_DEADLINE_SECONDS}). Raise it only for a very large site.` },
        },
        required: ['url'],
      },
    },
    execute: async (args: { url?: string; max_pages?: number; max_links?: number; deadline_seconds?: number }, context?: any) => {
      const userId = context?.userId || context?.agentUserId;
      if (!userId) throw new Error('Authentication required');
      const url = typeof args?.url === 'string' ? args.url.trim() : '';
      if (!url) throw new Error('url is required');
      const result = await crawl(
        url,
        {
          maxPages: finiteOr(args.max_pages, SCAN_DEFAULT_MAX_PAGES),
          maxLinks: finiteOr(args.max_links, SCAN_DEFAULT_MAX_LINKS),
          deadlineMs: Math.round(Math.min(Math.max(finiteOr(args.deadline_seconds, SCAN_DEFAULT_DEADLINE_SECONDS), 1), SCAN_MAX_DEADLINE_SECONDS) * 1000),
          concurrency: SCAN_PAGE_CONCURRENCY,
        },
        deps
      );
      return explainScanOutcome(result);
    },
  };
}

/**
 * ENG-3197: the crawler reports success:false for any scan that hit its deadline, with
 * no message. toolResultError then turned real partial findings into the opaque
 * "Tool returned success=false" and the failure-cluster loop filed them as a tool bug
 * (every production failure was a ~60s deadline hit on a real site).
 *
 * A deadline-bounded scan that crawled at least one page is a usable partial answer: return it as success with
 * partial:true and say so. truncated/deadlineExceeded stay true, so the scheduled
 * notification policy (linkScanNotificationPolicy.isCleanScan) still never treats it
 * as clean. Anything else that failed keeps success:false but carries a concrete error.
 */
export function explainScanOutcome<T>(result: T): T {
  const r = result as any;
  if (!r || typeof r !== 'object' || r.success !== false) return result;
  const robotsError = typeof r.robotsError === 'string' && r.robotsError.trim() ? r.robotsError.trim() : '';
  if (!robotsError && r.deadlineExceeded === true && Number(r.pagesScanned) > 0) {
    return {
      ...r,
      success: true,
      partial: true,
      note:
        `Partial scan: the time limit was reached after ${r.pagesScanned} page(s) and ${r.linksChecked ?? 0} link(s). ` +
        'The broken links listed are real, but the rest of the site was not checked — say the scan was incomplete; never report it as "no broken links". ' +
        'For full coverage, rerun with a larger deadline_seconds (up to 300), or scan one section of the site at a time.',
    };
  }
  if (typeof r.error === 'string' && r.error.trim()) return result;
 const crawled = Number(r.pagesScanned) > 0;
  const error = robotsError
    ? crawled
      ? `Site scan could not complete: ${robotsError}, so some pages could not be crawled. The broken links listed are real, but the scan was incomplete; try again later.`
      : `Site scan could not complete: ${robotsError}, so pages were not crawled. Check the address, or try again later.`
    : r.deadlineExceeded === true
      ? 'Site scan hit its time limit before any page could be crawled (the site responded too slowly). Nothing was checked; try again later.'
      : 'Site scan could not complete: robots.txt for the site was unavailable (rate-limited or server error), so pages were not crawled. Try again later.';
  return { ...r, error };
}

emmaToolRegistry.register(createScanWebsiteLinksTool());
