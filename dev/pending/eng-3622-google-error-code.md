## ENG-3622: failed Google Ads calls return Google's error code (2026-12-23)

`handleCallGoogleAdsApi` and `handleCallGoogleAdsReportingApi` put Google's own code (`CUSTOMER_NOT_ENABLED`), or the connection's code when Google never answered (`ETIMEDOUT`), in `errorCode`. A delivery check that finds a problem returns its state there (`BLOCKED_BY_AD`). Zoma Google writes pass the code and the HTTP status on, so `mcp_tool_failed` records say why a call failed.
