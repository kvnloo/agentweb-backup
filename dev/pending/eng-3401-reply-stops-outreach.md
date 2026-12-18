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
5. It covers: other running sequences, later enrolments (a form post too), bulk enrolments, agents' sends, scheduled runs. It does not cover: a person writing to them from the CRM. An agent never writes to them, whoever is in the conversation (fourth round: whether a person is directing cannot be known where tools run).

**Stated plainly (decision open with the owner before mark):** with the setting at mark, the generic `email` tool and the email API (MCP `send_email`) refuse somebody who replied even when the user is in the chat and asks for it in so many words. The agent tells the user that a person must bring them back on the contact page first. Nothing in the code tells a person's own turn from an unattended one where tools run, so there is no exception for it.
6. If the stop cannot be read, the send waits or is refused; it does not go out on a guess.
7. An off / detect / mark setting like `reply_opt_out_mode`, shipped as detect: it counts what it would do and changes nothing.

Data: additive only (new kinds of item in an existing table, nothing changed or removed).

### As built (ninth round, after review; rebased onto main with #4563)

**Nothing new goes to recipients.** After a Gmail send that is outreach, the id Gmail returned for it is recorded with keyed digests of the LEAD addresses it went to (`outreachStopStore.recordOutreachSent`, attribute `recipients`, at most 50): the step's recipient, `send_email_to_lead`'s lead, `send_email_from_sender`'s recipients that are our leads. Cc and Bcc are never leads, so a colleague on Cc who replies to all stops nobody. A reply counts only when the email it answers is one of those AND its sender is one of the recorded leads: the reader finds the mailbox's own Sent copy of the Message-ID the reply cites, and looks its Gmail id up. Outlook and Resend sends record nothing (see the open list). The record is written detached and bounded like the sent-message ledger: the send never waits for it, its own client has at most one retry and about two seconds, at most 32 are in flight (one more is dropped), and a failure is logged by error name and counted (`outreachRecordFailures()`), never thrown.

**What is outreach** (a reply to it can stop someone): a sequence step; `send_email_to_lead`; `send_email_from_sender` from a Gmail sender when a recipient is a CRM lead of this owner, recorded for those recipients only (other senders: no lead lookup at all, since only Gmail sends are recorded) (the lookup starts before the do-not-contact and outreach checks and runs alongside them, so it adds about no wait; its 1.5 seconds count from when those checks are done, so slow checks never use them up; when it fails, or is not done 1.5 seconds after the checks, the send goes on and every `to` address is recorded: that only lets a reply stop someone). The generic `email` tool and `POST /api/emma/email` (MCP `send_email`) are never recorded. There is no `purpose` argument any more.

**Only the email actually answered counts.** That is the reply's `In-Reply-To` id, or, when it has none, the last id of `References` (`gmailOptOutSweep.answeredMessageId`, also used by `dripNativeMailCheck`).

**Where it is kept.** Two kinds of small item in the existing table `AW-SmartleadPushRuns` (TTL attribute `ttl`, point-in-time recovery, nothing scans it), sort key `OUTREACH`, none of the attributes its indexes use:

| Partition key | What | Kept |
|---|---|---|
| `outreach-sent#<mailbox>#<gmail id>` (parts percent-encoded) | an outreach send (`sentAt`, `userId`, `recipients`: digests of the lead addresses) | TTL 90 days; older ones ignored when read |
| `outreach-stop#<sha256("aw-outreach-stop:v1\0" scope "\0" address)>` | the stop: `scope`, `at`, `stopKind` (replied / not_interested), `replyId`, `rev`, and `resumedAt` / `resumedBy` / `seenAt` once a person brought them back. No address is stored | no TTL |
| `outreach-scope#<sha256("aw-outreach-scope:v1\0" scope)>`, sort key the stop's partition key | lists a scope's stop rows, written before a new stop row, so they can be deleted with the account or organisation | no TTL |

The digests are plain versioned SHA-256 with a distinct prefix per kind (`aw-outreach-stop:v1`, `aw-outreach-scope:v1`, `aw-outreach-recipient:v1`, parts NUL-separated). They are deliberately NOT keyed by a server secret (the fourth round used `voice/keyedDigest` under the JWT secret): rotating that secret would make every stop unfindable and silently let the people it kept out be written to again. A keyed digest would protect nothing worth that: the table holds nothing `AW-Leads` does not already hold in clear (the addresses themselves). Stops never expire. Deleting an account (admin `DELETE /api/admin/users/:userId`) deletes its own scope's stop rows; deleting an organisation (`DELETE /api/org/:orgId`) deletes the organisation's. Both best effort, with an error log. Deleting an organisation's rows first drops, on that instance, every cached scope entry that writes to or reads the organisation (`forgetScope`), so no member's stale entry writes a new stop there; another instance's cache can still do so for up to a minute (that row is never read again: the person is not stopped by that reply).

