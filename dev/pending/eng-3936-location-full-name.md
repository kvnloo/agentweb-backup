## ENG-3936: Google location search gives the full name of a place (2026-12-28)

`searchLocations` (`services/googleAdsService.ts`, used by Zoma's `google_ads_read` LOCATION SEARCH and Emma's Google Ads tool) dropped Google's `canonicalName`. A search for "Springfield" answered five rows that differed only in the id. Each row now has `canonicalName`, for example "Springfield,Missouri,United States". Checked on our own Google Ads account.
