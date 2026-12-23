## ENG-3623: a revoked Meta login asks for a reconnect (2026-12-23)

When a Zoma Meta call fails because Meta refused the login, `mcp/metaLogin.ts` asks Meta for `/me` with the same token. If Meta answers code 190 with subcode 458, 460, 463 or 467, the connection is marked `needs_reconnect`, so `zoma_status` gives a connect link. Subcodes 459 and 464 are not marked: the user clears those on Facebook and the token works again. The scheduled Meta token refresh does not set the mark.