**Decision for the owner: deleting an organisation un-stops everyone it had stopped.** Its members keep only their own scopes' stops (written before they joined, or while they had no organisation). Whoever replied to the organisation's outreach can then be enrolled and written to again by the former members. The alternative is to keep the organisation's rows and read them for its former members (it needs a record of who was a member). Not decided here.

`<scope>` is `org:<orgId>`, or `user:<userId>` when the account has no organisation. The address is trimmed and lower-cased in full (`stopAddress`, not only A-Z) on every write and every read.

**Scopes.** A reply is written to the scope of the user whose outreach it answered (the organisation when there is one). Reads cover the organisation's scope and each user's own: a stop written before somebody joined an organisation still holds for them. Whose scopes each check reads: enrolment and the sequence worker, the sequence owner's AND the lead's list owner's, the list owner always read from the list (enrolment judges each lead by its own list's owner, as the worker does); Smartlead and Lemlist pushes and the portal's group email, the pusher's or sender's and the list owner's; the forwarding webhook's auto-send and the hot-lead call, the list owner's (the auto-send and the call are the list owner's; no other user is involved); agent sends, the caller's and the owner's, plus the list owner of each lead found. So a stop written in the list owner's own scope before they joined an organisation keeps the lead out of a teammate's sequence and enrolment too. Where several scopes hold a stop for one address, one whole row decides ("not interested" first, then the later reply), never a mix of two rows.

**Bringing back** (`POST /api/crm/lists/:listId/leads/:leadId/resume-outreach`): a signed-in person with edit rights on the lead's list. An agent or API key gets 403 `person_only`. The organisation's row and the own-scope row of every current member of the organisation are lifted (any of them would keep the person out for somebody; the member list cannot be read: failed, nothing lifted), each only while `rev` is what was read (a reply recorded in between wins: 503 `not_resumed`). When the write loses because the row was lifted meanwhile (two people bring them back at the same moment), a consistent re-read of that scope shows no active stop and the call answers 200 `{resumed: 0}`; 503 only when a stop is still active after the attempt, or the re-read fails. The row keeps `seenAt`, the time of the reply the person saw. A reply no later than that never changes the row again, also once a later reply stopped them again; any later reply stops them again, even one that arrived before they clicked and was read after.

**Agents.**

| Send | Recorded as outreach | Somebody who replied | Somebody "not interested" |
|---|---|---|---|
| `send_email_to_lead` | always | refused | refused |
| `send_email_from_sender` | when a recipient is our lead | refused | refused |
| `email` tool, any run (a person's turn, a schedule, Slack, MCP, a share-link visitor) | never | refused | refused |
| `POST /api/emma/email` (API, MCP) | never | refused | refused |
| LinkedIn invite / message / InMail | | refused (see below) | refused |
| X direct message (`twitter_outreach` send_dm) | | refused when named by `lead_email` or list_id + lead_id; by handle alone not checked | refused |
| Automatic hot-lead phone call after a form post | | not rung (timeline `call.skipped`, reason `replied`; `replied_unverified` when it cannot be read) | not rung |

The refusal tells the agent to tell the user that only a person can bring them back, on their contact page; somebody not in the CRM yet is first added as a lead, then brought back on their contact page. It names no other tool or way to reach them. (The third round let a person in the app direct the generic tool; that marker was set in the HTTP process while tools run in a forked worker, so it never held. It is gone.)

**Whose a lead row is: always its list's owner.** A lead row's own `userId` is never trusted for ownership: until this round a client could set it (`POST /api/crm/lists/:listId/leads` passed the body to `crmDb.createLead`, which stores `leadData.userId` as given), and most rows have none anyway (`batchCreateLeads` never writes it). Every ENG-3401 check, and the do-not-contact guard's `ourLeadRowsFor` / `blockedRecipients` / `recipientTrust` (`contactGuard.isOurs`), reads the row's list and takes its owner. With #4563 the guard leaves other customers' rows out while it reads the address index (`crmDb.findAllLeadsByEmail` with a filter), so they never fill the 200-row cap. The filter reads the lists of each index page in one batch (`crmDb.getLeadListOwners`, 100 keys per request), and a list read once in a call is not read again (lookups running side by side share it); so a call makes one batch read per index page that brings a new list, not one per call. `blockedRecipients` looks only at do-not-contact rows (only their lists are read): in the do-not-contact check, unmarked rows of ours no longer fill the cap and refuse the send (the index read goes on past them, bounded by its 50 pages), and 200 or more marked rows of ours block. Validation trust is unchanged and still reads every row of ours: `recipientTrust` (used by `crmSendGuard.undeliverableRefusal` and `outreachReadiness.checkTrust`) still cannot read an address shared by 200 or more rows of ours, marked or not, so the send is refused (a CRM send answers 503 `email_validation_unverified`; an agent send's outreach check throws and nothing is sent). Kept on purpose: the verdict is built from every row's validation reading, so reading only some rows could pass an address one unread row says is undeliverable; it fails safe. `leadAddressVerdicts` (#4563: group email, sequence step, form auto-reply) reads once with the blocking rule and takes validation only from rows whose list is ours. A failed read refuses, as a failed lookup always did. For blocking only (`blockedRecipients`), a row whose list is gone or names no owner falls back to its own `userId` (counting it wrongly can only refuse a send). The create route and its bulk import now drop the server-owned keys (`utils/leadWriteGuard.SERVER_OWNED_CREATE_KEYS`): `userId`, `tenantId`, `leadId`, `failIfExists`, `suppressSideEffects`, `skipEmailDuplicateCheck`, `deferCreatedNotification`, `emailUniqueCreate`, `phoneUniqueCreate`, `phoneUniqueIdSeed`, `system` (call consent), `contactStatusUpdatedBy`, `contactStatusUpdatedAt`, `outreachStop`; the dropped key names are logged. Kept as before: contact status, its reason and note, `accountOwnerUserId`, attribution, sync metadata and every other customer field. Other create paths checked: the MCP add (refuses these keys by name, then calls the same route), the forwarding webhook, the public form route, Calendly, HubSpot and Attio webhooks and pulls, CSV import (column mapping) and Emma's `add_leads` all build the row from a fixed list of fields; none passes a client `userId`.

**LinkedIn, setting mark: judged by who it reaches.** The named lead (list_id + lead_id) AND every lead of ours found by the profile URL are checked for do-not-contact and for a stop. "Ours": the lists of all rows found are read in batches (`crmDb.getLeadListOwners`: BatchGetItem, 100 lists a call, list id and owner only, each list once per check), and a row counts only when its list's owner is the caller or an organisation member whose CRM the caller may read (`getReadableOrgMemberIds`, once per check). Other customers' rows are read past and never judged, so another customer's do-not-contact note never reaches an agent. Refused: no lead and no URL; a named lead without a URL (a provider id cannot be tied to that lead); a named lead that is missing or on a list the caller cannot use; any read error. The profile index (`LinkedinLookupIndex`, all customers) is read with a budget of 2,000 rows per URL form, in pages of 100; the query asks only for the attributes judged, which trims what comes back but not the read cost (a query is charged by the index items it reads). After 2,000 rows a one-row probe tells "exactly 2,000" (complete) from "more". Only when there are more is the send refused, with its own words (reason `replied_unverified`), and logged with a count (`linkedInReadBudgetSpent()`). Off and detect: the LinkedIn check is exactly as main before this work: nothing read, nothing refused, no new failure. (The do-not-contact guard, `contactGuard`, is not behind the setting: it reads list owners in every mode, in one batch per call, as main mostly did with one read per list.)

**A sequence's LinkedIn step** (setting mark) is checked the same way: the step's lead row first (a person whose own address is stopped ends as `replied` without any profile read), then every lead of ours on its profile URL, so a person stopped through another row's address is kept out even when this row has no address. The profile is the path segment after `/in/` of the normalised URL, as the LinkedIn service reads it, so a URL with extra path (`/in/jane-doe/overlay/contact-info/`, `/in/jane-doe/en`) is the same person and `https://www.linkedin.com/in/<id>` (with and without the trailing slash) is looked up too. A value with no such segment ("n/a", a bare `linkedin.com`, a company page) is nobody's profile: nothing is looked up, for the step and for an agent's LinkedIn send. The step's own address is read again in the scopes of the other rows' list owners (a stop may sit only there). A read error makes the step wait, as for any stop that cannot be read, and leaves the 72-hour count below as it is (it neither starts nor ends it). A profile that cannot be checked at all (more than the budget, or a URL longer than 500 characters) is remembered for that enrollment for 6 hours (a retry does not pay the budget again) and the step waits up to 72 hours on a streak of its own (`profileCheckDeferredSince` / `profileCheckDeferredAt`, same continuity rule as the mailbox's; each cause keeps its own streak: the mailbox's `mailDeferred*`, the profile's; the mailbox is checked first in a pass, so a profile streak ends the mailbox's, which was read; a mailbox streak leaves the profile's; a passing read error leaves the profile's and ends the mailbox's, which this pass read; a step done with, a held step or any other snooze ends them); after 72 hours the enrollment ends with exit reason `reply_check_unavailable` and `exitNote`: "Stopped: for three days in a row this person's LinkedIn profile could not be checked for replies to your earlier outreach (too many contacts share it, or its address is too long), so nothing more was sent from this sequence." (true whether or not earlier steps went out; it offers no re-enrol, since an exited enrollment keeps the lead out of this sequence: getExistingEnrollment ignores only `completed_no_sends`). The customer portal shows `exitNote` as written (draft portal PR #1369), and falls back to the same sentence without the cause. Do-not-contact on those other rows is not part of it (the step's own row is checked as before).

**Enforced in** (setting `mark`): the sequence worker before every step (exit reason `replied`), whatever started the enrolment; enrolment, bulk too (`skippedReplied`, `skippedNotInterested`, `skippedNote`); the agent sends above (409 `replied`, 503 `replied_unverified`); Smartlead and Lemlist pushes (skip reason `replied`; stops read in the pusher's scopes and the list owner's, at preview and at the run, like group email); the portal's group email (preview `repliedCount`, send `skippedReplied`; preview, prepare and send answer 503 `replied_unverified` when it cannot check); the Smartlead preview (503 `replied_unverified`); the forwarding webhook's auto-send of an AI draft (`skipped_replied`, `skipped_replied_unverified`); `completionRouting` (no caller yet). Not enforced: the one-off send a person makes from the CRM; a result endpoint's automatic delivery to the lead (`skipReview`, see the open list).

**Forms do not bring anybody back.** A post to the forwarding webhook (landers and emma-forms post there too) proves nothing about who sent it, so it neither exempts an enrolment nor the auto-send from a stop.

**A request to stop whose do-not-contact cannot be written** (after three tries): with `reply_stops_outreach_mode` at mark, a "not interested" stop is recorded instead (if that fails too the step waits and the reply is read again); otherwise the enrollment exits `unsubscribed` exactly as before.

**Setting:** `reply_stops_outreach_mode` = off | detect | mark (PUT /api/settings/reply_stops_outreach_mode, admin). Not set = detect. A typo = off. Read once a minute per process, one shared read at a time, given up after 1.5 seconds. A failed or slow read keeps the last good value: off stays off, detect stays detect; after mark it is unknown (nobody new is stopped, somebody already stopped is still kept out); never read yet = detect. The failure answer is kept 10 seconds. So a process that starts (a deploy, a restart) while the settings table cannot be read treats the setting as detect until it can: nobody is kept out by it in that window, even if the stored value is mark (failing closed there would hold every send of every customer on a settings outage).

**Reply reader, off and detect are exactly main.** In off and detect the reader reads Gmail and the store exactly as before this work: the email a reply answers is looked up only among the first five ids it cites (as main), and the "no sent email found yet, try again" flag is the same. Only mark looks up an answered email beyond those five. Detect still reads the outreach record for counting when the answered email was among the five (no Gmail read), so detect counts no reply whose answered email lies past the first five ids.

**A stop that cannot be written in the sequence worker's mailbox check** defers the step (it neither exits nor sends); the logs say the outreach store failed, not the mailbox, and it is counted (`nativeStopWriteFailures()`).

**A sending mailbox that cannot be read at all** (not connected, access revoked, short of read access, the provider down: `NativeMailCheckDeferredError.accountLevel`): the step is held with `heldReason: 'mailbox_unreadable'` and looked at again every 6 hours; nothing is sent, and the enrollment is never ended for it. The hold ends the 72-hour unreadable streaks (they count only a continuous run of unreadable checks, and this wait is not one), so a message that cannot be read once the mailbox is back starts its own streak from then. The portal shows the hold (customer portal PR #1369). The hold goes when the mailbox can be read again: a step sent, the enrollment ended, any other wait or error after the read, and also a passing failure of the reply check that follows the read (`snoozeEnrollment(..., 'keep')`, which keeps every other hold and the profile streak). `'keep'` also ends the mailbox streak (`mailDeferredSince` / `mailDeferredAt`): it comes only after this pass read the mailbox, so a message unreadable after it starts a streak of its own. Before, the streak survived the read, and an unreadable message within 6 hours went on counting from the old start, so a 70-hour streak, a good read, then one unreadable message could end the enrollment within the next couple of passes. **`heldAt` is the time the current reason began, for every hold:** the same reason again keeps it, a different earlier reason (a `sender_not_allowed` hold before a `mailbox_unreadable` one, or the other way round) starts it again (a write conditioned on `heldReason = :why`, then an unconditioned one that sets `heldAt = :now`). Before this, `heldAt` was `if_not_exists`, so a hold kept the time of an earlier hold for another reason.

**Reply reader order** (`gmailOptOutSweep`): the opt-out reading (do-not-contact) runs first and does not depend on the outreach lookup. The lookup runs after it in its own try; when it fails, with the stop setting at mark the reply is read again next run; otherwise it counts as not outreach. An absence notice known only by its text (body, quoted history left out) stops nobody, as one known by its subject. A reply with no readable time is skipped and logged, never stamped "now".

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
| Generic `email` tool to somebody who replied, any run; `POST /api/emma/email` | Sent | Refused |
| LinkedIn agent send to a CRM lead named by list_id + lead_id | Sent, also to do-not-contact | Off / detect: as before (sent). Mark: refused when the named lead or any lead with that profile URL is do-not-contact or stopped; refused when the named lead is missing, or has no URL |
| LinkedIn agent send by profile URL only | Sent | off / detect: as before, nothing read. Mark: the leads are looked up; refused if do-not-contact or stopped |
| LinkedIn agent send by provider id only | Sent | off / detect: as before. Mark: refused (cannot be checked) |
| X direct message to a lead named by email or list_id + lead_id | Sent | off / detect: as before. Mark: refused to a stopped person, or when the named lead is missing |
| Hot-lead phone call after a form post | Rung | off / detect: as before. Mark: not rung to a stopped person |
| Reply from a colleague on Cc of an outreach email | Ends | Ends; nobody is stopped |
| Forwarding webhook auto-send of an AI draft | Sent | Not sent to a stopped person (`skipped_replied`) |
| Smartlead / Lemlist push | Pushed | Left out, reason `replied` (the pusher's and the list owner's stops) |
| Work plan result auto-delivered to the lead (`skipReview`) | Sent | Sent (not covered, see the open list) |
| `send_email_from_sender` from a Resend or Outlook sender | Sent | Sent; not recorded as outreach and no lead lookup (only Gmail sends are recorded) |
| Group email | Sent | Left out, counted; 503 if it cannot check |
| A form post for somebody stopped | Enrolled | Not enrolled; a person brings them back |

In off and detect, what is new: Gmail outreach sends are recorded (one detached write each, also in off: a reply only counts when the email it answers was recorded at send time, so recording only from the switch to mark would leave every email sent before it unable to stop anybody), the generic email tool and the email API add an `AW-SentMessages` ledger record, and the reply reader marks a window cut by the listing cap as not complete. The LinkedIn and X tools behave exactly as before. The reply reader's outreach pass runs whenever the stop setting is detect or mark, even with `reply_opt_out_mode` off (it then only counts in detect; do-not-contact is still written only when `reply_opt_out_mode` is mark). In production `reply_opt_out_mode` is already mark (since 2026-12-18 02:02 IST), so the reply reader runs today either way. Nobody is kept out, and the stop store is not read.

### Edge cases

Test files: A `services/__tests__/outreachStop.test.ts`, S `services/__tests__/outreachStopStore.test.ts`, B `gmailOptOutSweep.test.ts`, C `optOutReply.test.ts`, D `dripSequenceWorker.nativeReply.test.ts`, E `gmailBounceMonitorCron.test.ts`, F `dripSequenceDb.repliedSkipped.test.ts`, G `crm.resumeOutreachRoute.test.ts`, H `emma/emailTool.test.ts`, J `emmaApi.readEmailOwnMailbox.test.ts`, I `crmDb.outreachStop.test.ts`, K `crm.groupEmail.test.ts`, L `lemlistPush.test.ts`, M `smartleadEligibility.test.ts`, `smartleadPushEngine.test.ts`, `smartleadPushPreview.test.ts`, N `emma/impl/__tests__/linkedin.leadRefusal.test.ts`, O `outreachGate.test.ts`, P `agentModeService.crmTools.test.ts`, Q `gmailService.deliveryFailures.test.ts`, R `replyOptOutMode.test.ts`, U `dripSequenceRouting.test.ts`, V `webhooks.leadForwarding.test.ts`, W `smartleadPushService.test.ts`.

| Case | What happens (setting on mark) | Test |
|---|---|---|
| **Which email was answered** | | |
| In-Reply-To names a hand-written email, References holds older outreach | Not outreach: nobody stopped | B "only the email actually answered counts"; D "one that only cites ours further back" |
| No In-Reply-To | The last References id is the email answered | B "no In-Reply-To" |
| Outreach email sent to somebody else | Nobody stopped | B "an outreach email sent to somebody else" |
| Whether it was outreach cannot be read | The reply is read again next run (stop setting mark); otherwise counted as not outreach. A request to stop is marked do-not-contact first either way | B "whether the email was outreach cannot be read", "a request to stop is marked do-not-contact first", "with the stop setting at detect" |
| A colleague on Cc replies to all | Not a recorded lead: nobody stopped | S "only a lead it went to counts"; Q "only the leads are recorded" |
| Absence notice known only by its body text | Nobody stopped; absence words only in quoted history do not count | B "an absence notice known only by its text", "absence words only in the quoted history" |
| A reply with no readable time | Skipped and logged (no address), never "now" | A "a reply with no readable time is skipped" |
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
| What is stored | A keyed digest of scope and address as the key, no address, no expiry | S "a stop row holds no address" |
| The account is deleted | Its own scope's stop rows and their listing go; an organisation's stay | S "the stop rows of a scope are listed under it"; admin.freezeUserAccount "the account's own reply-stop rows go with it" |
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
| Stop cannot be written | Reported failed; the reply is read again. The enrollment waits: no later sent email of it may end it (engagement or bounce) without the stop | A "the stop itself cannot be written"; D "a stop that cannot be written", "is never followed by an exit without it" |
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
| Unprocessed batch keys | Six tries with waits of 50 ms doubling (about 1.55 s), then it fails | S "keys DynamoDB leaves unprocessed" |
| No BatchGetItem permission | Falls back to one read per key | S "where the role may not batch-read" |
| `#` or odd characters in an address | Encoded in the key | S "an address with a # in it" |
| Unreadable stored value | Treated as an active "not interested" stop | S "a stored value that cannot be read" |
| Setting off or detect | Nobody kept out, no stop read (the do-not-contact guard still reads list owners, in every mode) | A "setting %s"; D "exactly as before" |
| Setting unreadable after mark | Somebody stopped is still kept out, nobody new | A "setting unreadable"; R "a failure after %s" |
| Setting unreadable after off or detect, or never read | Stays off / detect (never read: detect) | R "a failure after %s", "never known"; D "detect then unreadable" |
| Setting read hangs | Given up after 1.5 s; callers share one read | R "a read that hangs" |
| Setting read once a minute | A change takes up to a minute; a failure is kept 10 s | R "a value read is kept a minute" |
| Do-not-contact cannot be written | Stop setting mark: kept out as "not interested"; both fail: waits and reads again. Otherwise exits `unsubscribed` as before, nothing written | D "a request to stop whose do-not-contact cannot be written", "mark, replies stop outreach: a do-not-contact write that keeps failing", "mark, replies stop outreach %s" |
| The reader's listing cut short (message cap, or page cap with pages left) | The window is not complete: read again next run | B "a listing the mailbox cut short", "more mail than one run reads is not complete"; Q "says when the window was not read to its end" |
| **Agents** | | |
| `send_email_to_lead`, `send_email_from_sender` to a stopped person | Refused, attended or not; the text names no other way | P "never sent to somebody who replied" |
| What is recorded as outreach | Lead tool always; sender tool only to our lead (lookup fails: recorded); generic tool and API never | P "recorded as outreach ... only when the recipient is a lead of ours", "should send via Gmail"; H "never recorded as outreach"; J "a send here is never recorded as outreach" |
| Generic tool, somebody who replied, any run | Refused; the agent is told to tell the user only a person brings them back | H "refused in %s"; O "is refused, attended or not" |
| Generic tool, both kinds among the recipients | Refused, naming each with why | H "names both kinds"; O "reads right for one person" |
| Email API (MCP) | Always refused, a reply to their own message included | J "the API and MCP never write to somebody who replied" |
| A `purpose` argument (old clients) | Ignored | H, J |
| A send to one lead | Only that lead's own address is judged | O "a send to one lead asks only about its own address" |
| Refusal wording | One person, several, both kinds; never suggests another tool | O "reads right for one person, for several, and for both kinds", "is refused by default" |
| LinkedIn invite / message / InMail, lead named | Refused to do-not-contact and to a stopped person; reads not checked | A "mark: refused for a named lead who replied"; N |
| LinkedIn, harmless named lead with the URL of a lead who replied or is do-not-contact | Refused: judged by who it reaches | A "mark: judged by who it reaches" |
| LinkedIn, named lead missing or not the caller's | Mark: refused | A "mark: refused when the named lead is missing" |
| LinkedIn, named lead with a provider id only | Mark: refused, asks for the profile URL | A "mark: a named lead with a provider id only" |
| LinkedIn send by profile URL only | Leads looked up by the URL as given and in its canonical form; another customer's lead says nothing | A "mark: no lead named: the lead is found by profile URL"; N "the profile URL is handed over" |
| LinkedIn send by provider id only | Mark: refused, asks for the profile URL or the lead | A "mark: without a lead or a profile URL" |
| LinkedIn in off / detect | Exactly as before: nothing read, nothing refused, a failing read changes nothing | A "%s: exactly as before this setting" |
| X message to a stopped lead (by email or list_id + lead_id) | Mark: refused; named lead missing: refused; read error: refused; by handle alone: not checked | A "X messages to a lead"; twitterOutreach "send_dm to a lead who replied" |
| Hot-lead call after a form post, stopped person | Not rung, `replied`; cannot read: `replied_unverified` | hotLeadCallService "somebody who replied to our outreach" |
| 300 other customers' rows (do-not-contact) and one own row that did not reply on the profile | Mark: sent; lists read in one batch, none one by one | A "other customers' rows never matter" |
| Own stopped row (a teammate's) behind 1,500 other customers' rows | Mark: refused, `replied` | A "an own row that replied, behind many" |
| Rows without `userId` (bulk-created) | Their lists decide, each list once in one batch | A "rows without a userId"; crmDb.findLeadsBy "1,000 rows across 50 lists" |
| A row in customer A's list forged with `userId` B | Counts as A's (its list's) only: B's LinkedIn send not refused and A's note not shown to B; B's sequence not stopped; A's sequence does not read B's scopes | A "a row's own userId never decides"; contactGuard "whose a row is comes from its list"; recipientTrust "another customer's lead" |
| Create body carrying `userId`, `system`, `leadId` or other server-owned keys | Dropped (single create and bulk import); customer fields kept | crm.leads.syncStatus "never taken from the body"; crm.bulkImport "server-owned keys" |
| Profile with exactly 2,000 rows / with 2,001 | Read in full / mark: refused, "could not be checked in full" (reason `replied_unverified`), counted and logged | A "the read budget runs out"; crmDb.findLeadsBy "exactly the budget", "the budget is in rows" |
| Sequence LinkedIn step, row without an address, person stopped through another row | Mark: exits `replied`; read error: waits | A "a LinkedIn step on a row with no address"; dripSequenceWorker.undeliverableStep "ENG-3401" |
| Sequence LinkedIn step, profile not checkable (budget, URL over 500 characters) | Waits (remembered 6 h per enrollment); after 72 h exits `reply_check_unavailable` with the note | A "a LinkedIn step on a row with no address"; dripSequenceWorker.undeliverableStep "cannot be checked at all" |
| Sending mailbox unreadable at all, first pass / later passes | Held `mailbox_unreadable` from the first pass, 6-hour retries, never ended, `heldAt` kept; the 72-hour streak fields are cleared | dripSequenceWorker.nativeReply "holds the step as mailbox_unreadable"; dripSequenceDb.mailboxHold "first pass", "later passes" |
| Sender hold, then mailbox hold (and the other way round) | `heldAt` starts again at the new reason; the same reason again keeps it | dripSequenceDb.mailboxHold "does not lend its time", "the other way round"; dripSequenceDb.mailDeferred "another reason starts it again" |
| Mailbox readable again | Hold cleared: step sent, enrollment ended, any other wait or error, or a passing reply-check failure after the read (a sender hold is kept there) | dripSequenceDb.mailboxHold "the mailbox can be read again"; dripSequenceWorker.nativeReply "can be read again"; dripSequenceDb.deliveredStamp "'keep'" |
| One message unreadable after the outage | Its own streak from now (`restart`), the outage not counted | dripSequenceWorker.nativeReply "starts a streak of its own"; dripSequenceDb.mailboxHold "starts a streak of its own" |
| 70 h mailbox streak, a pass that reads the mailbox then fails the reply check (`'keep'`), then a message unreadable again | A fresh streak from then (`restart`), no exit at 72 h from the old start; the profile streak is kept | dripSequenceWorker.nativeReply "ends the mailbox streak"; dripSequenceDb.mailboxHold "the mailbox streak are gone"; dripSequenceDb.deliveredStamp "'keep'" |
| Stop in the list owner's own scope from before they joined; a teammate's sequence or enrolment | Mark: kept out | A "the list owner's scopes count too" |
| Enrolment from several lists at once | Each lead judged by its own list owner's scopes | A "enrolling from several lists at once" |
| Reply citing more than five ids, answered email last | Off/detect: as main (not looked up, not counted); mark: looked up and stopped | gmailOptOutSweep "a reply citing more than five ids" |
| Stopped person on a hot-lead call whose skip cannot be recorded | Still refused `replied` (never relabelled `replied_unverified`) | hotLeadCallService "skip cannot be recorded" |
| `send_email_from_sender` lead lookup hangs | Sent after 1.5 s, recorded as outreach | misc.sendEmailTypedErrors "never holds the send up past 1.5 s" |
| Checks before that send take 2 s, lookup answers "not a lead" after 1.8 s | Not recorded as outreach (the 1.5 s start after the checks) | misc.sendEmailTypedErrors "slow checks before the send" |
| Rows of one guard call spread over 50 lists | One batched list read per index page; a list read once in the call is not read again | contactGuard "read in ONE batch"; recipientTrust "the lists are read in batches" |
| 200 unmarked rows of ours for an address (blocking) | Not refused by the do-not-contact check (only marked rows count); 200 marked rows block. Validation trust (`recipientTrust`) still reads all rows and refuses (CRM send 503 `email_validation_unverified`; agent send not sent) | contactGuard "refuses (throws) when the lookup failed" |
| Two people bring one person back at the same moment | One 200 `{resumed: 1}`, the other 200 `{resumed: 0}`; a stop still active after the attempt, or a failed re-read: 503 | A "two people bring them back at the same moment" |
| LinkedIn profile not checkable while the mailbox had its own old streak | The profile's streak starts anew (one streak per cause) | dripSequenceWorker.undeliverableStep "cannot be checked at all"; dripSequenceDb.deliveredStamp "a streak of its own" |
| Do-not-contact row whose list is gone or names no owner, row `userId` = caller | Blocked (blocking only; never counted as ours for marking or trust) | contactGuard "read in ONE batch" |
| List read fails inside the guard | Refused (503 / step held), as for a failed lookup | contactGuard "a list read that fails" |
| LinkedIn step, own address stopped, profile not checkable | Ends `replied`, profile never read | A "a LinkedIn step whose own row replied" |
| LinkedIn value "n/a", bare linkedin.com, company page | Nothing looked up; not a crowded profile | A "not a personal profile" |
| Agent send to `/in/jane-doe/overlay/contact-info/` or `/in/jane-doe/en`, row stored plain, person replied | Refused `replied` | A "a profile URL with extra path" |
| LinkedIn step; stop for the own address only in another profile row's list owner's scope | Stopped | A "the own address is also read" |
| Profile not checkable, then a passing read error, then not checkable again | The 72 h count keeps its start | dripSequenceWorker.undeliverableStep; dripSequenceDb.deliveredStamp "'keep'" |
| `send_email_from_sender` lead lookup as slow as the checks | Runs alongside them: no added wait | misc.sendEmailTypedErrors "runs alongside the checks" |
| Worker mailbox check: stop cannot be written | Waits; logs name the outreach store; counted | dripSequenceWorker.nativeReply "logs blame the outreach store" |
| **Pushes and group email** | | |
| Smartlead push | Left out, `replied`, read again before each batch | M "somebody who replied"; engine "leaves out somebody who replied"; preview "leaves out and counts" |
| Lemlist push | Left out, `replied`; read again before each contact | L |
| A teammate pushes the owner's list | Stops of the pusher's and the list owner's scopes | W "a teammate's preview"; L "a teammate's push" |
| Organisation deleted | Its stop rows go (everyone it stopped is un-stopped: owner's decision); this instance's cached scopes for it are dropped first | org "deletes the organisation's reply-stop rows"; outreachStopStore "drops its members' cached scope first" |
| Group email preview, prepare, send | Left out and counted the same in all three | K "people who replied to the customer's outreach" |
| Newsletter segment after a sequence | Not added | U |
| **Coming back** | | |
| A person brings them back | For the whole organisation; who is recorded (a delegated admin as the admin) | G "a person brings them back"; A "for the whole organisation" |
| The old reply is read again (restart, catch-up) | Stays back | A "for the whole organisation"; S "after a person brings them back" |
| A reply they had not seen (arrived before the click, read after) | Stopped again | S "a reply the person had not seen stops them again" |
| Stopped again, then an old reply is read | The new stop is unchanged | S "stopped again after a bring-back" |
| A member's own older stop and the organisation's | Both lifted, whoever of the members brings them back | A "a member's own older stop is lifted", "the own older stop of any current member"; S "bringing back lifts the organisation's scope" |
| The member list cannot be read when bringing back | Failed, nothing lifted | A "the member list cannot be read" |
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
7. **X direct messages by handle alone are not checked:** no lead stores an X handle to look up, and refusing them would block every X message to somebody who is not a lead.
8. **LinkedIn lookup by profile URL** finds a lead only when its stored URL is one of the forms tried (as given; canonical with and without the trailing slash; `https://www.linkedin.com/in/<id>` with and without it). A row stored with extra path (`/in/jane-doe/en`) is found only by a send with that same URL.
9. **Enrolment while the stop cannot be read enrols**; the worker refuses before each send.
10. **An outreach send whose record fails** (logged, counted): a reply to it stops nobody.
11. **A form the person really sent does not bring them back**: a form post cannot be told from a forged one, so a person brings them back on the contact page.
12. **`completionRouting` has no caller**: the new argument takes effect when one is wired.
13. **Do-not-contact that could not be written** is not retried later; with the stop setting at mark the person is kept out as "not interested" and exits as `engagement`.
14. **Longer than three days** of nobody reading: those replies stop nobody.
15. **A sequence that ended for them does not start again** when they are brought back; people left out at enrolment can join after.
16. **Clearing do-not-contact does not lift a stop,** and the other way round.
17. **Two replies in the same second as the one a person saw** count as seen.
18. **call_hubspot_api and call_attio_api are not checked:** an agent can still write to a stopped person through the customer's HubSpot or Attio (sequences, emails) with these raw API tools.
19. **Hot-lead do-not-call keys depend on JWT_SECRET** (`voice/hotLeadCallDnc.ts`, untouched here): rotating it loses those. The reply stops no longer do.
20. **Stops go with an account only through the admin delete route, and with an organisation through its delete route**; an organisation's stops stay when a member is deleted. Stops never expire otherwise.
22. **A LinkedIn profile with more than 2,000 rows in one URL form** (any customers) cannot be checked within the read budget: in mark every agent LinkedIn send to it is refused, and a sequence's LinkedIn step to it waits up to 72 hours and then ends (`reply_check_unavailable`), each logged and counted. The customer portal shows the new exit reason's `exitNote` (draft portal PR #1369). Rows already stored with a forged `userId` stay as they are; they are no longer trusted anywhere in these checks.
23. **A result endpoint's automatic delivery to the lead (`skipReview`) is not covered.** The result endpoint runs as an anonymous `anon_<uuid>` session, and its configuration is a global admin setting that names no customer, so there is no customer scope to read; the check the fifth round added read an empty scope and has been removed. A stopped person who is the `leadEmail` of a result endpoint call still gets the result.
24. **Deleting an organisation un-stops everyone it stopped** (decision for the owner, see "Where it is kept").
21. **Hot-lead call skip reasons** `replied` and `replied_unverified` have no label map in the backend; the portal may show them raw.
25. ~~An enrollment waiting because its sending mailbox cannot be read at all shows no reason in the portal.~~ Done: held as `mailbox_unreadable` (see "A sending mailbox that cannot be read at all" above; portal PR #1369).
