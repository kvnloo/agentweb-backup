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
4. The mark is found by address over all lists of the owner, so a later import of the same person does not lose it.
5. It covers: other running sequences, later enrolments, bulk enrolments, agents' direct sends, scheduled runs. It does not cover: answering that person in the same conversation, transactional mail, and a sequence started by the person's own later action (a form, a booking), unless they are do-not-contact.
6. If the mark cannot be read, the send waits or is refused; it does not go out on a guess.
7. An off / detect / mark setting like `reply_opt_out_mode`, shipped as detect: it counts what it would do and changes nothing.

Data: additive only.

### As built

**How an email is known to be outreach.** Nothing kept so far can tell: no send path stores the RFC Message-ID, the last step of a sequence is not recorded at all, and the signed unsubscribe link is also in group emails a person sends and missing from two agent send paths. So an outreach email now carries one extra header, `X-Send-Ref`, a keyed hash of the mailbox owner's user id (`utils/outreachMark.ts`). It is set only by sequence steps and by an agent's new email (not when it answers a message), and it is read only from the mailbox's own Sent copy of the exact Message-ID a reply cites. A stranger who copies it into a mail proves nothing. The header goes out whatever the setting is, so that replies can be counted in detect and recognised after a switch to mark.

**Emails sent before this shipped** have no header. A reply to one counts only when a running sequence still holds the recorded id of that very email (`dripNativeMailCheck`). Nothing is backfilled.

**Where it is enforced** (mark only): the sequence worker before every step (exit reason `replied`), enrolment (people are left out and counted: `skippedReplied`, `skippedNotInterested`, `skippedNote`), and the agent's `email` tool and `POST /api/emma/email` (409 `replied`). `sendEmailToLead` and `sendEmailFromConfiguredSender` go through the same gate.

**The mark** is `outreachStop` on the lead: `{ at, kind: 'replied' | 'not_interested', resumedAt?, resumedBy? }`. One writer, conditional on the row being as it was read. An ordinary lead update can neither set nor lift it.

**Bringing back:** `POST /api/crm/lists/:listId/leads/:leadId/resume-outreach`, by a signed-in person with edit rights; an agent or API key gets 403 `person_only`.

**Setting:** `reply_stops_outreach_mode` = off | detect | mark (PUT /api/settings/reply_stops_outreach_mode, admin). Not set = detect. A typo = off. Unreadable = nobody new is marked, and somebody already marked is still not written to.

### Before and after, by kind of reply

"Ends" = the sequence that was answered ends, if it is set to end on a reply.

| Reply | Before, and now in off or detect | Mark |
|---|---|---|
| Clear request to stop | Do not contact (when `reply_opt_out_mode` is mark) | Same |
| Bare "stop" | Ends | Do not contact (when `reply_opt_out_mode` is mark; otherwise kept out as "not interested") |
| "Not interested", "no thanks" | Ends | Always ends; kept out everywhere, only a person brings back |
| Anything else from the person | Ends | Always ends; kept out everywhere, a person can bring back |
| Reply to an email written by hand or a group email | Nothing | Nothing |
| Automatic reply, bounce, receipt, list mail | Nothing | Nothing |
| Reply from an address the email was not sent to | Ends | Ends; nobody is marked |

In off and detect three things are new and none changes who gets an email: the extra header, one more count in the log (detect), and, if BOTH the setting and the contact lookup fail at the same moment, a step waits 30 minutes and a direct send is refused.

### Edge cases

Test files: A `outreachStop.test.ts`, B `gmailOptOutSweep.test.ts`, C `optOutReply.test.ts`, D `dripSequenceWorker.nativeReply.test.ts`, E `gmailBounceMonitorCron.test.ts`, F `dripSequenceDb.repliedSkipped.test.ts`, G `crm.resumeOutreachRoute.test.ts`, H `emmaApi.readEmailOwnMailbox.test.ts` and `emma/emailTool.test.ts`, I `crmDb.outreachStop.test.ts`.

