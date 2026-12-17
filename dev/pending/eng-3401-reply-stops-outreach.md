## ENG-3401: a person who replied is kept out of automated outreach (2026-12-18)

Design (written before the code).

Today a reply ends only the sequence it answered. Nothing on the contact says that they replied, so another running sequence, a later one or a direct send by an agent can still email them. A bare "stop" and "not interested" are only counted.

| What a real person replies to an outreach email | What happens |
|---|---|
| A clear request to stop, a bare "stop" included | Do not contact, as today |
| Clearly not interested, or "no thanks" | All automated outreach stops; only a person in the portal can bring them back |
| Anything else | All automated outreach stops; a person can bring them back on purpose |
| Out of office, automatic reply, bounce, list mail | Nothing changes |

Rules:

1. Stopping never depends on understanding the words. The wording only decides between the first three rows, and "not sure" is the third row.
2. Only a reply to OUTREACH counts: an email this platform sent in a sequence or as an agent's direct send. A reply in somebody's ordinary correspondence from the same mailbox never marks anyone.
3. The proofs of the opt-out reader apply unchanged: verified sender, a recipient of the email it answers, a personal mail.
4. The stop is found by address, for the whole organisation, so deleting and importing the person again does not lose it.
5. It covers: other running sequences, later enrolments (a form post too), bulk enrolments, agents' sends, scheduled runs. It does not cover: a person writing to them from the CRM, and an agent's generic email a person in the conversation directs (never to somebody "not interested").
6. If the stop cannot be read, the send waits or is refused; it does not go out on a guess.
7. An off / detect / mark setting like `reply_opt_out_mode`, shipped as detect: it counts what it would do and changes nothing.

Data: additive only (new kinds of item in an existing table, nothing changed or removed).

### As built (third round, after review)

**Nothing new goes to recipients.** After a Gmail send that is outreach, the id Gmail returned for it is recorded (`outreachStopStore.recordOutreachSent`). A reply counts only when the email it answers is one of those: the reader finds the mailbox's own Sent copy of the Message-ID the reply cites, and looks its Gmail id up. Outlook and Resend sends record nothing (see the open list). The record is written detached and bounded like the sent-message ledger: the send never waits for it, its own client has at most one retry and about two seconds, at most 32 are in flight (one more is dropped), and a failure is logged by error name and counted (`outreachRecordFailures()`), never thrown.

**What is outreach** (a reply to it can stop someone): a sequence step; `send_email_to_lead`; `send_email_from_sender` when a recipient is a CRM lead of this owner (when that lookup fails it is recorded: that only lets a reply stop someone). The generic `email` tool and `POST /api/emma/email` (MCP `send_email`) are never recorded. There is no `purpose` argument any more.

**Only the email actually answered counts.** That is the reply's `In-Reply-To` id, or, when it has none, the last id of `References` (`gmailOptOutSweep.answeredMessageId`, also used by `dripNativeMailCheck`).

**Where it is kept.** Two kinds of small item in the existing table `AW-SmartleadPushRuns` (TTL attribute `ttl`, point-in-time recovery, nothing scans it), sort key `OUTREACH`, none of the attributes its indexes use:

| Partition key | What | Kept |
|---|---|---|
| `outreach-sent#<mailbox>#<gmail id>` (parts percent-encoded) | an outreach send (`sentAt`, `userId`) | TTL 90 days; older ones ignored when read |
| `outreach-stop#<sha256(scope, address)>` | the stop: `scope`, `at`, `stopKind` (replied / not_interested), `replyId`, `rev`, and `resumedAt` / `resumedBy` / `seenAt` once a person brought them back. No address is stored | no TTL |

`<scope>` is `org:<orgId>`, or `user:<userId>` when the account has no organisation. The address is trimmed and lower-cased in full (`stopAddress`, not only A-Z) on every write and every read.

