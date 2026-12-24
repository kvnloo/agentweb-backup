## ENG-3645: Zoma saves why a Meta change was not confirmed (2026-12-24)

When Meta gives no definite answer to a change, its `mcp_write_executed` row now has `errorCode` (`timeout`, `network_error`, `upstream_5xx`, or `no_response` when Meta's SDK doesn't say how the call ended) and Meta's `httpStatus` when there is one. The verdict, the message and billing are unchanged. Boosts, Google, YouTube, X and LinkedIn are not covered.
