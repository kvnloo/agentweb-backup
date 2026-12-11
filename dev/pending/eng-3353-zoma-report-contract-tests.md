## ENG-3353: Zoma report aggregation contract tests (2026-12-11)

- Added mocked contract tests for zomaAdsReport, zomaMeasurementReport and zomaWeeklyReport aggregation: true-sum totals, zero-spend/empty windows stay finite, malformed rows normalize.
- Fix: a null/non-object row in a Meta insights page is dropped instead of crashing zoma_ads_report / the daily read with a TypeError.
