## ENG-3401: drip leads held for an unreadable mailbox are visible and alerted, never ended by a timer (B1-M) (2026-12-20)

**What changed.** Before this change, a failed mailbox read held an enrollment for 6 h with no alert. A message that stayed unreadable for 72 h (or a LinkedIn conversation, #4562) ended the enrollment silently as `manual`. Now every such failure holds the lead with a reason that the portal can show:
- `mailbox_disconnected`, `mailbox_busy`, `mailbox_unknown_error`, `message_unreadable`, `reply_record_unavailable` or `linkedin_account_unreadable`;
- plus `heldDetail` and `heldAccount`;
- plus `holdStartedAt`, the start of the run of read failures, kept across changes of reason.

The lead is looked at again on the class's schedule (`mailFailureClass.ts`) and is never ended by time. The one exception stays: a LinkedIn profile that cannot be checked (`ProfileNotCheckable`) still ends at 72 h with its note.

**Owner email.** Each problem is noted on the sequence (`mailboxHolds`), keyed `<cls>|<provider>|<accountId>`, with `-` for a missing part:
- busy and unknown share `busy|…` (to the owner they are one temporary or unclear problem);
- a LinkedIn hold whose account is not known is still `<cls>|linkedin|-`, so it gets LinkedIn wording and timing, never a mailbox's.

When an email goes out:
- A sure mailbox disconnection (a typed error or a 401/403 status, or the error's words twice in a row) is emailed at once.
- Anything else, including a LinkedIn disconnection, is emailed once its oldest held lead has waited 24 h.

How the email is put together:
- It is one email per owner, with one paragraph per problem that names every sequence of theirs the problem holds leads in.
- Before telling a problem, the worker claims it per owner and problem: a row `claim#mailbox-hold#<ownerId>#<key>` in the enrollments table, in no index. The row has `leaseUntil` (1 h while sending) and `toldAt`.
- So a problem is never emailed twice, whether it shows up in two sequences or on two servers. It is told at most once a week, or after a day for a new disconnection whose last episode ended by a reconnect or a clean confirm read.
- A second mailbox disconnected the same day is told at once.

When a problem ends or stays:
- A disconnection is not over while a lead on the same account is held for another whole-account reason (busy). A busy problem is not told while that account's disconnection is held and was told this week.
- So a mailbox flipping between a passing 401 and a 5xx gets one email a week, not "reconnect" every other day.

Retries and holds:
- A failed or unanswered email is retried after the hour's lease. The worker keeps a per-process list of the sequences to look at again for 3 h, so the retry comes even when no lead is due. After that, or on another server, the retry waits for the leads' own next look.
- An error before the reply checks (for example, the lead record cannot be read) releases the claim alone: the hold and its clock stay.
- A hold write that is refused or fails notes nothing.

**Test 26 in B1-M alone.** A reconnect is noticed only as a good read, which ends the episode as `good_read`. Outlook raises its typed revoked error on passing 401s too, so a good read does not make a new disconnection news, or the owner would be emailed daily (test 40). So in B1-M a disconnection that comes back is emailed at once only when the last episode ended by a clean confirm read. The reconnect case lands with B2: its wake-on-reconnect hook ends the episode as `reconnect` (test 41).

**Ops.** When a lead has been held for `reply_record_unavailable` for 30 min (it failed again on its next look), on-call is alerted. One blip that fails every lead of a pass alerts nobody. The alert is deduped hourly per process.

**Test server.** `DRIP_MAILBOX_HOLD_ALERT_AFTER_MS` (a plain number of milliseconds) lowers the 24 h wait. It is ignored when NODE_ENV is production, however it is spelled.

**Rollback.** Revert. Held rows carry no streak fields, so the old code starts a fresh 72 h clock: after a revert there are 72 h before old-style silent exits resume.
