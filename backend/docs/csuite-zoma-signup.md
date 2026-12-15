# C-suite Zoma signup integration

## Scope and attribution

Password registration reports only after `createUser` returns a persisted row and the existing Zoma product/intent classification is true. Google reports only inside the newly-created customer-account branch with a valid signed Zoma intent. Existing users, failed writes, waitlisted users, Emma and AgentSuite accounts do not report. No database schema changes.

The installed aim-thin 0.1.21 is vendored unchanged from zoma-site/aim. `seen({accountId, isNew:true})` hashes the opaque account UUID and emits a deterministic signup event ID; the platform deduplicates identical accounts across processes/restarts (this holds for web sign-ups; an MCP sign-up goes through the kit's `signup()`, whose row id is new every time, so it is written once per running kit and a second server or a restart that finds an old row in the log could add a second row; see "How a sign-up is labelled"). No email, name, auth token, IP or URL is sent, and no request headers except that a tool list read hands the kit the user agent and a platform connection-test ticket, from which the kit keeps only a named AI client's family and class. Only a shape-checked optional aim_code reaches the kit, which verifies its HMAC. Missing/invalid codes never reject account creation. All analytics failures are caught independently of auth.

Cross-host flow: `?aim_code=` on the OAuth authorize URL -> Zoma consent redirect -> portal first-party cookie or consent/login redirect URL -> explicit register body or Google start query -> Google state -> persisted new-account recorder. The customer portal companion PR is required for browser propagation: cookies on the landing/portal/API domains are not shared. An agent can also pass `aim_code` directly in the register body. A code stranded in a landing-only cookie cannot be recovered on another domain: links/agents must explicitly carry it to the signup/authorization URL. No guessed attribution is added.

## Packaging and operation

`npm run build` copies the ESM kit, adapter and config into dist, which the existing production archive already includes. The CommonJS service uses native import, not transpiled require, and is fail-open if analytics cannot load.

### Not tied to C-suite

C-suite is a third party; the sign-up code does not depend on it. Three layers:
- `services/signupAttribution.ts` is the flow (queue first, send, mark sent, recover, shut down) and defines `SignupAttributionSink`, the small adapter interface a measurement service implements. `services/signupAttributionOutbox.ts` is the queue and its table. Neither names a vendor: `signupAttribution.boundary.test.ts` fails if one does.
- `services/signupAttributionCsuite.ts` is the C-suite adapter: the only place that knows the kit (`src/aim`, `src/aim-signup.mjs`, `src/aim.config.json`) and its 23-hour limit. Everything vendor-specific lives in these files and the kit folder.
- `services/signupTrackingCode.ts` is how callers handle the tracking code a sign-up arrives with: an opaque safe token (letters, digits, `.`, `-`, `_`, at most 200 characters) that they only carry from one place to the next. Whether it is genuine is for the sink (the kit checks its signature). The public parameter name (`aim_code`, already in links, agent instructions and the customer portal) is spelled there, once.
- `services/signupAttributionService.ts` picks the active sink in one line. The rest of the backend (registration in `controllers/auth.ts`, the Zoma MCP tool list in `routes/metaToolkit.ts`, start and shutdown in `server.ts`) only calls `recordSignupAttribution`, `recordToolListRead`, `recoverSignupAttribution` and `settleSignupAttribution`.

To change service: write another sink and swap it in `signupAttributionService.ts`. To stop reporting: delete the C-suite sink and that line; the queue keeps working with another sink, and the outbox table needs no change. Kill switch for the whole feature, whatever the service: `SIGNUP_ATTRIBUTION_ENABLED=false` (or `0`). `AIM_ENABLED=0` stops only the C-suite kit.

### Walking away from C-suite

Tried on a scratch copy (2026-12-15, then again after the MCP label and tool list read were added): about two minutes of edits, typecheck clean, all related tests green. Nothing outside the backend has to change for the backend to keep working.

Switch it off now, no deploy: set `SIGNUP_ATTRIBUTION_ENABLED=false` (nothing is queued or sent). Leaving `AIM_SECRET` unset has the same effect on sending; records wait and are given up after 23 hours.

Remove it from the code, in one small PR:
1. Delete `src/aim/`, `src/aim-signup.mjs`, `src/aim.config.json`, `src/copy-aim-runtime.mjs`, `src/services/signupAttributionCsuite.ts` and its test, `scripts/csuite-signup.test.mjs`, and this document.
2. In `package.json`, drop ` && node src/copy-aim-runtime.mjs` from the `build` script.
3. Replace the body of `src/services/signupAttributionService.ts` with four async no-op exports (`recordSignupAttribution`, `recordToolListRead`, `recoverSignupAttribution` returning `{ delivered: 0, expired: 0 }`, `settleSignupAttribution`; they must return promises), or delete the feature outright: the five call sites are in `controllers/auth.ts` (two), `routes/metaToolkit.ts` (two: one for a tool list without a token, one with) and `server.ts` (two). No caller names C-suite, so none of them change otherwise.
4. Delete the expected-offenders list in `signupAttribution.boundary.test.ts` (or the whole file).

To use another service instead: write another `SignupAttributionSink` and change the one line in `signupAttributionService.ts`. The queue, the table and every caller stay as they are.

Outside the backend (separate, not needed for the above): the customer portal still passes `aim_code` along and the landing site has its own kit; both are harmless without C-suite and can be removed later. Delete the `AIM_*` settings from production. The table `AW-SignupAttributionOutbox` is created at every boot by `ensureCriticalTables` and `scripts/create-tables.ts`, so dropping it only lasts if you also remove the queue itself (`signupAttribution.ts`, `signupAttributionOutbox.ts`, their tests and those two table entries); otherwise leave it, it is empty and costs nothing.

Left behind, harmless: the `aim_code` parameter carried by `signupTrackingCode.ts`, `zomaSignupIntent.ts`, `mcp/oauth/oauthRoutes.ts`, `routes/auth.ts` and `controllers/auth.ts` (which reads it from the register body and `trackingCode` from the Google state, and hands both to the no-op); the `aim-log/` line in `.gitignore`; and the tests that use the code format as sample data (`csuiteOAuthState.test.ts`, `eng2906.oauthProduct.test.ts`, `signupAttributionOutbox.test.ts`, a describe name in `auth.registrationPersistence.test.ts`).

### How a sign-up is delivered

Each new Zoma sign-up is first written to the DynamoDB table `AW-SignupAttributionOutbox` (one item per account: id, time, the shape-checked tracking code; created at boot by `ensureCriticalTables`; a pending item is kept three days, a sent one an hour), then sent at once. It is marked sent only when the service accepted it. A deploy, a restart or an outage cannot lose it: every 10 minutes (first pass 90 seconds after start) a recovery job sends what is still pending, and C-suite's fixed event id means a record sent twice is stored once on the platform. A record the service would refuse as too old (C-suite: 23 hours) is given up and logged. While no connection key is set, records wait in the table, so sign-ups made before the key is added are still sent, within that limit. If the table itself is unavailable, sign-ups are still sent as before, without the queue behind them (said once in the log, with the error's code). The kit's own log in `aim-log` stays as the working copy of the send; keep it writable (`AIM_AUTO_SEND=0` or `NODE_ENV=test` stops the kit from sending at all, so records then wait). A busy platform is waited out (an hour at most), and shutdown gives a record being queued or sent a few seconds to finish. Registration never waits for any of this.

