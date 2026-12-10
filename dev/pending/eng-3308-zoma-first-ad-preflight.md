## ENG-3308: Zoma fresh-account first-ad preflight contract tests (2026-12-09)

Mock-only Jest suite (backend/src/mcp/__tests__/eng3308.zomaFirstAdPreflight.test.ts) walking unlinked -> missing prerequisites -> valid preflight -> first-ad preview/confirm through the real readiness and write gates; asserts typed refusals with next actions, no dispatch on preview, PAUSED-only first create, zero network calls.
