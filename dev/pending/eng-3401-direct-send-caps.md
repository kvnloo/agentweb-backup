## ENG-3401: direct sends respect the mailbox daily limit (2026-12-17)

Found while checking Keensight's hold: all six mailbox limits were set to 0 to stop outreach, but only sequence sends checked them (sendAsSender). A direct send (Emma's `email` tool, POST /api/emma/email) went straight to the mailbox provider, so Emma could still send to any validated lead.

- `services/directSendCap.ts` `reserveDirectSend(ownerUserId, accountId)`: finds the configured CRM sender(s) that are this mailbox (by address or connected account id, case-insensitive), takes the strictest effective limit (warmup ramp included) and reserves one slot from the SAME per-sender daily counter sequence sends use. 0 means paused. Called last, right before dispatch, in both direct paths, so a send refused for another reason never uses a slot; like sequence sends, a slot is not given back after a dispatch is attempted.
- Answers: 429 `mailbox_daily_limit` (paused, or limit reached; tells the agent not to switch mailboxes to get around it), 503 `mailbox_limit_unverified` when the sender settings or the counter cannot be read (strict: nothing is sent).
- Unchanged: a mailbox that is not a configured CRM sender, or a sender with no limit, has no limit to apply (as before). A reply sent from a paused mailbox is refused too: the limit is the mailbox's, not only for cold outreach.
