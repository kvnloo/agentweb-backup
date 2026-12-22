import { emmaToolRegistry } from '../emma/registry';
import {
  createScanWebsiteLinksTool, explainScanOutcome, SCAN_WEBSITE_LINKS_TOOL_NAME,
  SCAN_DEFAULT_MAX_PAGES, SCAN_MAX_DEADLINE_SECONDS, SCAN_PAGE_CONCURRENCY,
} from '../emma/siteLinkScanTool';
import { toolResultError } from '../utils/toolResultError';
import { shouldSuppressScheduledNotification } from '../services/linkScanNotificationPolicy';
import { isReadOnlyToolName } from '../utils/toolWriteClassification';
import type { SiteLinkCrawlerDeps } from '../services/siteLinkCrawlerService';

const ctx = { userId: 'user-1' };

describe('scan_website_links tool (ENG-1098)', () => {
  it('is registered on the Emma registry and classified read-only', () => {
    const tool = emmaToolRegistry.getTool(SCAN_WEBSITE_LINKS_TOOL_NAME);
    expect(tool?.readOnly).toBe(true);
    expect(tool?.definition.inputSchema.required).toEqual(['url']);
    expect(isReadOnlyToolName(SCAN_WEBSITE_LINKS_TOOL_NAME)).toBe(true);
  });

  it('runs the real crawler through injected transport and returns the scan result', async () => {
    const pages: Record<string, { status: number; data?: string }> = {
      'GET https://site.test/robots.txt': { status: 404 },
      'GET https://site.test/': { status: 200, data: '<a href="/gone">Gone</a><a href="/ok">Ok</a>' },
      'GET https://site.test/ok': { status: 200, data: '<p>ok</p>' },
      'GET https://site.test/gone': { status: 404 },
    };
    const deps: SiteLinkCrawlerDeps = {
      resolvePinned: async (url) => ({ hostname: new URL(url).hostname, address: '93.184.216.34', family: 4 }),
      request: async (url, _pinned, method) => {
        const reply = pages[`${method} ${url}`];
        if (!reply) throw new Error(`No fixture for ${method} ${url}`);
        return { status: reply.status, headers: { 'content-type': 'text/html' }, data: reply.data ?? '' };
      },
      sleep: async () => undefined,
    };
    const result = await createScanWebsiteLinksTool(undefined, deps).execute({ url: ' https://site.test/ ' }, ctx);
    expect(result).toMatchObject({ success: true, brokenLinkCount: 1, truncated: false, deadlineExceeded: false });
    expect(result.brokenLinks[0]).toMatchObject({ url: 'https://site.test/gone', status: 404 });
  });

  it('forwards the caller caps and deadline to the crawler, with a few pages at a time', async () => {
    const crawl = jest.fn().mockResolvedValue({ success: true });
    await createScanWebsiteLinksTool(crawl).execute({ url: 'https://site.test/', max_pages: 5, max_links: 50, deadline_seconds: 20 }, ctx);
    expect(crawl).toHaveBeenCalledWith('https://site.test/', { maxPages: 5, maxLinks: 50, deadlineMs: 20_000, concurrency: SCAN_PAGE_CONCURRENCY }, {});
  });

  // ENG-139: a real customer site of about 240 pages never fit the old 100 pages / 60 s sequential scan, so every scheduled scan
  // came back incomplete and was emailed even with nothing broken. The defaults must cover such a site in one call.
  it('defaults to limits that fit a site of a few hundred pages, and clamps the deadline', async () => {
    const crawl = jest.fn().mockResolvedValue({ success: true });
    const tool = createScanWebsiteLinksTool(crawl);
    await tool.execute({ url: 'https://site.test/' }, ctx);
    expect(crawl).toHaveBeenLastCalledWith('https://site.test/', { maxPages: 300, maxLinks: 1_500, deadlineMs: 240_000, concurrency: 3 }, {});
    expect(SCAN_DEFAULT_MAX_PAGES).toBeGreaterThanOrEqual(240);
    await tool.execute({ url: 'https://site.test/', deadline_seconds: 9_999 }, ctx);
    expect(crawl).toHaveBeenLastCalledWith('https://site.test/', expect.objectContaining({ deadlineMs: SCAN_MAX_DEADLINE_SECONDS * 1000 }), {});
    await tool.execute({ url: 'https://site.test/', deadline_seconds: -5 }, ctx);
    expect(crawl).toHaveBeenLastCalledWith('https://site.test/', expect.objectContaining({ deadlineMs: 1_000 }), {});
  });

  it('ignores non-numeric caps instead of silently shrinking the scan', async () => {
    const crawl = jest.fn().mockResolvedValue({ success: true });
    await createScanWebsiteLinksTool(crawl).execute({ url: 'https://site.test/', max_pages: 'many' as any, max_links: NaN, deadline_seconds: 'soon' as any }, ctx);
    expect(crawl).toHaveBeenCalledWith('https://site.test/', { maxPages: 300, maxLinks: 1_500, deadlineMs: 240_000, concurrency: 3 }, {});
  });

  // What the model is offered is what makes the new limits usable at all, so pin the declaration itself (an automated check could
  // not read it, so this states it in a test).
  it('offers the model the deadline argument and the new page and link limits', () => {
    const props = createScanWebsiteLinksTool().definition.inputSchema.properties as Record<string, { type: string; description: string }>;
    expect(Object.keys(props).sort()).toEqual(['deadline_seconds', 'max_links', 'max_pages', 'url']);
    expect(props.deadline_seconds.type).toBe('number');
    expect(props.deadline_seconds.description).toMatch(/default 240/);
    expect(props.deadline_seconds.description).toMatch(/max 300/);
    expect(props.max_pages.description).toMatch(/default 300, max 1000/);
    expect(props.max_links.description).toMatch(/default 1500, max 3000/);
    expect(createScanWebsiteLinksTool().definition.inputSchema.required).toEqual(['url']);
  });

  it('rejects unauthenticated calls and missing url without crawling', async () => {
    const crawl = jest.fn();
    const tool = createScanWebsiteLinksTool(crawl);
    await expect(tool.execute({ url: 'https://site.test/' }, {})).rejects.toThrow(/Authentication/);
    await expect(tool.execute({ url: '  ' }, ctx)).rejects.toThrow(/url is required/);
    expect(crawl).not.toHaveBeenCalled();
  });

  it('surfaces crawler refusals (e.g. SSRF/private targets) as errors', async () => {
    const crawl = jest.fn().mockRejectedValue(new Error('Blocked: private or internal address'));
    await expect(createScanWebsiteLinksTool(crawl).execute({ url: 'http://127.0.0.1/' }, ctx)).rejects.toThrow(/private/);
  });
});