**Scopes.** A reply is written to the scope of the user whose outreach it answered (the organisation when there is one). Reads cover the organisation's scope and each user's own: a stop written before somebody joined an organisation still holds for them. Where several scopes hold a stop for one address, one whole row decides ("not interested" first, then the later reply), never a mix of two rows.

**Bringing back** (`POST /api/crm/lists/:listId/leads/:leadId/resume-outreach`): a signed-in person with edit rights on the lead's list. An agent or API key gets 403 `person_only`. Every row read for them is lifted (organisation and own scopes), each only while `rev` is what was read (a reply recorded in between wins: 503 `not_resumed`). The row keeps `seenAt`, the time of the reply the person saw. A reply no later than that never changes the row again, also once a later reply stopped them again; any later reply stops them again, even one that arrived before they clicked and was read after.

**Agents.**

| Send | Recorded as outreach | Somebody who replied | Somebody "not interested" |
|---|---|---|---|
| `send_email_to_lead` | always | refused | refused |
| `send_email_from_sender` | when a recipient is our lead | refused | refused |
| `email` tool, a turn a person started in the app | never | sent; the send's ledger record carries `directedToStopped` and a log line counts it (no address) | refused |
| `email` tool in a schedule, an unattended run, a run of unknown attendance (Slack, chatbot), an MCP call, a share-link visitor's turn | never | refused | refused |
| `POST /api/emma/email` (API, MCP) | never | refused | refused |
| LinkedIn invite / message / InMail | | refused (lead by list_id + lead_id, or found by profile URL; by provider id alone: refused while the setting stops anybody) | refused |

"A turn a person started in the app" is `personTurnMarker`: set where `/generate` claims the session, true for a person's own login and false for an MCP self-call (`_svc` token); kept for that turn's continuations; unknown sessions (another instance, a restart) count as not a person. Refusal texts name no other tool or way to reach them.

**Enforced in** (setting `mark`): the sequence worker before every step (exit reason `replied`), whatever started the enrolment; enrolment, bulk too (`skippedReplied`, `skippedNotInterested`, `skippedNote`); the agent sends above (409 `replied`, 503 `replied_unverified`); Smartlead and Lemlist pushes (skip reason `replied`); the portal's group email (preview `repliedCount`, send `skippedReplied`; preview, prepare and send answer 503 `replied_unverified` when it cannot check); the Smartlead preview (503 `replied_unverified`); the forwarding webhook's auto-send of an AI draft (`skipped_replied`, `skipped_replied_unverified`); `completionRouting` (no caller yet). Not enforced: the one-off send a person makes from the CRM.

**Forms do not bring anybody back.** A post to the forwarding webhook (landers and emma-forms post there too) proves nothing about who sent it, so it neither exempts an enrolment nor the auto-send from a stop.

**A request to stop whose do-not-contact cannot be written** (after three tries): with `reply_stops_outreach_mode` at mark, a "not interested" stop is recorded instead (if that fails too the step waits and the reply is read again); otherwise the enrollment exits `unsubscribed` exactly as before.

**Setting:** `reply_stops_outreach_mode` = off | detect | mark (PUT /api/settings/reply_stops_outreach_mode, admin). Not set = detect. A typo = off. Read once a minute per process; a failed read is not kept and counts as unknown: nobody new is stopped, somebody already stopped is still kept out.

**Counting before the switch:** `npx ts-node --transpile-only src/scripts/count-reply-stop-exposure.ts --tables prod` (read-only, counts only): sequences a reply does not end today, by status; email sends of the last 30 days by adapter (`sendAsSender:resend` and `sendAsSender:outlook` size the open item 1 below).

### Before and after

"Ends" = the sequence that was answered ends, if it is set to end on a reply.