What counts as "accepted" for C-suite (`src/aim-signup.mjs`): the kit's log write did not fail, two sends ran after our rows were on disk, nothing was left in the log, and the last answer was one of: the platform stored the rows; it refused them for good (said once, not retried); an earlier refusal still stands; or its count check disagrees with what was sent (the rows were delivered; said once). A refusal because this server's clock is ahead is not for good: the kit is started afresh and the record is offered again. Any other answer (a timeout, a failed read) is not an answer about our rows. A failed log write rebuilds the kit and nothing is marked sent. Because a delivered record may carry the time it was delivered rather than the time of sign-up, the true sign-up time is in the event's `data.account_created_at`.

### How a sign-up is labelled, and what the MCP tool list counts for

C-suite wants to know how each person signed up. Each outbox item carries a `path`: `mcp` or `web` (the default, also for items queued before this existed; stored only when it is `mcp`, in the attribute `signupPath`). A sign-up is `mcp` when it was made on the OAuth consent page, which is what the registration form's `signupSource=mcp` marks, and for every Zoma sign-up that starts from Google (the same rule that stamps the account's `signupSource`). **Known limit:** that page is also used by the website's "Start your plan" client (`zoma-plan-start`) and the device setup client (`zoma-device-setup`), so those sign-ups are labelled `mcp` too; the registration request does not say which OAuth client the person came from. Telling them apart would need a marker in the signed sign-up intent (as the Databricks one) so the label cannot be forged. Zoma has no command-line login, so nothing is sent as `cli`.

