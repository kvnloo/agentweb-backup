## ENG-2747: Zoma MCP lists its tools without sign-in so directories can score them (2026-11-30)

`POST /api/meta-toolkit/mcp` `tools/list` with no `Authorization` header now returns the default public tool list (`toolkitManifest(false)`, the same list published on docs.agentweb.pro/zoma and in `/api/meta-toolkit/skill.md`). Before, it answered 401, so MCP directories that probe without credentials (mcptry re-sends `tools/list` alone after `initialize` returns 401) saw no tools and scored ZomaMCP 0/15 for tool quality (mcptry score 67/100 on 2026-11-30).

Unchanged: `initialize` still answers 401 + the RFC 9728 challenge, which is what starts OAuth in Claude Code, Claude.ai, ChatGPT, Cursor and Databricks; `tools/call` still needs a token; a presented token on `tools/list` is still validated (an invalid or expired one stays 401 with `error="invalid_token"`, so refresh is unchanged); per-user lists (measurement reports, Databricks read-only view) still need a token. The router's per-IP limit (60/min) covers the anonymous path.

Rollback: revert the merge commit.
