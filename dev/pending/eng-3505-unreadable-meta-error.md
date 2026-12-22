## ENG-3505: an unreadable Meta error is UNCONFIRMED, not FAILED (2026-12-21)

When Meta answers a write with a non-JSON body (HTML or plain-text 5xx), its SDK throws a JSON parse
error and drops the HTTP status. `isOutcomeUnknownFailure` (`zomaWriteGuard.ts`) then saw no status
and no transport wording, so the write was reported FAILED even when Meta had applied it, and a retry
could create a duplicate. It now treats a JSON parse message with no status as outcome unknown. This
covers campaign, ad set, ad and creative writes and post boosts.
