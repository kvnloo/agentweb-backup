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
5. It covers: other running sequences, later enrolments, bulk enrolments, agents' direct sends, scheduled runs. It does not cover: answering that person in the same conversation, transactional mail, and a sequence started by the person's own later action (a form, a booking), unless they are do-not-contact.
6. If the stop cannot be read, the send waits or is refused; it does not go out on a guess.
7. An off / detect / mark setting like `reply_opt_out_mode`, shipped as detect: it counts what it would do and changes nothing.

Data: additive only (new kinds of item in an existing table, nothing changed or removed).

### As built (second round, after review)

**Nothing new goes to recipients.** The first round put an `X-Send-Ref` header on outreach emails; it is gone. Instead, after a Gmail send that is outreach, the id Gmail returned for it is recorded (`outreachStopStore.recordOutreachSent`). A reply counts only when the email it answers is one of those: the reader finds the mailbox's own Sent copy of the Message-ID the reply cites, and looks its Gmail id up. Outlook and Resend sends record nothing for now (see the open list).

**Only the email actually answered counts.** That is the reply's `In-Reply-To` id, or, when it has none, the last id of `References`. Older ids of the conversation are never walked: a reply to a hand-written email in a thread that began with outreach stops nobody (`gmailOptOutSweep.answeredMessageId`, also used by `dripNativeMailCheck` when it decides about a stop).

**Where it is kept.** Three kinds of small item in the existing table `AW-SmartleadPushRuns` (it has a TTL attribute `ttl`, point-in-time recovery, and nothing scans it), sort key `OUTREACH`, key parts percent-encoded, none of the attributes its indexes use:

| Partition key | What | Kept |
|---|---|---|
| `outreach-sent#<mailbox>#<gmail id>` | an outreach send (`sentAt`, `userId`, `purpose`) | TTL 90 days; older ones ignored when read |
| `outreach-stop#<scope>#<address>` | the stop: `at`, `stopKind` (replied / not_interested), `replyId`, `rev`, and `resumedAt` / `resumedBy` once a person brought them back | no TTL |
| `outreach-answered#<mailbox>#<message id>` | an agent already answered this message of a stopped person | TTL 400 days |