`src/aim-signup.mjs` sends `web` through the kit's `seen()` and `mcp` through its `signup()`. `src/aim.config.json` lists the paths the kit accepts (`web`, `mcp`); if `mcp` were missing there the kit would refuse the record (`path_off`), and the wrapper then sends it as `web` so no sign-up is lost. **Known limit:** the kit gives every `signup()` row a new id, so the platform cannot tell a repeat from a second sign-up. The wrapper hands an account to `signup()` once per running kit, so a retry on the same server writes nothing new; but a second server (the recovery job runs on one), a restart that keeps the log, or a log write failure that makes the wrapper start the kit afresh can add a second row for the same account. It needs a platform outage during a sign-up, and it would show as one extra MCP sign-up. Ask the platform to dedupe `signup.created` rows by account, or to let `signup()` take an event id, to close it.

Each tool list the Zoma MCP server serves (signed in or not, never one refused with 401) is reported with `recordToolListRead` (`signupAttributionService.ts`), which the wrapper turns into the kit's `servePage({ door: 'mcp', page: 'mcp:tools/list' })`. It only records the read: the code the kit returns is not shown to clients and the tool list is unchanged. Only the user agent and the `aim-trail` header are handed to the kit, never the token or cookies. A read is counted at most once a minute per running server, so a crawler cannot fill the kit's log; only a well-formed platform connection-test ticket (checked by the kit) skips that limit. A server without a connection key records nothing. The rows leave with the kit's own sending (first about two minutes after the kit starts, then hourly) or with the next sign-up's send, so a read reaches the platform within the hour unless the server is replaced first.

### Table access (for whoever runs production AWS)

The backend's credentials need, on `AW-SignupAttributionOutbox` only: `dynamodb:CreateTable`, `DescribeTable`, `UpdateTimeToLive` / `DescribeTimeToLive` (all at boot, and only when the table is missing), `PutItem`, `UpdateItem` and `Query`. Tables like `AW-SmartleadPushRuns` were created the same way. Like the other `AW-` tables its name carries no environment except the development `Dev-` prefix, so a staging server must not share production's data account. After the first deploy, check that the table exists with TTL on: `aws dynamodb describe-table --table-name AW-SignupAttributionOutbox` and `describe-time-to-live`.

Before any authorized deployment:
- Provision the existing company AIM_SECRET securely on the backend runtime too. Landing-only Vercel configuration does not configure the backend. Preserve the exact AIM_SALT and AIM_CODES_SECRET to keep deduplication/code verification consistent across hosts. Never put secrets in source or browser builds.
- The checked-in configuration is `mode: live` (2026-12-15). Until then it was `mode: test` with `stay_test: true`, which kept the platform from switching this backend to live from its side. To go back to test: set `mode: test` and `stay_test: true` again and deploy. Real sign-ups, and test accounts made on production, count as live data from the day this is deployed with the connection key set; without the key nothing is sent.
- Deploy backend plus customer portal companion changes in the normal reviewed release. No deployment/merge was performed here.
- Exercise one genuine new Zoma account through the authorized product flow and verify the real signup row in C-suite. Do not manufacture events or add a fake landing-page signup call to make installer source verification pass. The installer checks source call presence separately from remote connection success; landing-only verification cannot prove backend account creation.
- Kill switch: `SIGNUP_ATTRIBUTION_ENABLED=false` on the backend (the whole feature) or `AIM_ENABLED=0` (the C-suite kit only). Rollback: revert this PR and portal companion; auth data is unchanged, and the outbox table can stay or be dropped.

## Local verification

- `npm run build` (backend TypeScript + runtime packaging)
- `node --test backend/scripts/csuite-signup.test.mjs` (real kit, issued-code verification, deterministic event IDs, PII exclusion, failure isolation, send acceptance rules)
- Scoped Jest: `signupAttribution`, `signupAttributionOutbox`, `signupAttributionOutboxTable`, `signupAttributionCsuite`, `signupAttribution.boundary`, `ensureCriticalTables`
- Scoped Jest: auth.registrationPersistence, csuiteOAuthState, zomaSignupIntent, eng2906.oauthProduct (107 assertions/tests)
- Portal: scoped AuthContext + OAuthAuthorizeSignup (40 tests), native code-carry test, production Vite build.

No test sends events to the platform. Native kit tests use an in-memory log and test-only fixture secrets with autoSend false, or a child process with a temporary log folder and a fake platform. No production secrets were read.
