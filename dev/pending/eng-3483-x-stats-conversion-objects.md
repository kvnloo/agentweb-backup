## ENG-3483: x_ads_read GET_STATS keeps WEB_CONVERSION metrics (2026-12-19)

- X returns `WEB_CONVERSION` metrics as an object of series (`conversion_purchases: { metric, sale_amount, order_quantity }`). `mergeStatsWindows` in `backend/src/mcp/xAdsToolkitManifest.ts` kept a metric only when it was a bare series, so every conversion metric came back null.
- An object metric now keeps its shape: DAY concatenates each inner series across windows, TOTAL sums each inner series (null in every window stays null). Bare-series metrics return what they returned before.
- A window where an object metric is null adds one null to each inner series, the same rule a bare series already had.
- Tests: `backend/src/__tests__/eng3483.xAdsStatsConversionObjects.test.ts`. The shape is from X's docs; it has not been seen in a live response.
