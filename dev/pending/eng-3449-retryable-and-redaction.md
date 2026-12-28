## ENG-3449: Zoma says when a rate-limited call is safe to retry, and removes credentials from platform errors (2026-12-28)

- A Zoma call that an ad platform refused for its rate limit, when nothing was changed, answers `retryable: true`, with `retry_after_seconds` when a wait is known. The next step says to wait, and after a confirm to start again from a new preview. A change made in part, or whose outcome is unknown, never gets it (`backend/src/mcp/zomaRetryable.ts`).
- Meta: when the only change a call sent is refused with a rate limit code, the answer now says nothing was changed. It said the change "may have executed". The old warning stays when an earlier change in the same call may have been made.
- Text of a failed call goes through `backend/src/utils/redactCredentials.ts`: Meta, Google and X token shapes, bearer tokens and named credentials. X errors also lose the exact credentials used for the request, because those have no recognisable shape.