| Case | What happens (setting on mark) | Test |
|---|---|---|
| **Who** | | |
| Colleague or assistant from another address | Nobody is marked; the answered sequence ends as today | B "a colleague or assistant from another address"; D "a forged sender, a colleague..." |
| Forwarded email answered by a stranger | Nobody is marked | B "a stranger who got it forwarded" |
| Alias or plus address | Nobody is marked: it is not an address we wrote to | B "a plus or alias address" |
| Shared inbox (info@) | Every contact with that address is kept out: the address replied, we cannot tell who | A "several lists, and two owners" |
| Address changed on the contact since | The contact stays kept out; a reply from the old address after the change does not mark whoever now has the row | A "rows deleted or merged", "a row deleted, or given another address" |
| Several lists, other letter case, two owners in one organisation | All rows are marked; another customer's never | A "several lists, and two owners" |
| **What** | | |
| Empty, only a signature, only quoted text, attachment, emoji, other language, "stop by my office", "ask me in March", "talk to Anna", a question | Kept out, can be brought back | C "%s is not sure"; B "%s stops automated outreach" |
| Replies that disagree | The strongest stays: a later friendly reply does not lift "not interested"; only a person does | A "replies that disagree" |
| **Machines** | | |
| Out of office, by header or only by subject | Nothing | B "an out of office with headers", "...known only by its subject"; C "isAbsenceSubject" |
| Out of office that only its text shows | Counts as a reply, can be brought back | C "an absence text without a sign that a machine wrote it" |
| Ticket system, read receipt, bounce, list mail, spam-filter challenge from the filter | Nothing | B, the same table |
| Ticket system or challenge that writes as the person and says nowhere that it is a machine | Counts as a reply, can be brought back | B "anything" |
| Calendar answer | Nothing, unless it cites the outreach email itself | B "a calendar answer to an invitation of ours" |
| **When** | | |
| Reply there before the sent email can be found | Looked at again for 30 minutes | B "a reply that is there before the sent email can be found" |
| During a send, or before the next step | The mark is looked up right before each send; a send already under way goes out, the next does not | D "a sequence ... ends", "a reply to other outreach ends this sequence" |
| Days later, or after the sequence ended | The mailbox reading does not need a running sequence | B "%s stops automated outreach" |
| Reader down, or mailbox disconnected | Read back to the last complete reading, three days at most | E "reads back three days at first" |
| **Our side** | | |
| Imported again later | Left out of enrolment, and the new row shows why | A "imported again into another list"; F "leaves them out" |
| Rows merged or some deleted | One marked row is enough | A "rows deleted or merged" |
| Marking half-fails | One marked row already stops the person; the rest is tried again | A "marking that half-fails"; B "a mark that fails or half-fails" |
| Two instances at once | The same mark; a write happens only on the row as it was read | A "read twice, or by two instances"; I |
| Database error: marking in the worker | Nothing is sent, the step waits | D "a mark that cannot be written" |
| Database error: looking up before a step | The step waits 30 minutes | D "when the mark cannot be looked up" |
| Database error: direct send | Refused, 503 `replied_unverified` | H "refuses with its own code" |
| Database error: enrolment | Enrolled; the worker checks again before each send | A "enrolling: tells which" |
| Database error: bringing back | Says the person is still kept out | G "says so when they are still kept out" |
| Setting off or detect | Nobody is marked or kept out, also not by marks from before | A "setting %s"; D "exactly as before"; F "answers exactly as before" |
| detect to mark | What detect counted is read again, up to three days back | B "detect counts and marks nobody"; E |
| **Coming back** | | |
| Brought back, the old reply is read again | Stays back | A "clears every row"; D "after a person brought them back" |
| Brought back and they reply again | Kept out again | A "they reply again" |
| They send a form afterwards | That form's sequence runs, everything else stays stopped; not if they are do-not-contact | A "a form they fill in afterwards"; D "a form they sent afterwards" |
| An agent tries to bring them back, or edits the contact | Refused | G "an agent or an API key cannot"; I "an ordinary update" |
| An agent answers the person's own message | Allowed, when nobody else who is stopped is a recipient | A "answering them is allowed only when"; H |
| A person writes from the CRM | Not affected | no check on those routes |

### OPEN, left on purpose

1. **The portal must come first.** Do not switch to mark before the contact page shows `outreachStopNotice` and has a bring-back button: until then nobody can bring a person back.
2. **To be proved on the test server:** that Gmail keeps the extra header on the Sent copy. If it does not, the mailbox reading counts nothing and only the check inside a running sequence marks people.
3. **All contact rows deleted, then imported again:** the mark is gone, as a do-not-contact mark is today. Needs a suppression table of its own (a data decision).
4. **Outlook and Resend:** their replies carry no proof of the sender, so nobody is marked; the answered sequence ends as today. People marked through Gmail are kept out of Outlook and Resend sends too.
5. **The LinkedIn agent tool** does not look at the mark (nor at do-not-contact today). LinkedIn steps of a sequence do.
6. **Smartlead and Lemlist pushes** do not look at the mark yet.
7. **Group emails** are sent by a person: replies to them do not count and they are not blocked.
8. **Longer than three days** of nobody reading: those replies mark nobody.
9. **A form we cannot tell from a machine:** leads posted to the forwarding webhook count as the person's own action. An integration that posts the same people again after they replied starts that list's sequence for them.
10. **An agent's new email is always outreach,** also an invoice or a meeting note: a reply to it keeps the person out of outreach.
11. **Changing `JWT_SECRET`** makes emails sent before the change unrecognisable: replies to them mark nobody.
12. **More than 200 rows with one address:** the lookup cannot be complete, so sends to that address wait or are refused, as for do-not-contact.
13. **A sequence that ended for them does not start again** when the person is brought back, and the same sequence does not take them a second time (the existing rule for every ended enrollment). Enroll them in another one. People who were left out at enrolment can join after they are brought back.
14. **Clearing do-not-contact does not lift this mark,** and the other way round.
