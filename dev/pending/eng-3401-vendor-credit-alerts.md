## The on-call is paged when a paid vendor refuses us for credits (2026-12-16)

- enrich.so (email validation) made its last successful call on 2026-09-16 and was out of credits from then on; the product logged
  "email validation is disabled until enrich.so is topped up" and carried on, so for three months nothing was validated and nobody
  was told. `services/vendorCreditMonitor.ts` now watches the answers of the platform's own vendors and pages the on-call email
  (`sendAgentModeOncallAlert`, one page per vendor and kind per 12 hours) when one refuses us for credits (HTTP 402, or a 400/403/429
  whose text says credits or quota) or rejects our API key (401). A plain 429 rate limit is not a credit problem and does not page.
- It watches enrich.so and Apollo (their own clients) and, on the default HTTP client, Twilio, Resend, ElevenLabs, OpenRouter and
  2captcha by host. A customer's own connection (HubSpot, Smartlead, Google) is never in the list. LLM calls made through an SDK (not
  axios) are not seen here; `cron/openRouterKeyBudgetCron.ts` still covers the OpenRouter key budget.
- `cron/vendorProbeCron.ts` asks enrich.so with a real validation every 6 hours (first run 2 minutes after start), with an address
  nobody asked about before, so the page comes within hours even when no customer is validating. A vendor that answers again clears.
- It only reads answers: it never changes, retries or delays a call, and nothing in it throws into the caller.
- Not covered: Anthropic/Gemini/OpenAI SDK clients, Unipile and You.com (hosts vary or are not on the default client).
