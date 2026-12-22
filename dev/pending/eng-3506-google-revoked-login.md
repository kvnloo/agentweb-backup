## ENG-3506: a revoked Google login asks for a reconnect (2026-12-21)

A Google Ads row keeps its refresh token after the customer revokes Zoma, so `zoma_status` kept showing
Google as connected and tool calls failed with a raw HTTP error. Before a Google Ads or YouTube Ads tool
runs, `mcp/googleAdsLogin.ts` now lets `googleAdsService` renew the token if it is due. If Google answers
`invalid_grant`, every Google Ads row from that login gets `config.needs_reconnect`, the call returns the
existing "revoked or expired. Reconnect Google Ads." refusal, and `zoma_status` offers the connect link.
Settings and Emma's account list show a marked connection as disconnected.
Reconnecting replaces the row's config, which clears the mark. Timeouts and 5xx mark nothing.
