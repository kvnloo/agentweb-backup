## The on-call is paged when a paid vendor refuses us for credits (2026-12-16)

- enrich.so (email validation) made its last successful call on 2026-09-16 and was out of credits from then on; the product logged
  "email validation is disabled until enrich.so is topped up" and carried on, so for three months nothing was validated and nobody
  was told. `services/vendorCreditMonitor.ts` now watches the answers of enrich.so and Apollo (each has its own HTTP client, used
  only with our key) and pages the on-call when one refuses us for credits (HTTP 402, or a 400/403/422/429 whose text says credits
  or quota; a 429 that talks about speed is a rate limit and does not page) or rejects our key (any 401 on those clients).
- A page is the tracked issue (`emailService.sendOncallAlert`, which says what happened: filed / emailed / failed / suppressed) AND an
  email to the on-call (`sendOncallEmailOnly`; when filing the issue failed the alert already emailed, so no second copy). Production
  only. At most one page per vendor and kind per 12 hours per server process (main server and worker, on each instance, each have
  their own window). A page that reached nobody does not use the window up, and is retried no sooner than 10 minutes later so an
  outage of our own mail is not hit on every failing call. A single successful call does not reopen the window (a vendor with a few
  credits left refuses its dear calls and accepts its cheap ones); a second page needs an answer since the last page AND the last
  page being over an hour old.
- `cron/vendorProbeCron.ts` asks enrich.so with a real validation every 6 hours (first run 2 minutes after start), with an address
  nobody asked about before, so the page comes within hours even when no customer is validating. On a production server where
  enrich.so did not start the probe says so (kind "unavailable"), and so it does after four probes in a row (about a day) that
  failed some other way (enrich.so down, DNS, our own store).
- Enigma reports its own 402 and key refusals (it calls the vendor with `fetch`, so it calls the monitor directly).
- It only reads answers: it never changes, retries or delays a call, and nothing in it throws into the caller.
- Deliberately NOT installed on the shared default HTTP client: that one also carries calls to customer-supplied URLs with customers'
  own keys, whose refusals are not ours.
- Not covered: Twilio, Resend (its inbound reads use the shared default HTTP client), OpenRouter and the LLM SDKs, 2captcha, You.com
  and ElevenLabs (the shared default HTTP client, `fetch` or an SDK: not a dedicated client). `cron/openRouterKeyBudgetCron.ts`
  still covers the OpenRouter key budget. Each needs an explicit call to `reportVendorFailure` at its call site.
