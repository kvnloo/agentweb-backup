## ENG-3444: Meta optimisation-event gate contract tests (2026-12-18)

- New suite `backend/src/mcp/__tests__/eng3444.metaToolkitConversionGateContract.test.ts` (38 tests) for `mcp/metaToolkitConversionGate.ts` called directly: which promoted objects skip the check, each custom-conversion and pixel-event refusal, the "could not check" wrapping of a failed lookup, and the pixel stats parser.
- Test-only. The Meta lookup is injected; no Meta call and no stored data.
