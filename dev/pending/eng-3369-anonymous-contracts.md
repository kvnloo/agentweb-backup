## ENG-3369: anonymous MCP quota and transport contracts (2026-12-11)

Added contract tests for exact rolling-window expiry, UTC daily reset without
forgiving recent IP usage, refusal accounting, bounded fallback configuration,
structured IP/global quota responses before network work, malformed session
headers, mixed request batches, and invalid credentials that must not downgrade
to anonymous discovery. The existing policy is per-IP plus global daily quotas
for the single anonymous tool; session identity is separate, not a new quota.

Validation: 68 tests across the limiter, anonymous transport, and existing site
review suites pass. Three temporary regressions (inclusive expiry, clearing IP
history at midnight, and bypassing credentials) produce five failures and 37
passes; all mutations were restored. Targeted strict TypeScript emit of the two
helpers and emitted CommonJS smoke pass. Production behavior and complexity are
unchanged. No live platform calls or data-plane writes. Revert the test commit
to roll back; a full backend build remains part of the eventual exact-head gate.
