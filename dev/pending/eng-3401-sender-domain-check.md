## ENG-3401: sender addresses belong to the account, and the CRM send screens check who they reach (2026-12-17)

Rules a send must meet:

1. The From address and the sender name are checked on every send, wherever they were set.
2. An address sent through AgentWeb's Resend account must be on a sending domain registered to the account or to a member of its organization: exact domain match, plain address.
3. Anything that cannot be read or confirmed sends nothing. There is no fallback to an unchecked address.
4. A contact who opted out on any of the account's lists is not emailed from another one; an address validation found undeliverable is not emailed.
5. "Send anyway" for unverified addresses is a person's answer, so it is not taken from an agent's call that has nobody to ask.

Where:

- `services/senderAddressPolicy.ts` holds the sender rule. `sendAsSender` applies it to every Resend sender before a daily-limit slot is used, so CRM, sequence, drip and Emma sends are covered. The CRM and sequence routes answer 403 `sender_not_allowed`, the inbound auto-reply records `skipped_sender_not_allowed`, a drip step waits 30 minutes. Connected Gmail and Outlook mailboxes are not affected.
- Task notification emails: `PUT /api/tasks/:id/email-sender` refuses an address that does not pass. A stored one that does not pass is not used, and the email goes out from the account's default sender or the system address.
- `services/crmSendGuard.ts` holds the recipient rule for one lead (send, reply) and for test sends; the group send uses `leadAddressVerdicts`. An address with no validation result is still left to the person pressing Send. A reply to an email the address really sent is not stopped by an "undeliverable" result. A test send always reaches the user's own addresses.
- `POST /api/emma/email` takes `acknowledge_unverified` from a login token, or from an agent's call that names an ordinary chat session of the same user (`utils/agentCallAttendance.ts`).

Limits: the self-call does not say whether somebody is present in this turn, only which session it belongs to. The group email preview still counts per lead, so a send can skip a few more contacts than the preview showed; the result reports them.
