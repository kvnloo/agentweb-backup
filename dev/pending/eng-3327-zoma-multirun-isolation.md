## ENG-3327: Zoma fresh-account multi-run isolation harness (2026-12-10)

Pure `backend/src/mcp/zomaFreshAccountRunHarness.ts` runs mocked fresh-account first-ad runs with per-run state; contract tests prove 3 consecutive passes, no cross-run leakage, and honest mid-flight failure in run #2 with clean run #3. Stacked on ENG-3326.