| Input | Before (and now in off or detect) | Mark |
|---|---|---|
| Clear request to stop | Do not contact (when `reply_opt_out_mode` is mark) | Same; if that cannot be written, kept out as "not interested" |
| Bare "stop" | Ends | Do not contact (when `reply_opt_out_mode` is mark; otherwise kept out as "not interested") |
| "Not interested", "no thanks" | Ends | Ends; kept out everywhere; only a person brings back |
| Anything else from the person | Ends | Ends; kept out everywhere; a person can bring back |
| Reply to a hand-written email, a group email, or an email sent before this shipped | Nothing | Nothing |
| Reply to a hand-written email in a thread that began with outreach | Nothing | Nothing |
| Automatic reply, bounce, receipt, list mail | Nothing | Nothing |
| Reply from an address the email was not sent to | Ends | Ends; nobody is stopped |
| `send_email_to_lead`, `send_email_from_sender` to a stopped person | Sent | Refused |
| Generic `email` tool to somebody who replied, a person directing | Sent | Sent, counted on the ledger record |
| Generic `email` tool otherwise, `POST /api/emma/email` | Sent | Refused |
| LinkedIn agent send to a CRM lead named by list_id + lead_id | Sent, also to do-not-contact | Refused to do-not-contact (any setting) and to a stopped person |
| LinkedIn agent send by profile URL only | Sent | off / detect: as before, nothing read. Mark: the lead is looked up; refused if do-not-contact or stopped |
| LinkedIn agent send by provider id only | Sent | off / detect: as before. Mark: refused (cannot be checked) |
| Forwarding webhook auto-send of an AI draft | Sent | Not sent to a stopped person (`skipped_replied`) |
| Smartlead / Lemlist push | Pushed | Left out, reason `replied` |
| Group email | Sent | Left out, counted; 503 if it cannot check |
| A form post for somebody stopped | Enrolled | Not enrolled; a person brings them back |

In off and detect, what is new: Gmail outreach sends are recorded (one detached write each), the generic email tool and the email API add an `AW-SentMessages` ledger record, the LinkedIn tool refuses do-not-contact leads named by list_id + lead_id, and the reply reader marks a window cut by the listing cap as not complete. Nobody is kept out, and the stop store is not read.

### Edge cases

Test files: A `services/__tests__/outreachStop.test.ts`, S `services/__tests__/outreachStopStore.test.ts`, B `gmailOptOutSweep.test.ts`, C `optOutReply.test.ts`, D `dripSequenceWorker.nativeReply.test.ts`, E `gmailBounceMonitorCron.test.ts`, F `dripSequenceDb.repliedSkipped.test.ts`, G `crm.resumeOutreachRoute.test.ts`, H `emma/emailTool.test.ts`, J `emmaApi.readEmailOwnMailbox.test.ts`, I `crmDb.outreachStop.test.ts`, K `crm.groupEmail.test.ts`, L `lemlistPush.test.ts`, M `smartleadEligibility.test.ts`, `smartleadPushEngine.test.ts`, `smartleadPushPreview.test.ts`, N `emma/impl/__tests__/linkedin.leadRefusal.test.ts`, O `outreachGate.test.ts`, P `agentModeService.crmTools.test.ts`, Q `gmailService.deliveryFailures.test.ts`, R `replyOptOutMode.test.ts`, U `dripSequenceRouting.test.ts`, V `webhooks.leadForwarding.test.ts`, W `smartleadPushService.test.ts`.

