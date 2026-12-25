## ENG-3757: A confirm that doesn't match its preview is recorded with a reason (2026-12-25)

A Zoma confirm that didn't match its preview (`PREVIEW_MISMATCH`) left a failed-call row without a reason. The row now has `preview_token_missing`, `preview_token_invalid`, `preview_token_expired` or `preview_changed` (the arguments or the ad account changed, or the token was copied wrongly). The answer, the billing and the check are the same.