`<scope>` is `org:<orgId>`, or `user:<userId>` when the account has no organisation. The table was chosen over `AW-SequenceEnrollments` (the reviewer's example) because that one has no TTL and the drip worker scans it every pass.

**The stop is per address and is the source of truth.** One row per scope and lower-cased address. Every check before a step is one read; an enrolment reads all its addresses in one batch (100 keys a call, unprocessed keys retried, then it fails). It survives deleting and importing the contact again, and covers people an agent emailed who are not in the CRM. `outreachStop` on the lead rows is still written, best effort, for display only; nothing decides on it.

**Bringing back** (`POST /api/crm/lists/:listId/leads/:leadId/resume-outreach`): a signed-in person with edit rights on the lead's list, for the whole organisation. An agent or API key gets 403 `person_only`. The row is not deleted: it gets `resumedAt` / `resumedBy`, written only while `rev` is what was read, so a reply recorded in between wins and the person is told they are still kept out (503 `not_resumed`). Deleting would let the three-day catch-up read the old reply again and stop them again. A reply older than `resumedAt` changes nothing; a newer one stops them again, with its own kind.

**What an agent's email is.** The `email` tool, `send_email_to_lead`, `send_email_from_sender` and `POST /api/emma/email` (MCP `send_email`) take `purpose`: `outreach` (the default) or `transactional`; anything else is refused. Outreach is checked against the stops and, from a Gmail mailbox, recorded. Transactional is neither, and is still refused to do-not-contact and still goes through email validation. The purpose is kept on the send's record in `AW-SentMessages` and returned in the tool result.

**An agent answering a stopped person.** Only in the in-product `email` tool, only with a person present (not a scheduled run, work plan or loop), never when they said they are not interested, only to the verified author of the message answered, only that message when it is the reply that stopped them or arrived after the stop, and only once per message (claimed right before the send, released if the send throws). `POST /api/emma/email` never makes this exception: it cannot tell whether a person is present.

**Enforced in** (setting `mark`): the sequence worker before every step (exit reason `replied`); enrolment, bulk too (left out and counted: `skippedReplied`, `skippedNotInterested`, `skippedNote`); the agent email tools above (409 `replied`, 503 `replied_unverified`); the LinkedIn agent tool's invite, message and InMail to a CRM lead (also refuses do-not-contact now); Smartlead and Lemlist pushes (skip reason `replied`, read again right before each batch or contact); the portal's group email (preview `repliedCount`, send `skippedReplied`, 503 when it cannot check); the routing of a finished sequence to a newsletter segment (`completionRouting`, which has no caller yet). Not enforced: the one-off send a person makes from the CRM.

**Inbound.** Only a lead the forwarding webhook created is enrolled as the person's own action; one it merely updated is not.

**A request to stop whose do-not-contact cannot be written** (after three tries) now records a "not interested" stop instead of reporting success; if that fails too the step waits and the reply is read again.

**Setting:** `reply_stops_outreach_mode` = off | detect | mark (PUT /api/settings/reply_stops_outreach_mode, admin). Not set = detect. A typo = off. Read once a minute per process (a change takes up to a minute); a failed read is not kept and counts as unknown: nobody new is stopped, somebody already stopped is still kept out.

**Counting before the switch:** `npx ts-node --transpile-only src/scripts/count-reply-stop-exposure.ts --tables prod` (read-only, counts only): sequences a reply does not end today, by status; email sends of the last 30 days by adapter, with and without a purpose.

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
| Agent email, no purpose given | Sent | Outreach: refused to a stopped person (with the reply exception above); recorded |
| Agent email, `transactional` | (no such argument) | Sent unless do-not-contact or undeliverable; not recorded |
| Agent email, other purpose | (no such argument) | Refused, 400 `purpose_invalid` |
| LinkedIn agent send to a CRM lead | Sent, also to do-not-contact | Refused to do-not-contact (any setting) and to a stopped person |
| Smartlead / Lemlist push | Pushed | Left out, reason `replied` |
| Group email | Sent | Left out, counted; 503 if it cannot check |
| Lead updated (not created) by the forwarding webhook | Enrolled as the person's own action | Enrolled as cold: a stop holds |

In off and detect, what is new: Gmail outreach sends are recorded (one write each), the purpose argument is checked, the LinkedIn tool refuses do-not-contact leads, and the forwarding webhook enrols an updated lead as cold. Nobody is kept out.

### Edge cases

Test files: A `services/__tests__/outreachStop.test.ts`, S `services/__tests__/outreachStopStore.test.ts`, B `gmailOptOutSweep.test.ts`, C `optOutReply.test.ts`, D `dripSequenceWorker.nativeReply.test.ts`, E `gmailBounceMonitorCron.test.ts`, F `dripSequenceDb.repliedSkipped.test.ts`, G `crm.resumeOutreachRoute.test.ts`, H `emma/emailTool.test.ts`, J `emmaApi.readEmailOwnMailbox.test.ts`, I `crmDb.outreachStop.test.ts`, K `crm.groupEmail.test.ts`, L `lemlistPush.test.ts`, M `smartleadEligibility.test.ts`, `smartleadPushEngine.test.ts`, `smartleadPushPreview.test.ts`, N `emma/impl/__tests__/linkedin.leadRefusal.test.ts`, O `outreachGate.test.ts`, P `agentModeService.crmTools.test.ts`, Q `gmailService.deliveryFailures.test.ts`, R `replyOptOutMode.test.ts`, T `webhooks.autoEnrollChannelAware.test.ts`, U `dripSequenceRouting.test.ts`.

| Case | What happens (setting on mark) | Test |
|---|---|---|
| **Which email was answered** | | |
| In-Reply-To names a hand-written email, References holds older outreach | Not outreach: nobody stopped | B "only the email actually answered counts"; D "one that only cites ours further back" |
| No In-Reply-To | The last References id is the email answered | B "no In-Reply-To" |
| Outreach email sent to somebody else | Nobody stopped | B "an outreach email sent to somebody else" |
| Whether it was outreach cannot be read | The reply is read again next run | B "whether the email was outreach cannot be read" |
| Outreach send record cannot be written | The email still counts as sent; a reply to it stops nobody (logged) | D "a send whose record cannot be written"; Q "a record that fails" |
| Sent before this shipped | Not recorded: a reply stops nobody (the running sequence still ends) | B "ordinary correspondence" |
| Nothing added to the message | Byte for byte the same as before | Q "an outreach send is recorded"; D "recorded as outreach by the id Gmail gave it" |
| **Who** | | |
| Colleague, assistant, alias or plus address, forwarded stranger, forged sender | Nobody is stopped | B "%s stops nobody"; D "a forged sender, a colleague..." |
| Shared inbox (info@) | The address is stopped for the whole organisation | A "one row for the organisation and address" |
| Several lists, other letter case, a teammate's lists | One row covers them all; another customer's never | A "one row for the organisation and address", "a teammate's sequence is stopped too" |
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
| Stop cannot be read for a group email | 503, nothing sent | K "send: when who replied cannot be checked" |
| Stop cannot be read for LinkedIn | Refused | A "a read that fails refuses" |
| Stop cannot be read for the contact page | No notice shown | A "on the contact" |
| Many enrolments | One batch read; 244 keys = 3 calls | A "enrolling many"; S "one batch read per 100 addresses" |
| Unprocessed batch keys | Retried, then it fails | S "keys DynamoDB leaves unprocessed" |
| No BatchGetItem permission | Falls back to one read per key | S "where the role may not batch-read" |
| `#` or odd characters in an address | Encoded in the key | S "an address with a # in it" |
| Unreadable stored value | Treated as an active "not interested" stop | S "a stored value that cannot be read" |
| Setting off or detect | Nobody kept out, nothing read | A "setting %s"; D "exactly as before" |
| Setting unreadable | Somebody stopped is still kept out, nobody new | A "setting unreadable" |
| Setting read once a minute | A change takes up to a minute | R "a value read is kept a minute" |
| Do-not-contact cannot be written | Kept out as "not interested"; both fail: waits and reads again | D "a request to stop whose do-not-contact cannot be written", "a do-not-contact write that keeps failing" |
| **Agents** | | |
| Default purpose | Outreach: checked and recorded | H "outreach is the default"; J; P "ENG-3401: outreach by default" |
| Transactional | Not checked against stops, not recorded; still refused to do-not-contact | H "transactional"; J; O "transactional is not checked"; P |
| Other purpose | Refused, nothing sent | H "any other purpose"; J; P |
| Answer the reply that stopped them, or a later message, with a person present | Allowed once | A "the reply that stopped them, or a later message" |
| Answer in an unattended run, an older message, a message by somebody else, an unverified or unreadable one | Refused | A "refused %s" |
| Answer after "not interested" | Refused | A "refused when they said they are not interested" |
| Another stopped person among the recipients | Refused | A "refused when somebody else stopped is also a recipient" |
| Second answer to the same message | Refused, `already_answered` | H "a message an agent already answered" |
| Send fails after the claim | The claim is released | H "a send that fails frees the message again" |
| Email API (MCP) | Never makes the exception | J "never makes the exception" |
| A send to one lead | Only that lead's own address is judged | O "a send to one lead asks only about its own address" |
| LinkedIn invite / message / InMail to a lead | Refused to do-not-contact and to a stopped person; reads not checked | A "LinkedIn sends to a lead"; N |
| **Pushes and group email** | | |
| Smartlead push | Left out, `replied`, read again before each batch | M "somebody who replied"; engine "leaves out somebody who replied"; preview "leaves out and counts" |
| Lemlist push | Left out, `replied`; read again before each contact | L |
| Group email preview, prepare, send | Left out and counted the same in all three | K "people who replied to the customer's outreach" |
| Newsletter segment after a sequence | Not added | U |
| **Coming back** | | |
| A person brings them back | For the whole organisation; who is recorded (a delegated admin as the admin) | G "a person brings them back"; A "for the whole organisation" |
| The old reply is read again (restart, catch-up) | Stays back | A "for the whole organisation"; S "after a person brings them back" |
| They reply after being brought back | Stopped again | A "they reply after being brought back" |
| A reply arrives while a person brings them back | The reply wins; the person is told | A "a reply recorded between the read and the write"; G "says so when they are still kept out"; S "a reply recorded between reading the stop and bringing them back wins" |
| An agent or API key tries | 403, with where a person can | G "an agent or an API key cannot" |
| No edit rights on the list | 403 | G "nor can somebody without edit rights" |
| They send a form afterwards | That form's sequence runs; not if do-not-contact | A "a form they fill in afterwards"; D "a form they sent afterwards" |
| A lead the webhook only updated | Not the person's own action: the stop holds | T |
| The contact page | Says why, from the address's stop, also on a row without a copy | G "says in plain words"; A "on the contact" |

### OPEN (decided to leave, or not knowable here)

1. **Outlook records nothing.** Replies to Outlook outreach stop nobody (the answered sequence still ends as today). People stopped through Gmail are kept out of Outlook and Resend sends too.
2. **The portal must come first.** Before switching to mark the contact page needs the notice (`outreachStopNotice`) and a bring-back button, and the push and group-email screens need the `replied` reason, `repliedCount` and `skippedReplied`.
3. **New kinds of item in an existing table** (`AW-SmartleadPushRuns`). The repo rule asks for Harsha before merging data-plane work; flagged for the merge decision.
4. **BatchGetItem on that table is not proven** in production permissions; without it every key is read on its own (slower, same answer).
5. **Address changed on a contact:** the stop stays with the old address.
6. **A user who joins or leaves an organisation** changes scope: stops recorded under the old scope are not seen.
7. **`POST /api/emma/email` never grants the answer exception**: the route cannot tell whether a person is present (`context.unattended` is never set for MCP).
8. **LinkedIn sends without `list_id` and `lead_id`** are not checked: there is no address.
9. **Enrolment while the stop cannot be read enrols**; the worker refuses before each send.
10. **An outreach send whose record fails** (logged): a reply to it stops nobody.
11. **A claim released after an ambiguous send failure**: if the provider sent and then threw, a second answer is possible.
12. **`completionRouting` has no caller**: the new argument takes effect when one is wired.
13. **Do-not-contact that could not be written** is not retried later; the person is kept out as "not interested" and exits as `engagement`.
14. **Longer than three days** of nobody reading: those replies stop nobody.
15. **A sequence that ended for them does not start again** when they are brought back; people left out at enrolment can join after.
16. **Clearing do-not-contact does not lift a stop,** and the other way round.
17. **Agent emails without a purpose before this change** cannot be counted: the in-product `email` tool and the email API did not record sends before, and `sendAsSender:*` records mix people and agents. The count script says so.
