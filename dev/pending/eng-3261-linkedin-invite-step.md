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
- Right before a request, a claim row (`claim#invite#<user>#<profile>`, enrollments table) is written. It stays for good, so nothing sends a second request: not a restart, not a second instance, not another sequence. It is removed only when LinkedIn clearly refused.
- The enrollment remembers the account that wrote, the LinkedIn member behind it, and the person (`linkedInAccountId`, `linkedInSenderMemberId`, `linkedInProviderId`).
- When a step is passed over, or goes out differently from how it was written, one sentence goes into `stepNotes` on the enrollment and on the contact's timeline (`linkedin.sequence.note`).
- Only the owner's own LinkedIn accounts are used, never the site-wide shared pool.

### Cases

Tests: **I** = `dripSequenceWorker.linkedInInvite`, **S** = `eng3261linkedInInviteStep.saving`, **O** = `linkedInOutreachService`. "Wait" = try again, 3 days at most from the first try, then pass over.

| Case | What happens | Test |
|---|---|---|
| **Lead** | | |
| No profile, company page, malformed address, text around it | Passed over, told | I: "a person gets one request" / "passed over, and the owner is told why" |
| Profile only in a custom field | Used when `linkedin` is empty and exactly one field named as the person's own holds a profile; saved to `linkedin` after the send. The company's address, or two different profiles: passed over | I: "the profile is in the custom field" |
| Two leads, or two sequences, with the same person | One request; the others are passed over and watch the same conversation | I: "two leads with the same profile", "two sequences with the same person" |
| Profile gone / renamed | Gone: passed over, told. Renamed: LinkedIn resolves it, and a request pending under the new address is found | I: "a profile that is gone", "a request pending under the profile's present address" |
| The profile is another person's, or of another company | Passed over, told, also when the shared check cannot read the profile | I: "another person's profile", "a mismatch is refused even when" |
| Opted out, replied by email, deleted, moved, or invited by hand while the request is being prepared | Everything is checked again after the pacer, right before the request: nothing sent, the slot is given back, the next look decides | I: "while the request was being prepared" |
| **Account** | | |
| None connected, signed out, pinned account gone | Wait. Never another person's account | I: "waits, then passes over"; O: the `ownOnly` cases |
| Two accounts, one signed out | The live one is used | O: the `ownOnly` cases |
| Connected again under a new id | New requests: a step pinned to the old id waits, an unpinned one uses the new id. Replies: the same LinkedIn member is found under the new id | I: "connected again under a new account id" |
| Only another member's account is left | It proves nothing about replies: the next step is held | I: "only another member's account is left" |
| Daily limit used up, limit 0, warm-up, cooldown, pacer, rate limit | Wait; with no limit left LinkedIn is not called at all | I: "waiting is bounded" |
| Free / Premium | The note may have 200 / 300 characters, checked when saved and again when sent | S: "the limit is the account's own"; I: "with Premium" |
| Notes used up for the month | `onNoteRefused` decides; told either way; the slot is given back when nothing was sent | I: "LinkedIn refuses the note" |
| **Request** | | |
| Already connected; pending; sent by hand; withdrawn; declined | Passed over, told; the conversation is watched from then on | I: "passed over, no slot used", "already connected is still watched" |
| LinkedIn refuses to invite again for weeks | Wait | I: "a refusal to invite again for weeks" |
| Timeout, or the process dies, after the request may have gone out | Counted as sent, never sent again, told that LinkedIn did not confirm it | I: "never two requests" |
| Accepted before the next step | A message step goes out | I: "accepted in time" |
| Message step, not accepted yet | With later steps: wait. As the last step: keeps waiting, as before | I: "a message step after a request" |
| **Reply** | | |
| In an older conversation; several; a file without text | Only messages since the enrollment count; any of them stops the sequence | I: "the sequence stops", "is not a reply" |
| A reaction, or LinkedIn's "you are now connected" | Not a message; the reader leaves these out | (existing reader) |
| Our own message reported as inbound | Not a reply: the sender is our own member | I: "our own message reported as inbound" |
| LinkedIn cannot be read after we wrote | The next step is held, also an email: every 6 hours while the account is the problem; every 30 minutes, then ended after 3 days, when it is this one person | I: "nothing is sent on a guess" |
| Nobody wrote yet | No profile lookup for the whole list; an email is not held | I: "before anybody was written to" |
| The address is removed from the lead later | The conversation is still watched | I: "the profile was removed" |
| **Sequence** | | |
| Paused, archived or edited, or the lead removed, while waiting or while the request is prepared | Looked at again each time; the old text is never sent; time paused is not counted as waiting | I: "the sequence is ... while", "time the sequence was paused" |
| Step inserted before a request that went out | Not sent again from its new place | I: "a step put in before the request" |
| Request first, last, alone, or twice | Alone and passed over: the lead can be enrolled again. Twice: the second is passed over | I: "a request step alone", "a second request step" |
| Enrollment from before this change | Replies are read on the owner's live account | I: "an enrollment from before this version" |
| Action or setting nobody knows | Refused when saved (400); in the table already: passed over, never sent as a message | S: "what may be saved"; I: "an action this version does not know" |
| **Runtime** | | |
| Two instances, double tick | The claim decides; the loser gives its slot back | I: "two instances at the same moment" |
| A failure at any table read or write, before or after it took effect | One request in the end, the sequence goes on, the owner is told once | I: "fails once", "does not tell them twice" |
| Clock: unreadable or future start, other time zone | The wait begins again / is the same moment; all times are UTC instants | I: "a start of the wait that is" |

