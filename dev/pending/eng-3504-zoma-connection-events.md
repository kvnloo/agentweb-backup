## ENG-3504: Zoma MCP connections are recorded (2026-12-21)

A signed-in `initialize` on `/api/meta-toolkit/mcp` now writes the existing `mcp_connection_attempted`
usage event with `product: zoma`, as the Emma MCP server already did. Before this, a customer whose
agent connected but never called a tool left no trace. Zoma connection counts start at this deploy;
earlier connections were never stored. Fire-and-forget: a failed write is logged and the client still
connects. Tool-call metering and billing are unchanged.
