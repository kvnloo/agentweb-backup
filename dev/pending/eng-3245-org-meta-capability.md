## ENG-3245: Org connected-accounts list reports Meta ads capability status (2026-12-09)

`GET /api/org/:orgId/connected-accounts` now returns the same `ads_capable`, `capability_warning`, `status`, `expiry_message` and `ad_account_access_needed` as the personal list for Meta ad accounts, via the shared `utils/metaAdsConnectionStatus.ts`. Portal follow-up (use these on org-only rows) is separate.
