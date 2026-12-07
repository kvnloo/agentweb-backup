## ENG-2840: failed Google and ClickUp sign-in and Ads calls no longer carry their request (2026-12-07)

An HTTP client error holds the request it made, headers, body and query string included, and callers log or pass on that error.

- `utils/scrubHttpError` takes the request off the error where the call is made: Google Ads (API calls, account list,
  location search, token refresh, code exchange), the Gmail, Drive and YouTube sign-in exchanges and profile reads, the
  YouTube adapter (every call and its token refresh), the ClickUp code exchange, token check and service calls, and the
  Gemini code-execution call that carries the platform key.
- The same error object is rethrown, so code that reads `err.response.data` is unaffected. `err.config` now holds only
  method and the address before any query string.
- Gmail calls made through `google-auth-library` are left to the library, which redacts its own errors.
- Calls to other providers are not changed, and some of them still log whole request errors.
