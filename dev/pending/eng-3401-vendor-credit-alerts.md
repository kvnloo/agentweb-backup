## The on-call is paged when a paid vendor refuses us for credits (2026-12-16)

- enrich.so (email validation) made its last successful call on 2026-09-16 and was out of credits from then on; the product logged
  "email validation is disabled until enrich.so is topped up" and carried on, so for three months nothing was validated and nobody
  was told. `services/vendorCreditMonitor.ts` now watches the answers of enrich.so and Apollo (each has its own HTTP client, used
  only with our key) and pages the on-call when one refuses us for credits (HTTP 402, or a 400/403/422/429 whose text says credits
  or quota; a 429 that talks about speed is a rate limit and does not page) or rejects our key (any 401 on those clients).
- A page is the on-call email (`emailService.sendOncallEmailOnly`, production only) AND the tracked issue (`sendOncallAlert`: on
  its own it files an issue and skips the email). At most one page per vendor and kind per 12 hours per server process (main
  server and worker, on each instance, each have their own window); a page that reached nobody does not use the window up; a
  vendor that answers again clears it, so running out again later pages at once.
- `cron/vendorProbeCron.ts` asks enrich.so with a real validation every 6 hours (first run 2 minutes after start), with an address
  nobody asked about before, so the page comes within hours even when no customer is validating. On a production server where the
  enrich.so key could not be loaded the probe says so (kind "unavailable") instead of staying silent.
- It only reads answers: it never changes, retries or delays a call, and nothing in it throws into the caller.
- Deliberately NOT installed on the shared default HTTP client: that one also carries calls to customer-supplied URLs with customers'
  own keys, whose refusals are not ours.
- Not covered: Twilio (its SDK has its own client), Resend, OpenRouter and the LLM SDKs, 2captcha (all use `fetch` or an SDK),
  ElevenLabs (runs in the forked worker) and You.com. `cron/openRouterKeyBudgetCron.ts` still covers the OpenRouter key budget.
  Each needs an explicit call to `reportVendorFailure` at its call site.
