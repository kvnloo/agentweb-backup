## ENG-3513: every unusable ad connection tells the agent how to reconnect (2026-12-22)

`resolveProviderAccount` (Zoma) returned `authorization_expired` recovery data only when a stored expiry date had
passed. A Meta connection that lost its ads permission, or a Google connection marked `needs_reconnect`, could have a
future expiry, so the agent got an HTTP 403 instead of a tool result with `next_tool: zoma_status`. Any connection that
reconnecting fixes now returns the recovery data. Meta ad accounts never shared with the person keep their own message,
and several such accounts now get it too when the call names none (before: "connect or reconnect Meta").