describe('scan_website_links partial / failed outcomes (ENG-3197)', () => {
  const partial = {
    success: false, startUrl: 'https://site.test/', crawlOrigin: 'https://site.test', pagesScanned: 12, linksChecked: 40,
    brokenLinkCount: 1, brokenLinks: [{ url: 'https://site.test/gone', kind: 'internal', status: 404, foundOn: [] }],
    unverifiableLinkCount: 0, unverifiableLinks: [], robotsSkipped: [], truncated: true, deadlineExceeded: true,
  };

  it('returns a deadline-bounded scan that crawled pages as a successful partial result, not success=false', async () => {
    const result = await createScanWebsiteLinksTool(jest.fn().mockResolvedValue(partial)).execute({ url: 'https://site.test/' }, ctx);
    expect(result).toMatchObject({ success: true, partial: true, deadlineExceeded: true, truncated: true, brokenLinkCount: 1 });
    expect(result.note).toMatch(/incomplete/);
    expect(toolResultError(result)).toBeNull();
  });

  it('never lets a partial scan be suppressed as a clean scheduled scan', async () => {
    const clean = { ...partial, brokenLinkCount: 0, brokenLinks: [] };
    const result = await createScanWebsiteLinksTool(jest.fn().mockResolvedValue(clean)).execute({ url: 'https://site.test/' }, ctx);
    expect(result.success).toBe(true);
    const messages = [{ role: 'tool', name: SCAN_WEBSITE_LINKS_TOOL_NAME, content: JSON.stringify(result) }];
    expect(shouldSuppressScheduledNotification(messages)).toBe(false);
  });

  it('keeps success=false with a concrete error when nothing was crawled', async () => {
    const empty = { ...partial, pagesScanned: 0, linksChecked: 0, brokenLinkCount: 0, brokenLinks: [] };
    const result = await createScanWebsiteLinksTool(jest.fn().mockResolvedValue(empty)).execute({ url: 'https://site.test/' }, ctx);
    expect(result.success).toBe(false);
    expect(toolResultError(result)?.message).toMatch(/time limit/);
  });

  it('explains a robots-unavailable failure instead of an opaque success=false', async () => {
    const robots = { ...partial, deadlineExceeded: false, truncated: false };
    const result = await createScanWebsiteLinksTool(jest.fn().mockResolvedValue(robots)).execute({ url: 'https://site.test/' }, ctx);
    expect(result.success).toBe(false);
    expect(toolResultError(result)?.message).toMatch(/robots\.txt/);
  });

  it('passes the crawler\'s concrete reason (e.g. unresolvable host) through to the model', async () => {
    const dead = { ...partial, pagesScanned: 0, deadlineExceeded: false, truncated: false, robotsError: 'robots.txt for https://nope.invalid was unavailable because the host nope.invalid could not be resolved (DNS lookup failed)' };
    const result = await createScanWebsiteLinksTool(jest.fn().mockResolvedValue(dead)).execute({ url: 'https://nope.invalid/' }, ctx);
    expect(result.success).toBe(false);
    expect(toolResultError(result)?.message).toMatch(/nope\.invalid could not be resolved/);
  });

  it('keeps a robots failure as success:false even when the deadline also hit, and says only some pages were skipped', async () => {
    const mixed = { ...partial, pagesScanned: 3, deadlineExceeded: true, robotsError: 'robots.txt for https://www.site.test returned HTTP 429' };
    const result = await createScanWebsiteLinksTool(jest.fn().mockResolvedValue(mixed)).execute({ url: 'https://site.test/' }, ctx);
    expect(result.success).toBe(false);
    expect(result.partial).toBeUndefined();
    const msg = toolResultError(result)?.message ?? '';
    expect(msg).toMatch(/HTTP 429/);
    expect(msg).toMatch(/some pages could not be crawled/);
  });

  it('surfaces the DNS/robots reason to the model for an unresolvable (.invalid) host', async () => {
    const dns = {
      success: false, pagesScanned: 0, linksChecked: 0, deadlineExceeded: false, brokenLinks: [], unverifiableLinks: [],
      robotsError: 'robots.txt for https://robots-x.invalid was unavailable because the host robots-x.invalid could not be resolved (DNS lookup failed)',
    };
    const result = await createScanWebsiteLinksTool(jest.fn().mockResolvedValue(dns)).execute({ url: 'https://robots-x.invalid/' }, ctx);
    expect(result.success).toBe(false);
    const msg = toolResultError(result)?.message ?? '';
    expect(msg).toMatch(/^Site scan could not complete: robots\.txt .* could not be resolved \(DNS lookup failed\), so pages were not crawled/);
    expect(msg).not.toMatch(/success=false/);
  });

  it('leaves successful scans untouched', () => {
    const ok = { success: true, deadlineExceeded: false };
    expect(explainScanOutcome(ok)).toBe(ok);
  });
});
