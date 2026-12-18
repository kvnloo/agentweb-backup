## ENG-3439: X Ads OAuth route contract tests (2026-12-18)

- New suite `backend/src/__tests__/eng3439.xAdsAuthRouteContract.test.ts` (25 tests) for `routes/xAdsAuth.ts`, which had no test: per-IP rate limit (429, `Retry-After` >= 1, JSON error), 302 on a redirect step, status + Zoma HTML page on a page step, and a 502 fallback page that does not carry the thrown error's text.
- Test-only. The connect logic and the limiter are mocked; no X call and no stored data.
