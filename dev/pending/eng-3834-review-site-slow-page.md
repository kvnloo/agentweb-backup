## ENG-3834: a stranger's HTML needs linear-time reading (2026-12-26)

`emma_review_site` runs without an account and read up to 2 MB of any page with patterns such as `<[^>]+>` and `<h1[^>]*>([\s\S]*?)<\/h1>`.
When the closing part is missing, each "<" scans to the end of the page: 2.4 s for 80,000 characters, and about 26 squared times that at 2 MB,
with the event loop blocked. `backend/src/utils/linearHtml.ts` has forward scans that find the same matches. Use it for any HTML we didn't write.
