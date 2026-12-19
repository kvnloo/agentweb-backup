## ENG-3482: x_ads_read GET_STATS reads all three X placements (2026-12-19)

`x_ads_read` `GET_STATS` sent `placement: 'ALL_ON_TWITTER'` on every request. X's synchronous stats endpoint takes one placement a request, and its analytics FAQ says `ALL_ON_TWITTER`, `SPOTLIGHT` and `TREND` must all be read to match Ads Manager. Delivery in Spotlight or Trend was left out with nothing in the result saying so.

`executeXAdsRead` (`backend/src/mcp/xAdsToolkitManifest.ts`) now reads each window once per placement in `X_ADS_STATS_PLACEMENTS`, adds the three answers with `sumStatsPlacements`, then merges windows as before. The result carries `placements`, the list the numbers cover. The tool description and input schema are unchanged.

Request count: the 90-day cap is 15 windows, so 45 requests, whatever the id count. X allows 250 per user per 15 minutes. Requests stay sequential. If any placement's request fails, the whole read fails; a total missing a placement would look complete.

Not checked against a live account: that X's numbers are additive across placements (taken from X's docs), and that X accepts `SPOTLIGHT` and `TREND` for every entity and metric group this tool allows. If X rejects one of those combinations, `GET_STATS` fails for that combination where it used to return `ALL_ON_TWITTER` numbers.

Not fixed here: `mergeStatsWindows` still turns a metric that is an object of series (X's `WEB_CONVERSION` metrics) into null.
