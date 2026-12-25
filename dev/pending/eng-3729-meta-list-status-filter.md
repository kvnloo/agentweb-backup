## ENG-3729: a Meta list refuses a filter it doesn't apply (2026-12-25)

`meta_ads_read` ignored `status`, `effective_status`, `configured_status` and `filtering` on a list and called the answer a "complete list". `withMetaReadIds` in `zomaSplitAdsTools.ts` now refuses such a call before Meta is asked. `fields` and `limit` work as before. Zoma only; Emma and the write tools are unchanged.
