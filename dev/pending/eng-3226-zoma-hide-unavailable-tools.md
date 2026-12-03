## ENG-3226: No Zoma client lists the catalog, business-Page and Ad Library tools (2026-12-04)

The Databricks-only hide (`DATABRICKS_UNLISTED_TOOLS`, 2026-12-02) left the same tools listed in Claude, ChatGPT, Codex and Cursor, where they fail the same way: the Meta call uses the customer's own token, whatever the client.

- Catalog, product, product-set, feed, feed-rule, catalog event-source and business-Page tools (15 reads, 16 writes) all start by reading the ad account's Business portfolio, which needs `business_management`. `meta.marketingScopes` does not request it (removed 2026-03-11, `a8eaf7d182`), and AgentWeb has not applied for it in Meta App Review (Manan, 2026-12-03), so no customer can grant it. Product writes would also need `catalog_management`.
- `ads_library_search` is refused for the app itself: code 10, subcode 2332004, "Application does not have permission for this action". Undocumented; it needs a check by an admin of Meta app 1842366079956363.
- Prod usage events (`Dev-AW-LoopEvents`, loop `emma-mcp`, 2026-07-10 to 2026-12-03, 33,829 rows): no `mcp_tool_used`, `mcp_tool_failed` or `mcp_write_executed` row for any of the 32 tools. A control query with the same filter found 220 rows for `zoma_status`, `ads_get_ad_account_pages` and `meta_event_source_get_health`.

`ZOMA_UNAVAILABLE_TOOLS` in `mcp/zomaUnavailableTools.ts` replaces the Databricks set. `toolkitManifest` leaves them off every `tools/list` (signed in or not, REST and MCP), and the gateway refuses a direct call before any Meta call or metering with a plain reason. The connect instructions no longer offer "seeing competitor ads". The refusal's next step tells the agent not to retry or call `zoma_status` (otherwise "permission" in the message routed it to the setup fix). `meta_event_source_get_health` stays. The tool code and its use-when lead-ins are kept; the catalog suites pass `unavailableToolMessage: () => null` so they still cover gating and metering for when the tools return.

To bring tools back: Meta approves Advanced Access for `business_management` and `catalog_management` (catalogs), or the Ad Library refusal is resolved; add the scopes, remove the names from the set.

Rollback: revert the merge commit.
