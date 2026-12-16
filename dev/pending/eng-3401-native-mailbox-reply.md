## Drip sequences read the sending mailbox for replies and hard bounces (2026-12-16)

- A drip email sent from a connected Gmail or Outlook mailbox (no Resend domain) used to skip the reply exit entirely
  (`dripSequenceWorker.checkExitConditions`: "no sending domain, so no email events exist"), so step 2 went out after a lead
  had replied. `dripNativeMailCheck.ts` now reads the conversation of each email the enrollment sent, through the sequence
  owner's own mailbox (ids recorded on the enrollment as `emailSends`), and exits on a human reply (when the sequence asks
  for it) or a hard bounce (`exitReason: bounced`, status `bounced`). Auto-replies and out-of-office notices never exit.
- Gmail also searches for mail from the lead since enrollment (`findInboundFrom`): a reply that changes the subject starts
  a new Gmail conversation that the sent message's own thread never shows. Outlook reads the conversation only.
- It fails closed: if the mailbox cannot be read the step is deferred 30 minutes and nothing is sent; after 72 hours of that
  the enrollment is stopped (`exitReason: manual`, log line "Stopped enrollment ...").
- Enrollments that started before send ids were recorded (`emailSends` absent) are not checked and say so in the log; they
  cannot be told from other mail the owner sent that person.
- A reply's HTML is cut to 30 000 characters and its quoted history removed without a backtracking pattern (a hostile reply
  with tens of thousands of unclosed tags used to block the server for seconds).
- Only one worker pass runs at a time: reading mailboxes makes a pass longer, and two overlapping passes could send the
  same step twice.