| Case | What happens (setting on mark) | Test |
|---|---|---|
| **Which email was answered** | | |
| In-Reply-To names a hand-written email, References holds older outreach | Not outreach: nobody stopped | B "only the email actually answered counts"; D "one that only cites ours further back" |
| No In-Reply-To | The last References id is the email answered | B "no In-Reply-To" |
| Outreach email sent to somebody else | Nobody stopped | B "an outreach email sent to somebody else" |
| Whether it was outreach cannot be read | The reply is read again next run | B "whether the email was outreach cannot be read" |
| Outreach send record cannot be written, or storage hangs | The send never waits; the email counts as sent; a reply to it stops nobody (logged by error name, counted) | D "a send whose record cannot be written"; Q "the send never waits for the record"; S "the record is detached" |
| More than 32 records in flight | One more is dropped and counted, not queued | S "at most 32 records at once" |
| Sent before this shipped | Not recorded: a reply stops nobody (the running sequence still ends) | B "ordinary correspondence" |
| Nothing added to the message | Byte for byte the same as before | Q "an outreach send is recorded"; D "recorded as outreach by the id Gmail gave it" |
| **Who** | | |
| Colleague, assistant, alias or plus address, forwarded stranger, forged sender | Nobody is stopped | B "%s stops nobody"; D "a forged sender, a colleague..." |
| Shared inbox (info@) | The address is stopped for the whole organisation | A "one row for the organisation and address" |
| Several lists, other letter case, a teammate's lists | One row covers them all; another customer's never | A "one row for the organisation and address", "a teammate's sequence is stopped too" |
| Letters outside A-Z (Å) | Lower-cased the same way on write and read | S "letters outside A-Z" |
| Not one plain address | Not a stop address: never written or looked up | S "only one plain address is a stop address" |
| A stop written before the user joined an organisation | Still holds for them (their own scope is read too); not for the rest of the organisation | A "a member is kept out by a stop written in their own scope"; S "a member reads both" |
| Two scopes hold a stop for one address | One whole row decides: "not interested" first, then the later reply | S "one whole row when two scopes hold one" |
| What is stored | A hash of scope and address as the key, no address, no expiry | S "a stop row holds no address" |
| Address changed on the contact | Judged by the new address: the old stop does not follow (open) | A "a lead whose address was changed" |
| LinkedIn-only lead | No address: not checked | A "a lead whose address was changed ... a LinkedIn-only lead" |
| **What** | | |
| Empty, signature only, quoted text, attachment, emoji, question, "ask me in March" | Kept out, can be brought back | B "%s stops automated outreach"; C |
| "No thanks" | Kept out, only a person brings back | B, same table |
| Replies that disagree | "Not interested" is never softened by another reply; only a person brings them back. The time kept is the latest | S "\"not interested\" is never softened" |
| **Machines** | Out of office, ticket system, receipt, bounce, list mail, calendar, spam folder: nothing | B "%s stops nobody" |
| **When** | | |
| Reply there before the sent email can be found | Looked at again | B "a reply that is there before the sent email can be found" |
| Reply during a send | The next step reads the stop first | D "a reply to other outreach ends this sequence before its first email" |
| Reader down | Read back to the last complete reading, three days at most | E |
| **Our side** | | |
| Deleted and imported again, or never in the CRM | Still stopped | A "deleted and imported again, or never a lead row at all" |
| Display copy cannot be written | The stop holds; the copy is best effort | A "a display copy that cannot be written" |
| Stop cannot be written | Reported failed; the reply is read again | A "the stop itself cannot be written"; D "a stop that cannot be written" |
| Two instances record the same reply | One change | S "the same reply again changes nothing", "two instances recording at once" |
| Stop cannot be read before a step | The step waits 30 minutes | D "when the stop cannot be read" |
| Stop cannot be read on a direct send | 503 `replied_unverified` | J "refuses with its own code"; O "a check that fails refuses too" |
| Stop cannot be read at enrolment | Enrolled; the worker checks before each send | A "enrolling many" |
| Stop cannot be read for a push | Smartlead: batch retried; Lemlist preview 503, start stops `read_failed` | M "when who replied cannot be read"; L "preview: when who replied cannot be checked", "a check that fails stops the push" |
| Stop cannot be read for a group email | 503 `replied_unverified` on preview, prepare and send, nothing sent | K "send: when who replied cannot be checked", "%s: when who replied cannot be checked" |
| Stop cannot be read for a Smartlead preview | 503 `replied_unverified` | M preview "a failed lookup fails the preview"; W "who replied to earlier outreach cannot be read" |
| Stop cannot be read for the webhook auto-send | Not sent, `skipped_replied_unverified` | V "skips auto-send for somebody who replied" |
| Stop cannot be read for LinkedIn | Refused; in off / detect the refusal speaks only of do-not-contact | A "a read that fails refuses" |
| Stop cannot be read for the contact page | No notice shown | A "on the contact" |
| Many enrolments | One batch read; 244 keys = 3 calls | A "enrolling many"; S "one batch read per 100 addresses" |
| Unprocessed batch keys | Retried, then it fails | S "keys DynamoDB leaves unprocessed" |
| No BatchGetItem permission | Falls back to one read per key | S "where the role may not batch-read" |
| `#` or odd characters in an address | Encoded in the key | S "an address with a # in it" |
| Unreadable stored value | Treated as an active "not interested" stop | S "a stored value that cannot be read" |
| Setting off or detect | Nobody kept out, nothing read | A "setting %s"; D "exactly as before" |
| Setting unreadable | Somebody stopped is still kept out, nobody new | A "setting unreadable" |
| Setting read once a minute | A change takes up to a minute | R "a value read is kept a minute" |
| Do-not-contact cannot be written | Stop setting mark: kept out as "not interested"; both fail: waits and reads again. Otherwise exits `unsubscribed` as before, nothing written | D "a request to stop whose do-not-contact cannot be written", "mark, replies stop outreach: a do-not-contact write that keeps failing", "mark, replies stop outreach %s" |
| The reader's listing cut short (message cap, or page cap with pages left) | The window is not complete: read again next run | B "a listing the mailbox cut short", "more mail than one run reads is not complete"; Q "says when the window was not read to its end" |
| **Agents** | | |
| `send_email_to_lead`, `send_email_from_sender` to a stopped person | Refused, attended or not; the text names no other way | P "never sent to somebody who replied" |
| What is recorded as outreach | Lead tool always; sender tool only to our lead (lookup fails: recorded); generic tool and API never | P "recorded as outreach ... only when the recipient is a lead of ours", "should send via Gmail"; H "never recorded as outreach"; J "a send here is never recorded as outreach" |
| Generic tool, a person directing, somebody who replied | Sent; counted on the ledger record and in a log line without the address | H "a person in the conversation directing it may write" |
| Generic tool in a schedule, a run of unknown attendance, an MCP turn, a share-link visitor's turn | Refused, "Nobody is directing this run" | H "refused in %s" |
| Generic tool, somebody "not interested" among the recipients | Refused, naming only them | H "never to somebody who said they are not interested"; O "policy directed" |
| Email API (MCP) | Always refused, a reply to their own message included | J "the API and MCP never write to somebody who replied" |
| A `purpose` argument (old clients) | Ignored | H, J |
| A send to one lead | Only that lead's own address is judged | O "a send to one lead asks only about its own address" |
| Refusal wording | One person, several, both kinds; never suggests another tool | O "reads right for one person, for several, and for both kinds", "is refused by default" |
| LinkedIn invite / message / InMail, lead named | Refused to do-not-contact and to a stopped person; reads not checked | A "refused for somebody who replied"; N |
| LinkedIn send by profile URL only | Lead looked up by the URL as given and in its canonical form; another customer's lead says nothing | A "no lead named: the lead is found by profile URL"; N "the profile URL is handed over" |
| LinkedIn send by provider id only | Mark: refused, asks for the profile URL or the lead; off / detect: as before | A "without a lead or a profile URL" |
| Ten or more rows share the profile | Refused as unverified (ours may be missing) | A "so many rows share the profile" |
| **Pushes and group email** | | |
| Smartlead push | Left out, `replied`, read again before each batch | M "somebody who replied"; engine "leaves out somebody who replied"; preview "leaves out and counts" |
| Lemlist push | Left out, `replied`; read again before each contact | L |
| Group email preview, prepare, send | Left out and counted the same in all three | K "people who replied to the customer's outreach" |
| Newsletter segment after a sequence | Not added | U |
| **Coming back** | | |
| A person brings them back | For the whole organisation; who is recorded (a delegated admin as the admin) | G "a person brings them back"; A "for the whole organisation" |
| The old reply is read again (restart, catch-up) | Stays back | A "for the whole organisation"; S "after a person brings them back" |
| A reply they had not seen (arrived before the click, read after) | Stopped again | S "a reply the person had not seen stops them again" |
| Stopped again, then an old reply is read | The new stop is unchanged | S "stopped again after a bring-back" |
| A member's own older stop and the organisation's | Both lifted | A "a member's own older stop is lifted" |
| The stop cannot be read when bringing back | Failed, nothing lifted | A "the stop cannot be read: failed" |
| They reply after being brought back | Stopped again | A "they reply after being brought back" |
| A reply arrives while a person brings them back | The reply wins; the person is told | A "a reply recorded between the read and the write"; G "says so when they are still kept out"; S "a reply recorded between reading the stop and bringing them back wins" |
| An agent or API key tries | 403, with where a person can | G "an agent or an API key cannot" |
| No edit rights on the list | 403 | G "nor can somebody without edit rights" |
| A form post afterwards (anybody can post anybody's address) | Not enrolled, the sequence does not run, no auto-send; a person brings them back | A "however the enrollment came"; D "a form post afterwards does not bring them back"; F "an enrolment from a form post is held like any other"; V "skips auto-send for somebody who replied" |
| The contact page | Says why, from the address's stop, also on a row without a copy | G "says in plain words"; A "on the contact" |

### OPEN (decided to leave, or not knowable here)

1. **Not stopped, by design for now: replies to Resend outreach, replies to Outlook outreach, and people already inside Smartlead or Lemlist campaigns.** Only Gmail sends are recorded as outreach, and the reader reads Gmail only; a Smartlead or Lemlist campaign stops the person in that tool, not here. People stopped through Gmail are kept out of Outlook, Resend, Smartlead and Lemlist sends. The count script's per-adapter numbers size the first two.
2. **The portal must come first.** Before switching to mark the contact page needs the notice (`outreachStopNotice`) and a bring-back button, and the push and group-email screens need the `replied` reason, `repliedCount` and `skippedReplied`.
3. **New kinds of item in an existing table** (`AW-SmartleadPushRuns`). The repo rule asks for Harsha before merging data-plane work; flagged for the merge decision.
4. **BatchGetItem on that table is not proven** in production permissions; without it every key is read on its own (slower, same answer).
5. **Address changed on a contact:** the stop stays with the old address.
6. **A user who leaves an organisation** keeps their own scope's stops but no longer sees the organisation's.
7. **"A person directing" is per process:** a turn continued on another instance, or after a restart, counts as not directed (the generic email tool then refuses somebody who replied).
8. **LinkedIn lookup by profile URL** finds a lead only when its stored URL is one of the three forms tried (as given, canonical with and without the trailing slash).
9. **Enrolment while the stop cannot be read enrols**; the worker refuses before each send.
10. **An outreach send whose record fails** (logged, counted): a reply to it stops nobody.
11. **A form the person really sent does not bring them back**: a form post cannot be told from a forged one, so a person brings them back on the contact page.
12. **`completionRouting` has no caller**: the new argument takes effect when one is wired.
13. **Do-not-contact that could not be written** is not retried later; with the stop setting at mark the person is kept out as "not interested" and exits as `engagement`.
14. **Longer than three days** of nobody reading: those replies stop nobody.
15. **A sequence that ended for them does not start again** when they are brought back; people left out at enrolment can join after.
16. **Clearing do-not-contact does not lift a stop,** and the other way round.
17. **Two replies in the same second as the one a person saw** count as seen.
