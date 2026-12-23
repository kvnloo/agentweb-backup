## ENG-3569: The Zoma measurement report doesn't judge a campaign it couldn't read (2026-12-23)

- The report reads each campaign's objective and start date in a separate Meta call. When that call failed, a campaign launched yesterday no longer counted as new, and the report could advise pausing it. Such a campaign is now listed under "Not judged on conversions" with the reason, and its numbers are still shown.
- An answer without a list is now a failed read. Before, the report could say an engagement campaign had "no destination URL" when it did not know.
- Code: `backend/src/mcp/zomaMeasurementReport.ts`. Measurement reports stay behind `ZOMA_MEASUREMENT_REPORTS_ENABLED` or the allowlist.
