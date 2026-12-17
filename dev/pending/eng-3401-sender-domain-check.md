## ENG-3401: sender addresses belong to the account, and the CRM send screens check who they reach (2026-12-17)

Rules a send must meet:

1. The From address and the sender name are checked on every send, wherever they were set.
2. An address sent through AgentWeb's Resend account must be on a sending domain registered to the account, to a member of its organization, or kept by its organization from a member who left: exact domain match, plain address.
3. Anything that cannot be read or confirmed sends nothing. There is no fallback to an unchecked address.
4. A contact who opted out on any of the account's lists is not emailed from another one; an address validation found undeliverable is not emailed. This holds for a person's send, Emma's lead send, the sequence worker and the form auto-reply.
5. "Send anyway" for unverified addresses is a person's answer, so it is not taken from an agent's call that has nobody to ask.
6. A sending domain belongs to the account that registered it and to the organization that account was in. The organization keeps it when the member leaves, is removed or is deleted; the member keeps it too.
7. A domain already in Resend that no account holds is registered again by the account it was last registered to, or by that organization. Anyone else is sent to support, unless the domain was never verified: then it is made anew and needs its own DNS records. That is never done for a domain AgentWeb sends from.

Where:

- `services/senderAddressPolicy.ts` holds the sender rule. `sendAsSender` applies it to every Resend sender before a daily-limit slot is used, so CRM, sequence, drip and Emma sends are covered. The CRM and sequence routes answer 403 `sender_not_allowed`, the inbound auto-reply records `skipped_sender_not_allowed`, a drip step is held for 30 minutes at a time, as a step with a deleted sender is. Connected Gmail and Outlook mailboxes are not affected.
- Task notification emails: `PUT /api/tasks/:id/email-sender` refuses an address that does not pass. A stored one that does not pass is not used, and the email goes out from the account's default sender or the system address.
- `services/crmSendGuard.ts` holds the recipient rule for one lead (send, reply) and for test sends; the group send uses `leadAddressVerdicts`. An address with no validation result is still left to the person pressing Send. A reply to an email the address really sent is not stopped by an "undeliverable" result. A test send always reaches the user's own addresses.
- `POST /api/emma/email` takes `acknowledge_unverified` from a login token, or from an agent's call that names an ordinary chat session of the same user (`utils/agentCallAttendance.ts`).
- Whose a domain is: `services/emailDomainClaimService.ts` keeps an `emailDomainHolder:<domain>` row in AW-Configs (no new table) with the account and its organization. It is written before the domain is created in Resend, so a registration that fails half way can be repeated; a registration that fails puts the row it replaced back exactly (unless the row changed since), and again when a member leaves (`userDb.clearOrgMembership`, the one place every way out goes through) or an account is deleted (`userDb.deleteUserById`, which also frees its claims).
- Registering: `services/emailDomainRegistration.ts`, used by both routes. It decides before it takes the claim. Answers: 400 `public_mail_domain`, 409 `domain_not_yours`, `domain_in_use`, `domain_registration_in_progress`.
- Staff: `PUT /api/admin/users/:userId/email-sender` gives a domain to an account. When an account outside its organization holds it, the answer is 409 `domain_held_elsewhere`; `transfer: true` in the request moves it, and the move is logged.
- `resendService.listDomains()` reads every page and throws when it cannot: "not in the list" decides who may register a domain.
- Before release: `src/scripts/count-sender-address-refusals.ts --tables dev|prod` counts, per account, the stored senders the rule does not accept. It only reads, and prints ids, counts and reasons.

Limits: the self-call does not say whether somebody is present in this turn, only which session it belongs to. The group email preview still counts per lead, so a send can skip a few more contacts than the preview showed; the result reports them. A domain removed before this change has no holder row, so registering it again goes through support. The same goes for a domain somebody else added and asked Resend to check: its status no longer shows whether it was ever verified. After a member removes a domain its organization keeps, the organization can send from it until another account registers it. LinkedIn steps of a sequence look at the lead's own status, not at its address. Saving a sender in the CRM settings is not checked; sending from it is.

Edge cases (tests are in `backend/src/__tests__`; T = `eng3401.emailDomainTakeUp`, S = `eng3401.senderAddressOwnership`, W = `dripSequenceWorker.outreachGate`):

