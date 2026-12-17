## ENG-3401: a reply that says "unsubscribe" marks the person do-not-contact (2026-12-17)

A person who answers an email sent from a connected Gmail mailbox with "Unsubscribe" was not marked: nothing read replies to direct sends, and a reply to a
sequence only ended that one enrollment. Two readers now use one detector (`services/optOutReply.ts`):

- a second pass in the Gmail bounce monitor run (every 15 minutes, last 4 hours) over each connected Gmail mailbox with read access (`services/gmailOptOutSweep.ts`);
- the sequence worker's existing mailbox check (`services/dripNativeMailCheck.ts`).

### Threat model (written before the code)
What must not happen: somebody other than the person gets them marked; words that are not a request, or are not theirs, mark them; a hostile mail makes the pass
slow or stops the bounce pass; addresses or text reach the logs. Everything in an inbound mail (headers, ids, names, body) is written by a stranger.

A mark needs ALL of these. Anything else is only counted.
1. The reply cites (In-Reply-To / References) an email this mailbox really sent: exact Message-ID and the SENT label.
2. It has exactly one From header with one plainly written address, and that address is a recipient of that sent email.
3. Google's own first Authentication-Results header shows DMARC pass for exactly the From domain, or, only when there is no DMARC result, one single DKIM pass signed
   by that domain or its parent, or one single SPF pass whose envelope address is at exactly the From domain, written last, with no DKIM result that is not a pass
   (18 of the 46 domains of the first customer's contacts have SPF only). The header is read by a closed grammar: quotes, unknown entries or a result in an unexpected place are refused.
4. It is not in Spam or Trash, not an automatic reply, a bounce or list mail.
5. The person's own words (quoted mail, signature, "Sent from my ..." and confidentiality notices removed) are, as a whole, a request to stop: every clause must be on
   the closed list in `optOutReply.ts`, at least one is a request, and nothing is left over. "How do I unsubscribe my patients?" and a long mail with the word in it are not.

All parsing is linear and length-capped. Headers are read first (list mail and automatic replies stop there); the body is fetched only for a reply that passes 1 to 4.

### What a mark does
`suppressAddress` (the bounce path with the reason as an input; a bounce writes exactly what it wrote before) sets do-not-contact with reason `opted-out` on every row
with the address in the owner's and the owner's organisation's lists. A row set back to active after the reply is left alone. An active enrollment of a marked row
ends at its next due step, before anything is sent; the sequence that was answered ends at once.

### Mode
App setting `reply_opt_out_mode`: `off`, `detect` (default when the setting does not exist) or `mark`. `detect` reads and logs counts only. A value that is not one of the
three, or a failed read, means `off`. Admins change it with the existing admin-only route (a delegated session is refused), no deploy needed:
`PUT /api/settings/reply_opt_out_mode` with `{"settingValue": "mark", "description": "Replies that ask to unsubscribe"}`.
After a switch to `mark` the next run also handles the requests of the last 4 hours that `detect` only counted.

### Known limits
- Gmail only. Outlook gives no authentication result we read, so an Outlook reply never marks (a sequence reply still ends the enrollment as before).
- An address corrected after the email was sent: the old address still speaks for the row it was sent for. Its signed link marks that row, and its opt-out reply ends that
  enrollment. Usually it is the same person with a newer address; dropping a request to stop is the worse mistake. The owner can set the lead back to active.
- A domain with neither DMARC, DKIM of its own nor SPF (2 of those 46) is never marked from a reply: a person has to read it.
- An HTML-only reply is read without what stands between its first and last quote and up to 8,000 characters of HTML.
- If marking fails for the whole 4-hour window (for example an address on more than 200 rows), the owner's own rows can be marked and the organisation's other rows not; the log counts it as failed.
- No backfill: replies older than the 4-hour window are not read. English wording only. An unclear request is counted, not acted on.
- Mail authentication proves the domain, not the person: a colleague at the same company domain who knows the Message-ID could write as them. An SPF pass also proves only a server the domain
  allows: another tenant of a sending service that domain allows and that does not check envelope addresses could pass (DMARC has the same weakness).
- What is read, also in `detect`: the headers of the new mail of every connected Gmail mailbox that granted read access, and the body only of a reply to an email sent from that mailbox. There is no
  switch per customer. Which mails were read is kept in memory, so a deploy reads the last 4 hours again.
- A reply to an email whose own subject looks like an automatic reply ("Out of office coverage for ...") is taken for one and not read.
- At most 100 new messages per mailbox and run are looked at, newest first; the rest wait for the next run.

### Sequence unsubscribe links
A sequence email's unsubscribe link was unsigned, so it opted the person out of one list only, and the email had no one-click header. The link is now signed for the row and the address it was sent
to, and the email carries `List-Unsubscribe` and `List-Unsubscribe-Post` (Gmail and custom-domain senders; Microsoft Graph cannot set them), as group and direct sends do. Links in emails already sent
still work and still mark one row.
