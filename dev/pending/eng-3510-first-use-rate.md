## ENG-3510: MCP usage report first-use rate stays at or below 100% (2026-12-22)

`buildMcpUsageReport`: `firstUseRate` now counts only users who also connected in the date range (a user who
connected earlier could push it above 100%), so it is no longer always `firstUseUsers / connectedUsers`. Each
first-use user is credited to one client, the one on the row that set their first use. `firstUseUsers` is unchanged.
