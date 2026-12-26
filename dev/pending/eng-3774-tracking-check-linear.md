## ENG-3774: checking a landing page for its tracking tag can't hold up the server (2026-12-26)

- `detectMetaPixels`, `stripInertJavaScript` (`metaTrackingPreflight.ts`) and `detectTrackingSnippets`
  (`googleAdsTrackingPreflight.ts`) took time that grew with the square of the page's length on unclosed tags,
  comments and brackets, and on a long line of code. They now grow with the length only.
- `backend/src/utils/htmlScan.ts` has the shared search functions. Use them instead of `/<tag[\s\S]*?<\/tag>/g`
  on a page someone else wrote.
- Similar patterns are still in the CRM, sequences and admin routes that read a customer's page.
