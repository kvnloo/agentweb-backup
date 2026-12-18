## ENG-3261: LinkedIn connection requests in sequences, and a LinkedIn reply stops the emails (2026-12-18)

Design (written before the code), then what each case does.

What the customer asked for: if a lead has not replied 2 days after the second email, send a connection request with a note for that person; a reply on LinkedIn stops the sequence; the owner is told so they can answer by hand.

Rules:

1. A connection request never blocks the emails after it. It is sent, or the step is passed over and the sequence goes on. Waiting for the daily limit is bounded (3 days from when the step was first due).
2. One request per person. Already connected, already invited (by us or by hand) or invited from another sequence: passed over.
3. Same refusals as an email: a contact that opted out, is gone, or replied gets nothing. The profile must belong to the lead (the check the CRM and Emma already use); a mismatch is passed over, never sent.
4. The daily limit of the LinkedIn account and the hourly pacer apply, on the one shared counter.
5. A note is never dropped silently. When LinkedIn refuses notes for the month, the step follows its own setting: pass over (default) or send without a note.
6. A LinkedIn reply stops the sequence. If LinkedIn cannot be read, the step waits and is tried again, like an unreadable mailbox; it does not send on a guess.
7. The reply is looked up on the account that wrote to the person, not only on the default account.
8. Nothing changes for existing sequences until their owner saves a connection-request step.

Data: additive only. A step keeps `channel: 'linkedin'` and gains `linkedInAction: 'invite'` (absent = message, as today). A new channel value is not used: older code treats an unknown channel as email and would send a blank one.

How it works (code: `services/dripLinkedInInvite.ts` sends, `services/dripLinkedInReply.ts` reads replies, `runLinkedInStep` in the worker bounds the wait, `utils/linkedInStep.ts` validates):

