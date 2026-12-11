## ENG-3325: Zoma fresh-account readiness baseline report & P0/P1/P2 classifier (2026-12-10)

Pure helper `backend/src/mcp/zomaReadinessBaseline.ts` turns a fresh-account first-ad run transcript into a deterministic readiness report (P0 -> P1 -> P2, then step order); malformed input fails closed as P0. Tests: `src/mcp/__tests__/eng3325.zomaReadinessBaseline.test.ts`.
