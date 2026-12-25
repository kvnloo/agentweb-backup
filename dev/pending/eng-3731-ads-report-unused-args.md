## ENG-3731: zoma_ads_report refuses an argument it doesn't take (2026-12-25)

An AI client that doesn't enforce the tool's schema could send `campaign_id` or `time_range` to `zoma_ads_report` and get the report for every campaign or the last 7 days. `parseZomaAdsReportArgs` now refuses the call and names the argument, with the same `unusedArgs` check as ENG-3730. Empty values and `limit` are still accepted.
