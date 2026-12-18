## ENG-3443: Meta Page access refusal helper contract tests (2026-12-18)

- New suite `backend/src/mcp/__tests__/eng3443.metaPageAccessRefusalContract.test.ts` (28 tests) for the pure helpers in `mcp/metaPageAccessRefusal.ts`: which stored Page states count as "no Page at all", the fix steps for each state, and the refusal text layout.
- Test-only. No Meta call, no mocks, no stored data.
