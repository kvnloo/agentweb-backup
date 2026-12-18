## ENG-3326: Zoma ad-platform connection preflight (2026-12-10)

Pure `backend/src/mcp/zomaPlatformConnectionPreflight.ts` classifies Meta/Google/X connections (missing connection, expired/revoked token, missing ads scope, no ad account) into structured non-throwing results with reason codes and remediation hints. Not yet wired into the write path. 27 mocked contract tests.
