## ENG-3471: Zoma fresh-account run harness and readiness baseline contract tests (2026-12-18)

- Added `backend/src/mcp/__tests__/eng3471.zomaFreshRunReadinessContract.test.ts`: mock-only contract for `zomaFreshAccountRunHarness.ts` (preflight refusals, per-step failure classification, skip-after-failure, state copies, series ordering) and `zomaReadinessBaseline.ts` (malformed transcripts and steps, severity defaults and escalation, ordering, determinism).
- Fixed `buildReadinessBaselineReport`: a sparse `steps` array (holes) was reported `ready: true` because `forEach` skips holes. It now walks every index, so holes are P0 `malformed_step`, matching the module's fail-closed header. Only caller is the test harness; nothing customer-visible.
