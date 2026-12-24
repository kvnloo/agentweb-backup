## ENG-3637: a Google serving check that Google refuses is recorded with Google's reason (2026-12-24)

When Google refused a read inside `call_google_ads_reporting_api` with `mode: serving_chain`, the `mcp_tool_failed` row said only `UNVERIFIED`. `getServingChainStatus` now keeps the first failed read's code and HTTP status in `report.failure`, and the Zoma reply moves them to `errorCode` and `code`, as the other two modes do. The message to the customer is unchanged. A blocked or paused campaign is still an answer and leaves no row.
