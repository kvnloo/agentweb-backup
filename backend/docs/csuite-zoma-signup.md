# C-suite Zoma signup integration

## Scope and attribution

Password registration reports only after `createUser` returns a persisted row and the existing Zoma product/intent classification is true. Google reports only inside the newly-created customer-account branch with a valid signed Zoma intent. Existing users, failed writes, waitlisted users, Emma and AgentSuite accounts do not report. No database schema changes.

The installed aim-thin 0.1.21 is vendored unchanged from zoma-site/aim. `seen({accountId, isNew:true})` hashes the opaque account UUID and emits a deterministic signup event ID; the platform deduplicates identical accounts across processes/restarts. No email, name, auth token, IP, request headers or URL is sent. Only a shape-checked optional aim_code reaches the kit, which verifies its HMAC. Missing/invalid codes never reject account creation. All analytics failures are caught independently of auth.

Cross-host flow: `?aim_code=` on the OAuth authorize URL -> Zoma consent redirect -> portal first-party cookie or consent/login redirect URL -> explicit register body or Google start query -> Google state -> persisted new-account recorder. The customer portal companion PR is required for browser propagation: cookies on the landing/portal/API domains are not shared. An agent can also pass `aim_code` directly in the register body. A code stranded in a landing-only cookie cannot be recovered on another domain: links/agents must explicitly carry it to the signup/authorization URL. No guessed attribution is added.

## Packaging and operation

`npm run build` copies the ESM kit, adapter and config into dist, which the existing production archive already includes. The CommonJS service uses native import, not transpiled require, and is fail-open if analytics cannot load. The long-running backend uses the kit's own delayed/hourly sender and filesystem queue; ensure `aim-log` is writable; rows still queued when a deploy replaces the instance are lost, so fix that before live tracking is switched on and retain/collect the queue on instance retirement if lossless delivery is required. This is best-effort analytics, not a transactional auth outbox.

Before any authorized deployment:
- Provision the existing company AIM_SECRET securely on the backend runtime too. Landing-only Vercel configuration does not configure the backend. Preserve the exact AIM_SALT and AIM_CODES_SECRET to keep deduplication/code verification consistent across hosts. Never put secrets in source or browser builds.
- The checked-in configuration deliberately remains `mode: test`, matching the existing installation; it does not claim live tracking. Coordinate any live-mode change separately with the C-suite owner.
- Deploy backend plus customer portal companion changes in the normal reviewed release. No deployment/merge was performed here.
- Exercise one genuine new Zoma account through the authorized product flow and verify the real signup row in C-suite. Do not manufacture events or add a fake landing-page signup call to make installer source verification pass. The installer checks source call presence separately from remote connection success; landing-only verification cannot prove backend account creation.
- Kill switch: `AIM_ENABLED=0` on backend. Rollback: revert this PR and portal companion; auth data is unchanged.

## Local verification

- `npm run build` (backend TypeScript + runtime packaging)
- `node --test backend/scripts/csuite-signup.test.mjs` (real kit, issued-code verification, deterministic event IDs, PII exclusion, failure isolation)
- Scoped Jest: auth.registrationPersistence, csuiteOAuthState, zomaSignupIntent, eng2906.oauthProduct (107 assertions/tests)
- Portal: scoped AuthContext + OAuthAuthorizeSignup (40 tests), native code-carry test, production Vite build.

No test sends events to the platform. Native kit tests use an in-memory log and test-only fixture secrets, with autoSend false. No production secrets were read.
