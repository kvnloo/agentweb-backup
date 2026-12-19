## ENG-3459: Meta read-failure results no longer return a token Graph echoed (2026-12-19)

- Graph puts the access token it was sent into some error messages (`Malformed access token EAAB...`). `metaReadFailureResult` (activity log) and `signalsReadFailure` (signals reads) copied that message into the tool result, and the gateway's `stripCredentials` only scrubs tokens in URL query form, so the token reached the caller.
- `redactMetaToken` in `utils/metaReadErrorClass.ts` now cuts the token out of the message in both builders. Classification and the reconnect / permission guidance are unchanged.
- `metaReadFailureResult` also ignores a non-string Graph message instead of rendering `[object Object]`.
- Tests: `backend/src/__tests__/eng3459.metaReadFailureRedaction.test.ts`.
- The same cut now also runs at the two exits every other Zoma answer passes through: the gateway's `stripCredentials` (in-band results) and the `MetaToolkitRefusal` constructor (refusals that quote Meta's message, about 20 throw sites). Non-refusal errors were already covered by `metaToolkitFailureMessage`.
- `stripCredentials` applies the token-shaped cut only inside a failure result (`success: false`, at any depth). On every string it rewrote customer data in successful reads: a campaign named `EAABlackFriday2026Retargeting` and a landing link with an `EAA...` path segment came back as `[redacted]` (found by Opslane on the PR). The URL-form scrub still runs on every string.
