## ENG-3197: scan_website_links returns deadline-bounded scans as partial results (2026-11-28)

- Every production `scan_website_links` "bug" failure was the crawler's 60s deadline on a real site; the crawler returned `success:false` with no message, so real partial findings became an opaque "Tool returned success=false".
- `backend/src/emma/siteLinkScanTool.ts` `explainScanOutcome`: a deadline hit after >=1 crawled page returns `success:true, partial:true` plus a note telling the model the scan is incomplete; `truncated`/`deadlineExceeded` stay true so scheduled-notification suppression never treats it as clean. Zero-page and robots-unavailable failures keep `success:false` with a concrete error.
- MCP `scan_website_links` (siteScanAndLookupTools.ts) unchanged.
