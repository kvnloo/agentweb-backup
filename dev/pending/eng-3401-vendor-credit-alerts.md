## The on-call is paged when a paid vendor refuses us for credits (2026-12-16)

- enrich.so (email validation) made its last successful call on 2026-09-16 and was out of credits from then on; the product logged
  "email validation is disabled until enrich.so is topped up" and carried on, so for three months nothing was validated and nobody
  was told. `services/vendorCreditMonitor.ts` now watches the answers of enrich.so and Apollo (each has its own HTTP client, used
  only with our key) and pages the on-call when one refuses us for credits (HTTP 402, or a 400/403/422/429 whose text says credits
  or quota; a 429 that talks about speed is a rate limit and does not page) or rejects our key (any 401 on those clients).
- A page is an email to the on-call (`sendOncallEmailOnly`) AND the tracked issue (`emailService.sendOncallAlert`, which says what happened:
  filed / emailed / failed / suppressed; when filing failed it already emailed, so no second copy). Only an email counts as delivered:
  filing can succeed without anyone being told (it joins an open issue by title). Production only.
- One page per vendor and kind per 12 hours, across server processes: the time of the page is kept in the AW-Settings table
  (`vendor-alert:page:<kind>:<vendor>`; production, and the Dev- table in development, nowhere else). Kept only in memory it would page
  again on every deploy, and this repo deploys many times a day. The row is created only if absent, so two processes cannot both
  page, and it is first only a 15-minute lease: it becomes a full-window page once the email went out, and is given back if it did
  not, so a process that dies between claiming and sending (every deploy ends processes) does not silence the page for 12 hours. A
  process that finds a page or a lease held looks again once the lease could have run out (a timer that does not keep the process alive,
  so it also happens when nobody is calling the vendor). A row older than the window is taken over (the table's expiry
  is lazy). If the table cannot be reached the process pages anyway. A vendor that answers some calls and refuses others does not
  reopen the window: one incident, one page per window.
- A page that reached nobody gives its claim back and is retried no sooner than 10 minutes later, so an outage of our own mail is
  not hit on every failing call.
- `cron/vendorProbeCron.ts` asks enrich.so with a real validation every 6 hours (first run 2 minutes after start), with an address
  nobody asked about before, so the page comes within hours even when no customer is validating. On a production server where
  enrich.so did not start the probe says so (kind "unavailable"), and so it does once every probe has failed some other way
  (enrich.so down, DNS, our own store) for 18 hours; the first and last failure times are kept in the same table (a row whose last
  failure is over 13 hours old is an old streak, since nothing in the table expires rows) so restarts do not reset it. A probe that gets a refusal (no credits, key rejected) is not a failure of this kind.
- Enigma reports its own 402 and key refusals (it calls the vendor with `fetch`, so it calls the monitor directly).
- It only reads answers: it never changes, retries or delays a call, and nothing in it throws into the caller.
- Deliberately NOT installed on the shared default HTTP client: that one also carries calls to customer-supplied URLs with customers'
  own keys, whose refusals are not ours.
- Not covered: Twilio, Resend (its inbound reads use the shared default HTTP client), OpenRouter and the LLM SDKs, 2captcha, You.com
  and ElevenLabs (the shared default HTTP client, `fetch` or an SDK: not a dedicated client). `cron/openRouterKeyBudgetCron.ts`
  still covers the OpenRouter key budget. Each needs an explicit call to `reportVendorFailure` at its call site.
