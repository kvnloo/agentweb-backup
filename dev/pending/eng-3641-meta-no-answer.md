## ENG-3641: Meta reads that never get an answer are recorded (2026-12-24)

A Zoma report, catalog, Page, account-health or A/B test read that Meta never answers now leaves one `mcp_tool_failed` row: `timeout` or `network_error`, without an HTTP status. The Graph helpers in `agentModeService.ts` rebuild their errors through one function, `rethrownMetaError` (`metaErrorDetail.ts`), which keeps how the call ended but not the request, because that holds the access token.
