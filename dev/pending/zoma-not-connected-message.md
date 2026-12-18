## Zoma: a caller with no token gets connect steps for this server (2026-12-17)

- An MCP request to `/api/meta-toolkit/mcp` with no `Authorization` header still answers `401` with the same
  `WWW-Authenticate` challenge. Only the JSON-RPC error message changed: `zomaNotConnectedMessage()` in
  `backend/src/routes/metaToolkit.ts` now gives the device-flow steps (PR #4546, decisions tracked in ENG-3425).
- Setup, poll and guide URLs are built from `getBackendUrl()`, the same source as the challenge header. The first
  version hardcoded `https://api.agentweb.pro`, so a staging caller got a staging challenge and production sign-in
  URLs in one response, and would have ended up with a production token.
- The caller's own `?ref=` is kept on the setup URL (`validateRef`, default `connect_error`), so a client that came
  through `/mcp?ref=registry_x` is not recorded as `connect_error`.
- A presented but bad token keeps `Invalid access token.`, and an empty `Bearer` keeps `Missing access token.`. Only
  a request with no header at all gets the connect steps.
- `backend/zoma-guides/` in the same PR is not imported by anything and is not run by CI. Review found problems that
  must be fixed before it is wired in (parallel requests bypass the per-IP limit; claimed tokens never expire).
