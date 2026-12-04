## ENG-3226: Databricks no longer lists Zoma reads that fail for every customer (2026-12-02)

With the Databricks listing public, 16 of the 47 tools a Databricks connection listed could not work. Each was called through the Databricks gateway on 2026-12-02:

- Catalog, feed, event-source and business-Page reads (15 tools) fail with Meta `(#100) Requires business_management permission`. `meta.marketingScopes` does not request it (removed 2026-03-11, `a8eaf7d182`); the April 2026 note in dev.md records that Meta gives it to customers only with Advanced Access.
- `ads_library_search` fails with Meta "Application does not have permission for this action". Cause not confirmed.

`DATABRICKS_UNLISTED_TOOLS` in `mcp/zomaDatabricksReadOnly.ts` leaves them off the Databricks `tools/list`, and the read-only connection instructions no longer offer competitor ads. The call gate is unchanged (a direct call still returns Meta's reason), and Claude, ChatGPT, Codex and Cursor see the same list as before. `meta_event_source_get_health` stays listed: it reports pixel firing and says when catalogs could not be read.

To bring a tool back: confirm it works with a customer's token, remove its name from the set.

Rollback: revert the merge commit.

Superseded 2026-12-04: `ZOMA_UNAVAILABLE_TOOLS` (`mcp/zomaUnavailableTools.ts`) replaces this set, hides 32 tools from every client and refuses direct calls (see the ENG-3226 "No Zoma client lists" note).
