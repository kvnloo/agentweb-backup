## ENG-3373: Zoma setup log and link boundary contracts (2026-12-11)

- Added 84 pure/mocked tests for per-secret redaction, JSON-line/timeline shape,
  signed-link purpose/expiry/binding, encoded return URLs, and invalid-link fallbacks.
- `zomaSetupLinks.ts` owns paths and the codec; URL assembly is exercised through
  `continueInBrowser`/`resumeInBrowser` with mocked storage and provider boundaries.
- Scoped Jest: 156 tests across six suites pass with `--maxWorkers=1`.
  Narrow strict TypeScript proof passes for the two helpers and their new unit suites.
  The broader device-flow dependency-graph proof was killed (137); full baseline
  semantic verification remains tracked by ENG-3376.
- No runtime, dependency, data-plane, or customer-copy changes. Revert the test/doc
  commit to roll back; no state restoration is required.
