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
- Site-wide accounts are usable only for the Emma read actions that fall back to them.
- A `list_id` or `lead_id` from a model must pass `canDestructiveCrmList` before anything is
  written to the lead.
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
  account, not on a teammate's record, and either a provider record created in the last 30 minutes or
  "not found" on every lookup (the provisioning-delay placeholder). Any other lookup failure answers
  503 and the user connects again. Saving an account the user already holds is unchanged.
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

### Assumptions to confirm against the live provider

- A hosted-auth "create" connection always yields a new account whose `created_at` is current.
- An account that is not yet provisioned answers 404, with `status: 404` in a JSON body, not another
  error. The body reading is covered against the real SDK and a local server
  (`unipileAccountLookup.sdk.test.ts`); what the provider actually sends is not.

If either is wrong the symptom is a refused first connection; refusals are logged as
`Refused to add account`.

### Not covered

- Bindings saved before this change are not re-checked. Whether another customer outside the caller's
  org already holds an id cannot be answered without an index on Unipile id, which is a data-plane
  change. The 30-minute window is what protects established accounts across orgs.
- The LinkedIn account stored on a CRM list is checked when it is set, not each time it is used.
