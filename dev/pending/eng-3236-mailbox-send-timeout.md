## ENG-3236: Background mailbox group email silently stalls mid-run (2026-12-09)

- **Symptom:** `runMailboxGroupEmailBackground` (backend/src/routes/crm.ts) stopped mid-list twice with
  no error. The heartbeat went stale and the lead marked attempted before its send was left unsent.
- **Root cause (likely):** `sendAsSender` awaited the mailbox provider (`gmailService.sendEmail` /
  `outlookService.sendEmail`) with no timeout. A Gmail or Graph request that never settles blocks the
  loop forever. Nothing throws, so nothing is logged.
- **Fix:**
  - `sendAsSender` gives every mailbox send `MAILBOX_SEND_TIMEOUT_MS` (60s). An `AbortController`
    signal is passed through `SendEmailParams.signal` to the Gmail request options and to the Graph
    axios config. A `Promise.race` also bounds awaits that ignore the signal, such as a token refresh.
    It rejects with `SenderSendTimeoutError`, which is a `SenderSendError`.
  - The background loop records a timeout like any other failed send: the lead stays owed for resume
    and the run continues.
  - Every exit of a background run now logs
    `[ENG-3236] background group email stopped {reason, sent, failed, timedOut, total, runId}`. The
    reasons are `completed`, `completed_with_failures`, `daily_limit`, `cancelled`, and `error`;
    `error` is logged and the error is rethrown.
  - `GET /api/crm/lists/:listId/group-email/pending` adds `backgroundStatus: 'running' | 'stalled'`
    when a run claims the record. `stalled` means the heartbeat is older than
    `BACKGROUND_RUN_STALE_MS` (2 min). The handler also logs a warning. The response is unchanged
    when no run owns the record.
- **Invariant:** `MAILBOX_SEND_TIMEOUT_MS` must stay well below `BACKGROUND_RUN_STALE_MS`. Otherwise a
  live run that is waiting on one slow send looks stalled. A test pins this.
- **Not done:** auto-resume of stalled runs. A new send or resume already supersedes a stale run, and
  doing it automatically would need a resumer with its own ownership semantics. The customer portal
  does not yet show `backgroundStatus`.
- **Ambiguity kept on purpose:** a timed-out send may still have been delivered by the provider. It is
  treated like every other post-dispatch failure: counted as failed and kept owed for resume. Daily
  quota is not released.
