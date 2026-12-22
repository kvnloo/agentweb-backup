## ENG-3510: MCP usage report first-use rate stays at or below 100% (2026-12-22)

`buildMcpUsageReport`: `firstUseRate` now counts only users who also connected in the date range. A user who
connected earlier could push it above 100%. The rate is therefore not always `firstUseUsers / connectedUsers`;
the counts themselves are unchanged. The admin tab captions now say which users each number counts.
