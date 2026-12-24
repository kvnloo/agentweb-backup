## ENG-3634: LinkedIn Ads calls that LinkedIn refuses are recorded (2026-12-24)

A Zoma call that LinkedIn refused, or that stopped because the saved login was refused, left no `mcp_tool_failed` row, because the error is thrown before the meter runs. It now leaves one row with a short code (`rejected`, `not_enabled`, `unauthorized`, ...) and LinkedIn's HTTP status. A YouTube Ads `DIAGNOSE` read that Google refused left a row without a reason, and now has one. Calls that Zoma refuses still leave no row.
