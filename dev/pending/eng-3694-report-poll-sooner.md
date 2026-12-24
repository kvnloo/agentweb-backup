## ENG-3694: a Meta report is checked after 2, 5 and 10 seconds, then every 10 (2026-12-24)

`call_meta_ads_insights_api` waited 10 seconds before its first status check, while Meta finished three real reports in 2.5
to 5 seconds. The time limit stays 10 minutes. A slow report costs two more requests to Meta.
