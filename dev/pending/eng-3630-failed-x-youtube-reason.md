## ENG-3630: failed X and YouTube Ads calls are recorded with a reason (2026-12-24)

A Zoma call that X failed left no `mcp_tool_failed` row, because X errors are thrown before the meter runs. A YouTube Ads change that Google refused left a row without a reason. Both now leave one row with the platform's short code and HTTP status. When a refusal comes from the platform and not from Zoma, `MetaToolkitRefusal.failure` holds that code. LinkedIn's `error_type` is read too. Calls that Zoma refuses still leave no row.
