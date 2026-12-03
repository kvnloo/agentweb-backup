## ENG-2840: Unipile account ids and paths stay inside the caller's own accounts (2026-12-03)

Every Unipile call runs under the one platform API key, so the provider does not scope anything to a
customer: our checks are the only boundary. Several entry points trusted an account id or a path id
from the caller.

### Rules for new code

- Build the Unipile client only in `linkedInOutreachService.getClient()`. It wraps
  `client.request.send` (`utils/unipileIds.ts`), which every SDK resource goes through, and refuses
  a path segment that could change which endpoint is called. The SDK does not encode segments.
- An account id that comes from a request, a tool argument or a model must pass an ownership check
  before it is used: `resolveLinkedInAccountForWrite` (own or org-shared) for use,
  `findOwnUnipileAccount` (own record only) for disconnect and reconnect.
- Site-wide accounts serve background work (sequence steps, enrichment), the list-wide connection
  sync, the prospect preview and the Emma read actions that fall back to them. A send a person asks
  for never borrows one.
- A `list_id` or `lead_id` from a model must pass `canDestructiveCrmList` before anything is
  written to the lead.
- Never use `list.linkedInAccountId` as stored. Ask `resolveListLinkedInAccountId(list)`; null means
  the list has no usable assignment.
- A send on a CRM list asks `isSendRefusedOnLapsedList` before it picks a sender. Falling back to
  another account is for reads and drafts only.
- To disconnect a LinkedIn row, ask `planUnipileDisconnect` which id to revoke and which rows stop
  working. Two rows can name one Unipile account.
- The Unipile SDK drops the HTTP status of a failed request and keeps only the response body. A
  status is known only if the body states it (`structuredError.status`).

### What changed

- Disconnect and reconnect act only on a row of the caller's own record; anything else answers 404
  (disconnect) or 403 (reconnect). A legacy row answers to either of its two ids and the provider is
  called with Unipile's id. Removing a legacy row that a later row has replaced leaves the provider
  account alone.
- A profile URL is reduced to the segment after its first `/in/`, the same one the profile cache
  keys on. A request refused by the path check is not cached.
- Adding an account the user does not already hold needs all of: a well-formed id, not a site-wide
  account, not on a teammate's record, no cached connections or sent invitations under the id, and
  either a provider record created in the last 30 minutes or "not found" on every lookup (the
  provisioning-delay placeholder). Any other lookup failure answers 503 and the user connects again.
  Cached rows outlive a disconnect and nothing deletes them. Saving an account the user already holds
  is unchanged.
- The account assigned to a CRM list holds while the list owner has it on their record, or a current
  member of the owner's org has it and either shares it with the org or may still change the list
  (org owner, org admin, listed CRM editor). Otherwise every reader treats the list as having no
  assignment; the stored value is left in place. So after a list changes hands the former owner's
  account stops being used, and sync and drafts fall back to the acting user's own account where
  they already did for an unassigned list, without a separate notice (sends: next item). The lead
  connection sync and the Emma conversation-status read report that the assigned account is no longer
  available, the connected-leads filter returns nothing and the connection-alert cron skips the list.
  A member who left and kept the list keeps its assignment.
- On a list whose assignment has lapsed, no other account is quietly sent from. The CRM invite route
  and Emma `send-invite` with `list_id` refuse when no account is named, since the sender would have
  come from the list, and when the lapsed one is. The CRM message route and Emma `send-message` /
  `send-inmail` with `list_id` refuse when the lapsed one is named. An account named on purpose, the
  sender's own included (the portal fills in the user's default, on any list), sends as on any list.
  The refusal has code `list_linkedin_account_unavailable` (HTTP 400 on the routes) and asks for
  another account in the list settings. A list with a working assignment, or none, behaves as before.
- A message typed in the CRM goes from the account named, or else from one of the sender's own. It no
  longer falls back to a site-wide account; a user with none is asked to connect one.
- When the list's account cannot be checked (a failed read), invite-note drafting, lead details and
  the follow-up read use the acting user's own account; the conversation-status read reports
  connection state as unknown. The three lead reads say it could not be checked (lead details only
  when it would otherwise answer "not connected").
- Anyone who may change a list can give it one of their own accounts or clear it. Either id of a
  row on their record is accepted and the list stores Unipile's; before, a legacy row was turned
  down under the id the portal sends.
- Emma `linkedin_outreach` refuses a named account the caller may not use, for every action.
- `POST /api/crm/check-linkedin-connections` takes the account from a list only if the caller can
  read that list.
- Admin assign refuses a malformed id.
- Emma `send-inmail` still sends, but records on a lead only when the caller may change its list.
  `update-conversation-history` refuses otherwise. `withdraw-stale-invitations` still withdraws,
  but records nothing on a named list the caller may not change.
- The org-share guard (disconnect route and Emma `revoke_linkedin_account`) covers every row of the
  user that the revoke would cut off.
- Emma `revoke_linkedin_account` revokes Unipile's id for a legacy row and pauses actions queued
  under any id that goes out of use. For a replaced legacy row it removes the row only and says so.
- The shared profile and company caches ask the provider under the id with surrounding spaces
  removed. A failed or empty lookup is served again only to the same spelling, because the cache key
  lower-cases ids.
- Neither shared lookup cache stores a failure of the account that made the lookup (auth status,
  rate limit, or wording or error type naming a disconnect, credentials, checkpoint, restriction or
  removed account) or a timeout; the next lookup asks the provider. Server and validation faults and
  an unknown target are cached as before. The rule is `isCacheableUnipileLookupFailure`.
- `listUserOwnedUnipileAccountIds` returns both ids of a legacy row, Unipile's first (pass
  `oneNamePerAccount` to count accounts). The CRM sent and received invitation lists and the daily
  quota accept either, and default to Unipile's.

### Assumptions to confirm against the live provider

- A hosted-auth "create" connection always yields a new account whose `created_at` is current.
- An account that is not yet provisioned answers 404, with `status: 404` in a JSON body, not another
  error. The body reading is covered against the real SDK and a local server
  (`unipileAccountLookup.sdk.test.ts`); what the provider actually sends is not.

If either is wrong the symptom is a refused first connection; refusals are logged as
`Refused to add account`.

The error types and wording that mark a lookup failure as the account's own, beyond a 401, 403 or
429 status, have also not been seen from the live provider.

### Not covered

- Account records saved before this change are not re-checked. Whether another customer outside the
  caller's org already holds an id cannot be answered without an index on Unipile id, which is a
  data-plane change. For an account with nothing cached yet, the 30-minute window is what protects it
  across orgs.
- A cached failure cannot be overwritten before it expires, so while one lasts, other spellings of
  the id ask the provider each time.
- Asking the CRM sent-invitation list for a legacy row by its stored id answers an empty list, as
  before: the cache is filed under Unipile's id.
- The lapsed-list refusal needs the list to be named: an Emma send without `list_id` consults no
  list. A send that names the sender's own account still goes. A CRM message that names no account
  goes from the sender's own, because no message path takes its account from a list.
- An account stored under a legacy id is still named by that id when a send names none, as for
  invitations before.
- Sequence steps and the list-wide connection sync still fall back to a site-wide account for a user
  with none of their own, as before.
- In the customer portal (separate repo) the list settings offer to clear an assignment only when
  the assigned account is one of the viewer's own, so a lapsed one can be replaced there but not
  cleared; the API accepts the clear. After a legacy row is assigned the settings do not mark it as
  the list's account, since the list holds Unipile's id.
