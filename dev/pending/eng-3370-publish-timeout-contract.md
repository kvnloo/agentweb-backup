## ENG-3370: publish consent and self-call timeout contracts (2026-12-11)

Added 19 pure/mocked contract cases for structured refusal/audit metadata, revoked consent serialization, confirmed consent context isolation, malformed MCP result cooldowns, definitive HTTP refusals, and timeout identity/serialized follow-up instructions. Existing publish gates and runtime behavior are unchanged.

Verification on Atem: four scoped Jest suites pass (161 tests). Three temporary regressions were rejected: bypassing the scope guard (1 failure), releasing uncertain attempts (5 failures), and treating any Error as a timeout (2 failures); source restored before the green run. Bounded TypeScript transpile and JavaScript syntax checks pass for the new suite and its three relevant runtime modules. No full-project typecheck, production build, live publish, database access, browser, or deployment was run for this test-only change.
