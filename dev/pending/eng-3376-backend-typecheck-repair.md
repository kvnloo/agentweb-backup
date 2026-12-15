## ENG-3376: Restore full backend semantic typechecking (2026-12-11)

Repair four existing test fixtures to match their current production dependency and error types. Remove a duplicate import, provide the required granted-pages reader, preserve the LinkedIn connection-error constructor contract, and infer typed first-ad write mocks without an `any` cast. Behavioral assertions and production code are unchanged.

Validation on Atem: full semantic TypeScript compiler with an 8192MiB heap exits 0 with zero diagnostics; production build exits 0; four affected suites pass all 40 tests. Jest reports an existing worker teardown warning. No database/data-plane or external-copy changes.
