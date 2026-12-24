## ENG-3693: a Meta report that fails without an HTTP error records why (2026-12-24)

`call_meta_ads_insights_api` left a failed-call row without a reason when Zoma refused an argument or when Meta accepted
the report and then failed it. `failedReport` (`emma/impl/adsApis.ts`) now puts `invalid_args`, `report_failed`, `timeout`
or `invalid_output` on the error under the `META_READ_REFUSAL` symbol, which never reaches the caller.

A finished report whose result page has no list (an HTML page, an empty body) was answered as "0 rows", and a later page like
that was skipped, so the totals were too low. Both are now a failed read and are not billed.
`get_meta_ads_metrics` and the place search (`adgeolocation`) did the same when Meta's answer had no list, and fail now too.
