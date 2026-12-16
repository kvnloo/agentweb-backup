## ENG-3401: Drip sequences read the sending mailbox for replies and hard bounces (2026-12-16)

- A drip email sent from a connected Gmail or Outlook mailbox (no Resend domain) used to skip the reply exit entirely
  (`dripSequenceWorker.checkExitConditions`: "no sending domain, so no email events exist"), so step 2 went out after a lead
  had replied. `dripNativeMailCheck.ts` now reads the conversation of each email the enrollment sent, through the sequence
  owner's own mailbox (ids recorded on the enrollment as `emailSends`), and exits on a human reply (when the sequence asks
  for it) or a hard bounce (`exitReason: bounced`, status `bounced`). Auto-replies and out-of-office notices never exit.
- Gmail also searches for mail from the lead since enrollment (`findInboundFrom`): a reply that changes the subject starts
  a new Gmail conversation that the sent message's own thread never shows. Outlook reads the conversation only.
- It fails closed: if the mailbox cannot be read the step is deferred 30 minutes and nothing is sent. Failures of one read
  (a timeout, a 5xx) that go on for 72 hours without a single successful check stop the enrollment (`exitReason: manual`, log
  line "Stopped enrollment ..."); the clock counts continuous failure only: an advance or any other snooze ends it, and two unreadable checks more than 6 hours apart are two streaks. A mailbox the ACCOUNT cannot reach (not
  connected, grant revoked, a 401 or 403 from Gmail or Graph, no read scope; a missing single message or thread is not one) is never given up on: the enrollment waits (looked at every 6 hours, a warning in the
  log) because an exited enrollment cannot be enrolled again, and reconnecting the mailbox releases it. Nobody is notified yet.
- An email that went to an address since corrected still counts for a REPLY (the lead may have answered "use my other
  address"); only a bounce of the old address is ignored.
- Bounce wording: Microsoft 365's "550 5.4.1 Recipient address rejected: Access denied" (its documented rejection of a recipient that is not in
  the tenant; 10 of one customer's 27 first-send bounces) is a dead address; 5.2.1 "receiving mail at a rate that prevents additional messages" and 5.2.0 / 5.4.14 are soft; an Outlook NDR is read
  without its "Original message headers" block. A delivery report is read up to 64 KB (folded header lines joined), its `Final-Recipient` field with a
  linear pattern; a delivery RECEIPT (`Action: delivered`) is not a bounce.
- Enrollments that started before send ids were recorded (`emailSends` absent) are not checked and say so in the log; they
  cannot be told from other mail the owner sent that person.
- A reply's HTML loses its head and style blocks, is cut to 8 000 characters and has its quoted history removed, all without a backtracking pattern (a hostile reply
  with tens of thousands of unclosed tags used to block the server for seconds).
- Mail found only by searching for the lead's address does not count as a reply when it answers something else (In-Reply-To / References pointing elsewhere) or is bulk mail (a list header); a fresh message from the lead still counts; a gateway tag such as [EXTERNAL] on a reply's subject is ignored when telling the reply from our own subject; an Outlook report names the lead only as a whole address. - Only one worker pass runs at a time per server process (during a deploy two processes can overlap; the claim does not check the
  step, a known gap). Sequences created through the API have no reply exit unless they ask for one.
