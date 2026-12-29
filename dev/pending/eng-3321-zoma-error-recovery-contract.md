## ENG-3321: Zoma launch error-recovery contract tests (2026-12-18)

- New suite `backend/src/__tests__/eng3321.zomaErrorRecoveryContract.test.ts` (12 tests) for CAMPAIGN CREATE on Meta, Google and X: a provider rate limit is never reported as success, sends one request, and re-confirming the same preview_token sends nothing more; auth and permission failures keep the provider's reason and carry none of the credentials Zoma holds.
- Test-only. The `retryable` marker on a rate limit and the removal of credentials from provider error text came with ENG-3449 (#5166) and are tested there (`eng3449.*`).
