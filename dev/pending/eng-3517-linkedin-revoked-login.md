## ENG-3517: a revoked LinkedIn Ads login asks for a reconnect and stops showing as connected (2026-12-22)

When LinkedIn refused a saved login, Zoma asked for a reconnect but recorded nothing, so `zoma_status` kept showing
LinkedIn as connected and gave no link. Now, when LinkedIn says the login is dead, every account its owner saved from
that login is marked `needs_reconnect` (`mcp/adsLoginMark.ts`, shared with Google). A timeout, a 5xx or a refused app
key marks nothing. An access token refused before its stored expiry is first renewed with the refresh token, and the
refused call is sent again. Reconnecting clears the mark.
