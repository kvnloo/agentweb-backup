## ENG-3534: the Google Ads report works for the last 90 days and for this year (2026-12-22)

`call_google_ads_reporting_api` in dashboard mode offers `LAST_90_DAYS` and `THIS_YEAR`, but Google's query
language has no such literals, so both always failed. `getQuickMetrics` in `googleAdsService.ts` now sends
them as dates in the ad account's time zone. The last 90 days end yesterday, as Google's `LAST_30_DAYS` does.
