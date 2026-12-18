## ENG-3298: AgentSuite org-bound tool guard, dark (2026-12-18)

- New `backend/src/mcp/server/agentSuiteOrgGuard.ts`. When an MCP request carries the `x-agentsuite-channel` header, the CallTool dispatcher in `mcpServerCore.ts` refuses any tool call that names, or would run as, an account outside the org bound to that channel. The refusal is a typed `AgentSuiteOrgBindingError` (`AGENTSUITE_ORG_BINDING_DENIED`) raised before the tool runs.
- Dark: nothing sends the header today and `AGENTSUITE_CHANNEL_ORG_BINDINGS` (JSON, channel id to orgId) is unset in every environment. Calls without the header are unchanged. To switch on: set the env var and have the AgentSuite host send the header.
- Checked arguments: `client_id`/`clientId`, `client_name_or_email`, `user_id`. `client_id` counts as re-pointing only on tools whose schema declares it; on other tools the caller itself must be in the bound org.
- Fails closed on an unbound channel, malformed bindings, an account that cannot be read, or an account with no org.
- Not built here: the persistent channel-to-org store and admin read endpoint (acceptance criterion 1) are a new table and wait on ENG-3300.
- The header is trusted from the host, not tied to the credential. A caller that omits it is not restricted.
- Tests: `backend/src/mcp/server/__tests__/eng3298.agentSuiteOrgGuard.test.ts` (68).
