## ENG-139: broken-link scan can finish a site of a few hundred pages (2026-12-17)

**Problem.** `scan_website_links` fetched one page at a time and had a 60 s deadline that the tool could not change. A site larger than about 100 pages (our own, and xCures at about 240 pages) came back incomplete every time. By design an incomplete scan is never "clean" (`linkScanNotificationPolicy.isCleanScan`), so a scheduled scan of such a site is emailed on every run even with nothing broken. That breaks the customer's criteria 1 (spider every page) and 5 (no alert when nothing is broken). Found 2026-12-14 while verifying ENG-139 on our own site.

**Change (Emma's tool only; the outside-agent MCP tool keeps its own limits).**
- Crawler (`siteLinkCrawlerService.ts`): new `concurrency` option, default 1, so every caller that does not ask for more behaves as before. With more than 1, same-site pages are fetched by up to that many workers; outbound links are checked by up to 8 workers and never more than 2 at once on one host. A 429 from the site drops the rest of the page crawl to one request at a time. `maxPages` counts requests in flight, so it is never exceeded. Hard maxima raised from 500 to 1000 pages and from 2000 to 3000 links. The report lists broken and unverifiable links, skipped robots paths and "found on" pages in sorted order, so the same site gives the same report every run.
- Tool (`emma/siteLinkScanTool.ts`): defaults of 300 pages, 1500 links, 150 s, 3 pages at a time; new `deadline_seconds` (max 300). Non-numeric caps fall back to the defaults instead of silently shrinking the scan. Partial-scan note now points at `deadline_seconds`.
- Unchanged: SSRF pinning, robots rules, the 10 s per-request limit, redirect rules, the clean-scan email policy (only a complete, clean scan is silent), the MCP tool for outside agents.

**Still true.** A site larger than the limits is reported as incomplete, never as "no broken links".

**Rollback.** Revert the PR. No stored data, flag, env var or schema.
