## ENG-3507: the MCP usage report counts Zoma first use (2026-12-21)

Zoma records connections (ENG-3504) but no `mcp_first_tool_used` row, so each Zoma user lowered the admin
report's first-use rate. `buildMcpUsageReport` now takes a Zoma user's earliest `mcp_tool_used` row in the
date range as first use, only when that user also has a Zoma connection in the range. No new event, table or
backfill. For Zoma, "first use" therefore means first in the selected range; Emma's is still first ever.