### The reply watch

Every 15 minutes (`cron/linkedInReplyWatchCron.ts`, `services/linkedInReplyWatch.ts`) the conversations of each account that wrote from such a sequence are listed, and those of watched people that moved are read. A reply ends the enrollment, goes on the timeline and is told to the owner once, with the same alert as a Smartlead or Lemlist reply (so only if the lead list alerts on `email.received`, the default). People are watched for 30 days after we last wrote. Read-only on LinkedIn. Off without a deploy: `PUT /api/settings/linkedin_reply_watch_mode` with `off`; a typo or a failed read is also off, and the check before each step still works.

Test **R** = `eng3261linkedInReplyWatch`.

| Case | What happens | Test |
|---|---|---|
| A reply after the last step, or after the sequence was archived | Told; the enrollment is left as it is | R: "a reply after the sequence ended" |
| Several messages; one person in two sequences; two instances; a restart | One alert per person and day | R: "several messages", "over several runs" |
| One person in two customers' accounts | Each owner is told of their own conversation | R: "two customers' accounts" |
| The alert or a table write fails | The next run finishes the work | R: "an alert that fails", "fails once" |
| One account fails, hangs or is signed out | The others go on | R: "one account that fails", "the account is signed out" |
| The contact was deleted | Nobody to tell about; not looked at again | R: "the contact was deleted" |
| The owner chose not to stop at a LinkedIn reply | Not watched | R: "conversations are not read" |

### Left open

- **A lead whose profile is only in a custom field cannot be enrolled in a LinkedIn-only sequence.** The enrolment rule is shared with message sequences and decides the enrolment's identity; changing it touches existing sequences.
- **A reply within the second between the last check and the request** cannot be caught; the same is true of an email.
- **An owner who disconnects LinkedIn for good** has the later emails of people already written to held until they reconnect, or turn off "stop at a LinkedIn reply". An email after an unseen reply is worse than a late one.
- **Rollback:** older code reads a request step as a direct message: a person who is not connected is retried every 6 hours, a connected one would get the note as a message. Pause such sequences before rolling back.
- **Only a real account can show:** the exact error of a refused note, whether a note or an early reply appears as a conversation before acceptance, and whether `sender_id` has the form of the member id.
- **An alert is lost if the server dies between claiming it and sending it** (the alternative is sending it twice). The sequence has stopped and the reply is on the timeline by then.
- **The Premium flag is the one saved on the account.** If it is wrong, or cannot be read at that moment, the limit is taken as 200 and a longer note follows `onNoteRefused`.
