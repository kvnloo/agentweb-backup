## ENG-2840: a failed Google Ads call no longer carries its request (2026-12-07)

An HTTP client error holds the request it made, headers and body included, and callers log or pass on that error.

- `utils/scrubHttpError` takes the request off the error where the call is made: Google Ads API calls, the account list,
  location search, the token refresh and the sign-in code exchange. Message, code, status and the provider's answer stay.
- The same error object is rethrown, so code that reads `err.response.data` is unaffected. `err.config` now holds only
  method and URL.
- Calls to other providers are not changed.