- A step also has `onNoteRefused`: `skip` (default) or `send_without_note`. It covers every reason a note cannot go out: LinkedIn refuses it, it is too long for the account, or it is empty for this lead.
- Right before a request, two claim rows are written in the enrollments table: one by owner and profile address (`claim#invite#<user>#<sha256 of the address>`), one by the LinkedIn member who sends and the person's LinkedIn id (`claim#invite-member#<sha256>`; the same person behind two addresses, or one LinkedIn account shared by two owners). They stay for good, so nothing sends a second request: not a restart, not a second instance, not another sequence. Each carries a random token per attempt: a claim with our token is ours (our write went through although its answer was lost), and only our token removes it, which happens only when nothing was sent.
- **Profile reads are few** (`services/dripLinkedInReads.ts`). Every read is a profile view LinkedIn counts. Before any read, our own records answer what they can: the daily limit, the invitation cooldown, the connection cache and the sent-request cache. Then the profile is read once, and that one read serves the connection check, the identity check (it is passed in) and the request (sent with `targetChecked`, so `sendInvitation` makes no read of its own). At most **5 reads per account in one worker pass** (a pass every 5 minutes): the default daily limit is 10 requests and each needs one read, so a pass never reads more than it could use; a backlog of people passed over after the read (connected, pending, another person's profile) costs at most 60 reads an hour, and none once the day's requests are used up, because the limit is checked first. An account-level refusal (429, 401, 403, restricted, the invitation cap) stops reads and requests on that account for an hour, like the invitation cooldown. A sequence with messages only reads as before.
- A merge value in a note is put in as written (a `$&` in a name stays literal, a value is never read as a merge field), on one line, and without control characters. A standard field (name, company, title, email) longer than 80 characters is never cut: the note is "too long for this contact" and `onNoteRefused` decides, and the owner is told. A custom field has no cap of its own: it is bounded by the whole note's 200/300 limit after merging, which marks the note too long for that contact in the same way. The literal-value fix applies to every use of the shared function (emails and LinkedIn messages); the one-line rule and the 80-character rule apply to notes only.
- The enrollment remembers the account that wrote, the LinkedIn member behind it, and the person (`linkedInAccountId`, `linkedInSenderMemberId`, `linkedInProviderId`), and when the step came into contact with the person (`linkedInWatchFrom`: a request sent, or found already connected or invited); the reply watch's 30 days count from the later of that and the last send, not from the enrolment. A member id that could not be looked up never erases the stored one.
- A request from a sequence records the invite on the contact (timeline, `linkedInInviteSentAt`, sent-request cache) but never changes the contact's status, as an email step does not: a sequence whose condition is on the status (for example "status is new") would otherwise end right after the request. The CRM button and Emma still mark the contact contacted (`advanceStatus` on the mirror, false only from the sequence).
- **A message step after a request** (in a sequence with a request) decides "connected yet?" on our own records, with no profile view: the connection list (synced every 10 minutes) has them, so the message goes to their LinkedIn id (`sendMessage` with `targetChecked`, no read of its own); the list does not have them and our request is pending (the sent-request list, or this enrollment's own request from this account), so it waits. Only when our records cannot tell is the profile read, counted in the account's 5 reads for the pass; a profile read once in a pass (the reply check, then the step) is not read again for 5 minutes. Retried every 6 hours for 3 days, a waiting lead makes no profile views. A sequence with messages only sends as before.
- They already sent the owner a connection request (`invitation.type` RECEIVED): no request is sent. The owner is told at once: "Connection request on hold: this person has already sent you a connection request; accept it in LinkedIn. The sequence goes on once you do, or after 3 days." Looked at again every 6 hours; once accepted, the connection list has them and the step is passed over as already connected (the conversation watched).
- Time a sequence is paused never counts toward a 3-day wait, however short: the sequence keeps `pausedAt` while stopped and adds each stop to `pausedMs` when it runs again; the enrollment keeps the `pausedMs` it was last judged against (`linkedInWaitPausedMs`), and the wait's start moves on by the difference. Nobody looked for a day (the worker was down, or a wait from before this was kept): the wait begins again, as before.
- Our own member id comes from the account (`connection_params.im.id`); when that is missing, from the account's own profile looked up by its public identifier (the self-lookup the session probe already makes, `GET users/<publicIdentifier>`). Neither gives it: the step waits, and after 3 days is passed over with the note "Connection request not sent after 3 days of trying: LinkedIn could not be read." Unipile's `users/me` is not used anywhere in the code, so the existing self-lookup is the fallback.
- When a step is passed over, or goes out differently from how it was written, one sentence goes into `stepNotes` on the enrollment and on the contact's timeline (`linkedin.sequence.note`).
- Only the owner's own LinkedIn accounts are used, never the site-wide shared pool. A step pinned to an account always sends from its pin; a later LinkedIn step without a pin sends from the account that already wrote to the lead, when it is still the owner's.
- The second claim needs our own LinkedIn member id. When it cannot be looked up (LinkedIn slow), the step waits; it never sends with one claim fewer.
- After LinkedIn refuses a request, our claims are released first, each on its own, and the daily slot is given back last; a failure in one never keeps the others. A claim that cannot be removed is marked void (`voided`): it held no request, and the next attempt, of this or any enrollment, takes it over. One that cannot be marked either is remembered by this server, and the step waits until it can be removed; it is never taken for a request that may be out (no contact status, timeline, sent cache or "may have been sent" note without a real send).
- The check right before a request compares the step by the fields that decide what is sent (step id, channel, action, text, subject, body, sender, pinned account, refused-note choice), not by the text of two reads.
- A sequence that gets its first connection-request step (create or update) has "stop at a LinkedIn reply" turned on unless that save says otherwise; a stored true or false is never changed, and sequences with messages only are never touched. The portal sends false when the person unticks the box.
- The activation question adds (counting every page of the enrollments), when more people the request is still ahead of are enrolled than the account can invite in 3 days: "Your LinkedIn account sends at most N connection requests a day, and a request waits at most 3 days, so about X of the Y contacts will not get one: that step is passed over for them and the sequence goes on."
- A message step whose owner has no LinkedIn account of their own connected (or whose pinned account is gone) waits 3 days, retried every 30 minutes, then is passed over with a note, in any sequence; a pinned account that is gone is not replaced by another. Production has no sequence with a LinkedIn step today, so neither this nor "a pinned step sends from its pin" changes anybody now.

### Cases

Tests: **I** = `dripSequenceWorker.linkedInInvite`, **S** = `eng3261linkedInInviteStep.saving`, **O** = `linkedInOutreachService`. "Wait" = try again, 3 days at most from the first try, then pass over.

| Case | What happens | Test |
|---|---|---|
| **Lead** | | |
| No profile, company page, malformed address, text around it | Passed over, told | I: "a person gets one request" / "passed over, and the owner is told why" |
| Profile only in a custom field | Used when `linkedin` is empty and exactly one field named as the person's own holds a profile; saved to `linkedin` after the send. The company's address, or two different profiles: passed over | I: "the profile is in the custom field" |
| Two leads, or two sequences, with the same person | One request; the others are passed over and watch the same conversation | I: "two leads with the same profile", "two sequences with the same person" |
| Profile gone / renamed | Gone: passed over, told. Renamed: LinkedIn resolves it, and a request pending under the new address is found | I: "a profile that is gone", "a request pending under the profile's present address" |
| The profile is another person's, or of another company | Passed over, told; judged on the one read | I: "another person's profile", "a mismatch is refused on the one read" |
| Merge values: `$&`, line breaks, control characters, a value that looks like a merge field | Literal, one line, not filled in again | I: "merge values in a note"; `emailVariables`: "puts values in as written" |
| A name, company or other standard field longer than 80 characters | Never cut: "the note is too long for this contact (a name, company or other contact field in it has more than 80 characters)"; `onNoteRefused` decides, the owner is told | I: "longer than 80 characters is never cut" |
| A long custom field | Not capped on its own: goes out whole when the merged note fits; otherwise "the note is too long for this contact (N characters, your LinkedIn account allows 200)" | I: "a custom field is bounded only by the whole note's limit" |
| Opted out, replied by email, deleted, moved, invited by hand, no longer meets the sequence's condition, or moved on by another instance while the request is being prepared | Everything is checked again after the pacer, right before the request: nothing sent, the slot is given back, the next look decides | I: "while the request was being prepared" |
| **Account** | | |
| None connected, signed out, pinned account gone | Wait. Never another person's account | I: "waits, then passes over"; O: the `ownOnly` cases |
| Two accounts, one signed out | The live one is used | O: the `ownOnly` cases |
| Two owners share one LinkedIn account | The person gets one request (the member claim) | I: "two owners who share one LinkedIn account" |
| LinkedIn refuses the account (429, signed out, restricted) | No reads or requests on it for an hour, for anybody; the steps wait | I: "LinkedIn refuses the account", "an account that is signed out" |
| Many people due at once | At most 5 profile reads per account and pass; the rest wait for the next pass | I: "profile reads are few" |
| More people than the account can invite in 3 days | Said in the activation question, counting only people the request is still ahead of; the rest are passed over | S: "more people wait than the account can invite" |
| Our own member id cannot be looked up | The step waits: no profile read, nothing sent, no claim | I: "our own member id cannot be looked up" |
| A refusal, and giving the slot back or one claim's release fails | The other claims are still released; the step is passed over as usual | I: "after a refusal the claims go first", "one claim that cannot be released" |
| A claim that could not be removed after a refusal, then the step is tried again | Marked void and taken over: the request is sent then, and only that real request is recorded. Cannot be marked void either: the step waits, nothing recorded, until the claim can be removed | I: "a claim that could not be removed after LinkedIn refused the request" |
| Our own member id not kept on the account | Looked up on the account's own profile; not found either: the step waits | O: "not kept on the account" |
| Connected again under a new id | New requests: a step pinned to the old id waits, an unpinned one uses the new id. Replies: the same LinkedIn member is found under the new id | I: "connected again under a new account id" |
| Only another member's account is left | It proves nothing about replies: the next step is held | I: "only another member's account is left" |
| Daily limit used up, limit 0, warm-up, cooldown, pacer, rate limit | Wait; with no limit left LinkedIn is not called at all. After 3 days the note names the cause: the daily limit ("the daily limit of your LinkedIn account was used up") or the hourly pace ("your LinkedIn account had sent as many as it may in an hour") | I: "waiting is bounded" |
| Free / Premium | The note may have 200 / 300 characters, checked when saved and again when sent | S: "the limit is the account's own"; I: "with Premium" |
| Notes used up for the month | `onNoteRefused` decides; told either way; the slot is given back when nothing was sent | I: "LinkedIn refuses the note" |
| **Request** | | |
| Already connected; pending; sent by hand; withdrawn; declined | Passed over, told; the conversation is watched from then on. Our connection and sent-request caches are asked first, with no profile read. The connection list's person id is kept for the reply check when it has the form a conversation shows (`ACo` + 36, 39 characters); otherwise the reply check finds it with one read, counted in the per-pass cap | I: "passed over, no slot used", "our own records say", "already connected is still watched", "kept from it", "count in the per-pass cap", "passed over on our own records is watched too" |
| The profile is read | Once per request, for every check and the request | I: "read once per request" |
| LinkedIn refuses to invite again for weeks | Wait | I: "a refusal to invite again for weeks" |
| Timeout, or the process dies, after the request may have gone out | Counted as sent, never sent again, recorded on the contact (timeline, sent cache; the status is left as it is), told that LinkedIn did not confirm it | I: "no clear answer", "the process dies after LinkedIn accepted" |
| Our claim write went through but its answer was lost | The claim is ours (same token): the request goes out once | I: "a claim written by this very attempt"; S: "ours is ours" |
| Accepted before the next step | A message step goes out, to their LinkedIn id, with no profile read | I: "accepted in time" |
| Message step, not accepted yet | With later steps: wait. As the last step: keeps waiting, as before. No profile view while our records say the request is pending; otherwise one read per try, counted in the per-pass cap | I: "a message step after a request", "a message step waiting for the acceptance" |
| They already invited the owner | Nothing sent; the owner is told to accept it; accepted: passed over as already connected | I: "they sent the owner a connection request" |
| A sequence whose condition is on the contact's status | The request leaves the status as it is; the sequence goes on | I: "a sequence whose condition is on the contact status" |
| Message step after a request | Sent from the account that wrote (a pinned step: from its pin), to the profile the request went to (also one from a custom field) | I: "a later LinkedIn step sends from", "sends from its pin", "only in a custom field" |
| Pinned account gone | Waits 3 days, then passed over, told; not replaced by the account that wrote | I: "a pinned account that is gone" |
| Message step, no account of the owner's own (any sequence) | Waits 3 days, then passed over, told once | I: "a message step with no account of the owner's own" (describe) |
| **Reply** | | |
| In an older conversation; several; a file without text | Only messages since the enrollment count; any of them stops the sequence | I: "the sequence stops", "is not a reply" |
| A reaction, or LinkedIn's "you are now connected" | Not a message; the reader leaves these out | (existing reader) |
| Our own message reported as inbound; a message without a sender; a notice; a group the lead is in | Not a reply. In a sequence with a request, in a one-to-one conversation (type 0), every message with a sender that is not our own member, and not flagged as ours (`is_sender` 1), is the lead's, whatever form the lead's id has. Our own member id is the reading account's, looked up live; the one stored when we wrote is used only when that lookup fails; and the rule is used only when our id has the form a conversation shows ("ACo" + 36). When the type is not given, or our own member id is unknown or of another form, only a message under the lead's own id counts. The reader looks at up to 10 conversations with the person and reads every one-to-one among them, merged newest first, each message once (with none marked one-to-one, the first whose type is not given and that names this person, or nobody, as its other person); our own member id is looked up at most once per account in one worker pass or one reply-watch run; the reply watch reads the conversation that moved by its id. A sequence with messages only judges as before | I: "is not a reply", "a message not from us is theirs", "the one the account has now", "the live lookup fails", "of another form than a conversation shows", "our own member id not known"; R: "is not a reply", "read directly"; O: "oneToOne", "getMessagesInChat" |
| LinkedIn cannot be read after we wrote | The next step is held, also an email: every 6 hours while the account is the problem; every 30 minutes, then ended after 3 days, when it is this one person. This streak is kept apart from the mailbox's | I: "nothing is sent on a guess", "keeps its own streak" |
| Nobody wrote yet | In a sequence with a request: no profile lookup for the whole list, an email is not held. A sequence with messages only looks, as before | I: "before anybody was written to" |
| The address is removed from the lead later | The conversation is still watched | I: "the profile was removed" |
| **Sequence** | | |
| Paused, archived or edited, or the lead removed, while waiting or while the request is prepared | Looked at again each time; the old text is never sent; time paused is never counted as waiting, however short | I: "the sequence is ... while", "time the sequence was paused", "also a pause shorter than a day"; S: "added up, for every pause" |
| A step put in or taken out above a waiting step | The wait begins again for the step now due | I: "a wait that was for another step" |
| "Stop at a LinkedIn reply" unticked | Stored as false and kept through every later save | S: "an explicit false" |
| A step changed from LinkedIn to email that still carries the LinkedIn fields | Refused with a sentence a portal user can act on | S: "the sentence a person in the portal can act on" |
| Step inserted before a request that went out | Not sent again from its new place | I: "a step put in before the request" |
| Request first, last, alone, or twice | Alone and passed over: the lead can be enrolled again. Twice: the second is passed over | I: "a request step alone", "a second request step" |
| Enrollment from before this change | Replies are read on the owner's live account | I: "an enrollment from before this version" |
| Action or setting nobody knows | Refused when saved (400); in the table already: passed over, never sent as a message | S: "what may be saved"; I: "an action this version does not know" |
| **Runtime** | | |
| Two instances, double tick | The claim decides; the loser gives its slot back | I: "two instances at the same moment" |
| A failure at any table read or write, before or after it took effect | One request in the end, the sequence goes on, the owner is told once | I: "fails once", "does not tell them twice" |
| Clock: unreadable or future start, other time zone | The wait begins again / is the same moment; all times are UTC instants | I: "a start of the wait that is" |

### The reply watch

Every 15 minutes (`cron/linkedInReplyWatchCron.ts`, `services/linkedInReplyWatch.ts`) the conversations of each account that wrote from such a sequence are listed, and those of watched people that moved are read. The sequences and enrollments are read page by page, narrowed in the query (reply stop on; not archived before the window; written to within it, reply not yet dealt with). The alert names the sequence. A reply ends the enrollment, goes on the timeline and is told to the owner once, with the same alert as a Smartlead or Lemlist reply (so only if the lead list alerts on `email.received`, the default). People are watched for 30 days after we last wrote. Read-only on LinkedIn. Off without a deploy: `PUT /api/settings/linkedin_reply_watch_mode` with `off`; a typo or a failed read is also off, and the check before each step still works.

Test **R** = `eng3261linkedInReplyWatch`.

| Case | What happens | Test |
|---|---|---|
| A reply after the last step, or after the sequence was archived | Told; "This contact has finished this sequence." only when the enrollment completed every step; any other end (a reply, an opt-out, a bounce, removed) reads "This sequence has stopped for this contact."; the enrollment is left as it is | R: "a reply after the sequence ended", "still says \"stopped\"" |
| Several messages; one person in two sequences; two instances; a restart | One alert per person and day | R: "several messages", "over several runs" |
| One person in two customers' accounts | Each owner is told of their own conversation | R: "two customers' accounts" |
| The alert or a table write fails | The next run finishes the work | R: "an alert that fails", "fails once" |
| One account fails, hangs or is signed out | The others go on | R: "one account that fails", "the account is signed out" |
| The contact was deleted | Nobody to tell about; not looked at again | R: "the contact was deleted" |
| The owner chose not to stop at a LinkedIn reply | Not watched | R: "conversations are not read" |
| Passed over as already connected long after the enrolment | Watched for 30 days from when the step ran | R: "passed over as already connected long after the enrolment" |
| Many sequences or enrollments; old archived sequences | Every page read; archived before the 30-day window: skipped in the scan | `dripSequenceDb.linkedInReplyWatch` |

### Proven on a real account

- **2026-12-18**, read-only probe on the test server (test LinkedIn account, build c26b6afc5): our own member id (`getAccountMemberId`) is "ACoA…", 39 characters. The account's conversations are all type 0, with `attendee_provider_id` "ACoA…", 39 characters. In each one-to-one conversation the other person's messages have `sender_id` equal to `attendee_provider_id`, and ours have `sender_id` equal to our own member id. So the sender test above works on the real form; the one-to-one rule ("not our own member", used only when our id has that form) also covers a lead id in another form.

### Left open

- **A lead whose profile is only in a custom field cannot be enrolled in a LinkedIn-only sequence.** The enrolment rule is shared with message sequences and decides the enrolment's identity; changing it touches existing sequences.
- **A reply within the second between the last check and the request** cannot be caught; the same is true of an email.
- **An owner who disconnects LinkedIn for good** has the later emails of people already written to held until they reconnect, or turn off "stop at a LinkedIn reply". An email after an unseen reply is worse than a late one.
- **Rollback:** older code reads a request step as a direct message: a person who is not connected is retried every 6 hours, a connected one would get the note as a message. Pause such sequences before rolling back.
- **Only a real account can show:** the exact error of a refused note, whether a note or an early reply appears as a conversation before acceptance, and whether an account-level refusal reads as 429/401/403 or "restricted".
- **A conversation with no type and no named other person** (no `attendee_provider_id`) is read as before, as the person's conversation. On the real account every conversation had both fields (2026-12-18), so this path was not seen.
- **Crash between claim and send:** a server that dies after writing the claim and before LinkedIn answers leaves a claim that reads as "may have been sent". That person is never invited by this owner again (at most once, never twice), although the request may not have gone out. The owner is told LinkedIn did not confirm it.
- **Decided otherwise than the review asked, to keep rule 8:** the "nobody written to yet, no lookup" rule and the stricter reply test (sender is the lead, one-to-one) apply to sequences with a connection request only. Applied to every sequence they change sequences with messages only: an existing test (a reply-exit regression fix) shows such a sequence must still be stopped by a reply in an older conversation before its first message, and a reply whose `sender_id` is missing would no longer count.
- **Profile reads are counted per server**, and the hour-long back-off is kept in memory: two servers can each make their 5 reads in a pass, and a restart forgets a back-off.
- **An alert is lost if the server dies between claiming it and sending it** (the alternative is sending it twice). The sequence has stopped and the reply is on the timeline by then.
- **The Premium flag is the one saved on the account.** If it is wrong, or cannot be read at that moment, the limit is taken as 200 and a longer note follows `onNoteRefused`.
- **A claim that can be neither removed nor marked void** after a refusal is remembered only by the server that wrote it. If that server restarts before the claim can be removed, a later attempt reads it as "may have been sent" (the old behaviour): the person is then not invited, and the owner is told LinkedIn did not confirm it. It takes two table writes failing in a row and a restart.
- **A message step decides "not connected yet" on our records**: if the connection sync of that account stops working, an accepted person is not seen as connected, and after 3 days the message is passed over with "this person is not connected to you yet". The sync's own monitoring covers that.
- **Time paused before this version** is not known: a wait that began before it counts as before (a pause longer than a day still begins the wait again).
