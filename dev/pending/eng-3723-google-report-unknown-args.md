## ENG-3723: a Google Ads report refuses an argument it doesn't take (2026-12-25)

`call_google_ads_reporting_api` ignored arguments it doesn't have. `campaign_id: "999"` gave every campaign, and `since`/`until` gave the last 30 days, with nothing in the answer to show it. The Zoma check in `googleToolkitManifest.ts` now refuses them with the sentence `youtube_ads_read` uses. The allowed names come from the tool's own schema, so a new argument needs no second list.
