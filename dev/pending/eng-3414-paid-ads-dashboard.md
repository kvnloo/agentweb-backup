## ENG-3414: Paid ads dashboard backend, dark (2026-12-17)

Adds authenticated portal GET `/api/ads/dashboard/access` and GET `/api/ads/dashboard?range=7|14|30&channel=google|meta|linkedin|stackadapt`. Dark unless the consistently read org field `paidAdsDashboardEnabled` is exactly true; production is additionally restricted to xCures (`3583d005-434b-449f-901d-1b250452d19d`). No flag is enabled and no setter, frontend or catalog work is included.

Owner/org-admin plus existing paid-social page access is required, without global-admin bypass. Exact own/org-shared connections and source membership/sharing are revalidated from consistent snapshots before cache/reporting and before delivery. Fixed read queries isolate accounts/currencies and failures, report explicit account-local dates/as-of and partial status, and cache only complete normalized results for up to 15 minutes in a bounded process-local map. Real Emma credential getters are reused; only their exact normal OAuth refresh-token saves may persist anything.

Contract, rollback, bounds and limitations: `docs/api/paid-ads-dashboard.md`. StackAdapt reuses #4428's org resolver/query-only reporting; its inherited live schema remains unverified, and absent currency/timezone fails closed. Local Jest mocks all external boundaries; no provider/secret/server/production access, commit, push or PR was performed.

Complexity: adds one router and three dashboard modules; extracts existing LinkedIn/Meta selected-account credential code into shared leaf helpers instead of duplicating refresh implementations. Adds one consistent connection+membership snapshot read. No new environment variables, tables, background jobs or distributed cache.

Validation: 212 passing focused/affected Jest tests; zero scoped TypeScript diagnostics; 21/21 targeted mutations caught and reverted. Existing AgentMode-related suites emit a worker-cleanup warning; the new dashboard suites exit cleanly.