| Case | What happens | Test |
|---|---|---|
| The member who registered the domain leaves or is removed | Both the organization and the member keep sending from it | T: keeps the domain when the member who registered it leaves |
| That account is deleted, as a member or after leaving | The claim is freed; the organization keeps sending and can register it | T: the account that registered it is deleted |
| An account without an organization is deleted | Its domain goes through support | T: an account without an organization is deleted |
| A member leaves and comes back | Nothing changes | T: leaving and coming back changes nothing |
| A member leaves, joins another organization and leaves that one | The first organization keeps the domain, the second does not | T: leaving, joining and leaving another organization |
| The organization no longer exists | It keeps nothing; the next one is recorded | T: an organization that no longer exists keeps nothing |
| The domain was registered before this record existed | Recorded when the member leaves | T: a domain registered before its member joined |
| The record cannot be written when a member leaves | The member stays in; can be repeated | T: a member who cannot be recorded does not leave |
| Account deletion fails half way | The account stays; can be repeated | T: an account deletion that fails at |
| The holder row or the Resend list cannot be read | Nothing is registered | T: nothing is registered or claimed |
| A write or Resend fails during registration, or Resend times out after creating the domain | The same account registers it on the next try | T: the same account registers it on the next try |
| A registration fails after the holder row was written (Resend refuses, or a later write fails) | The row it replaced comes back exactly, whether it named an organization, an account or nobody; a row written by somebody else since is left alone | T: the record of %s comes back exactly; a later step that fails; a record written by somebody else |
| The row cannot be put back | Still a failure answer, the claim is freed, logged as CRITICAL | T: when it cannot be put back |
| A domain the organization keeps is gone from Resend, and another account registers it | That account gets it (it must add the DNS records), and the organization's senders on it are refused from then on; they could not send through Resend without the domain anyway | T: a domain the organization keeps that is gone from Resend |
| The claim cannot be confirmed | The domain is registered; logged | T: a domain is registered even when its claim cannot be confirmed |
| A removal fails half way | The domain stays on the account; can be repeated | T: a removal that fails at |
| The rightful account and another one register at the same moment, either order | The rightful one gets it | T: two accounts at the same moment |
| Two accounts register the same new domain at the same moment | One gets it, the other is told it is in use | T: two accounts registering the same new domain |
| The same account registers twice at once | Told to wait ten minutes | T: an unfinished attempt of |
| A claim is left by an account that is gone | Replaced | T: a claim left behind by an account that is gone |
| In Resend, held by nobody, never verified | Made anew for the account that registers it | T: is made anew for the account that registers it |
| The same, but the status can mean it was verified before, or is unknown | Support | T: is not when its status is |
| The same, but AgentWeb sends from it | Support, never deleted | T: is never when it is |
| The status changes between the decision and the deletion | Not deleted | T: is not deleted when its status changed |
| Making it anew fails half way | Can be tried again | T: can be tried again after |
| gmail.com and other public mail domains | Told to connect the mailbox | T: cannot be registered: the message says to connect the mailbox; S: answers a public mail address |
| Registering another single domain replaces the old one | The old one's holder is recorded and its claim freed | T: remembers whose the old one was |
| Staff assign a domain written with capitals or spaces, or not a domain | Normalized, or 400 | T: normalized, claimed, and registered; is refused |
| Staff assign a domain another account or organization holds | 409 until `transfer: true`; then moved and logged | T: needs transfer; with transfer it leaves the other account; that another organization keeps |
| Staff assign a teammate's domain | Shared; the teammate keeps it | T: that a teammate holds is shared |
| A transfer fails half way | Completed by sending it again | T: a transfer that fails at |
| Invisible characters or an encoded word in the sender name | Refused | S: refuses (names) |
| The organization's record of a domain cannot be read | Nothing is sent | S: sends nothing when the record of who keeps the domain cannot be read |
| Replying to an email that arrived on a teammate's domain | Allowed when validation said undeliverable; never past an opt-out | S: answers an email that arrived on a teammate's domain |
| Another customer has many contacts with the same address | They do not count | `contactGuard.recipientTrust`: counts only our own contacts |
| We have 200 or more contacts with one address | Not sent | S: group send skips and counts |
| The account cannot be read while a task email goes out | The record already loaded decides, the sender stays | S: keeps the sender while the account cannot be read again |
| A sequence step to an address that opted out on another lead | The enrollment ends as unsubscribed | W: an address that opted out on another lead |
| The address cannot be checked in a sequence | Held and tried again later, whatever the enrollment | W: a lookup that fails holds an enrollment |
| Emma sends to a lead who opted out elsewhere, or who cannot be checked | Refused, the draft stays | `sendEmailToLead.draftClaim`: an address that opted out on another lead |
| The form auto-reply to an address that opted out, is undeliverable or cannot be checked | Not sent; the owner's alert says why | `webhooks.leadForwarding`: auto-send to an address that |
| An agent's call from an image, video or report session | Counts as a person's when a person opened it | `emmaApi.readEmailOwnMailbox`: is taken from |
