## ENG-2840: outside agents publish directly only with the content:publish scope (2026-12-03)

**What was wrong.** Every direct publish by an outside MCP agent was refused as an "unattended scheduled run". The MCP server puts the
connection's transport session id in `context.sessionId`; `refuseUnauthorizedScheduledPublish` (and, over the self-call header, the
publish routes) looks that id up as a chat session, finds none and refuses. It failed closed, but with a misleading message.

**What it does now.** A publish-class call (`isPublishCall`) from an external caller goes through `mcp/server/externalPublishGate.ts`
instead: an `aw_` key holding `content:publish` only (OAuth refused), 10 publishes per account per rolling hour, the same call refused for
10 minutes, a last-moment strongly consistent re-read of the key, and a `[mcp_publish]` log line (ids only). The handler gets no
`sessionId`, so no `X-AgentWeb-Session` header travels. Emma, scheduled runs, the Claude plan route and the internal token are unchanged.

**Also fixed.** A live MCP session was reusable by any credential of the same user, while handlers read the opener's key scopes.
`ownsLocalSession` now requires the same auth method and, for API keys, the same key; others get 404 and reinitialize.

**Not covered.** A `tools:execute` key can still cause posts without this scope or cap through Emma turns (`emma_send_message` and the other
agent-execution tools) and through schedules that require a publish tool (a new schedule counts as authorized). That is the agent-execution
scope decision noted in `agentExecutionTools.ts` (ENG-2910). `deploy_landing_page`, `generate_landing_page`, `edit_landing_page_file` and
`revert_landing_page_publish` are not publish-class and are unchanged.

**Operating it.** Scoped keys are minted through `POST /api/v1/agent/api-keys` (see `backend/docs/skill.md`); the portal key form does not
offer opt-in scopes. The counters are in memory: exact on one instance, per instance if the backend ever scales out.

**Adding a publish tool.** If an outside agent can call it, it must call `publishWithdrawnMidFlight(context)` immediately before the write:
that is where the key is re-read, and the limiter's settle rules depend on it. `mcp.externalPublishGate.test.ts` fails until the new tool is
listed there with its write call.
