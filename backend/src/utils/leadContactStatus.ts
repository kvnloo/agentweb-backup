/**
 * Utility for lead contact status checks.
 * Provides a single source of truth for determining if a lead should not be contacted,
 * with backward compatibility for the legacy `unsubscribedFromGroupEmail` flag.
 */

export type ContactStatus = 'active' | 'do-not-contact' | 'unsubscribed';
export type ContactStatusReason = 'opted-out' | 'bounced' | 'requested-removal' | 'admin-flagged' | 'compliance' | 'other';

/**
 * Returns true if the lead should NOT be contacted (email, LinkedIn, etc.).
 * Checks the new contactStatus field first, then falls back to the legacy unsubscribedFromGroupEmail flag.
 */
export function isDoNotContact(lead: any): boolean {
  if (lead.contactStatus === 'do-not-contact' || lead.contactStatus === 'unsubscribed') {
    return true;
  }
  // Backward compat: legacy flag without new contactStatus
  if (!lead.contactStatus && lead.unsubscribedFromGroupEmail === true) {
    return true;
  }
  return false;
}

/** The note the email-validation auto-mark writes (enrichSoLeadValidation, crmEnrichSo): the address failed validation, nothing bounced. */
const VALIDATION_NOTE = /^Email (undeliverable|risky|invalid|unknown)$/;
/**
 * The note an import writes when it copies an existing do-not-contact mark onto a new copy of the address (leadImportFollowups): it carries the source's
 * reason but stamps the importing user. The source copy is still in the account, so a stale opt-out there still counts on its own.
 */
const INHERITED_NOTE = /^Inherited on import:/;

/**
 * A do-not-contact mark that is a bounce (the address is dead; the phone may still be called), as opposed to an opt-out. Only status `do-not-contact` with
 * reason `bounced`, and only when a machine wrote it: every bounce writer stamps `contactStatusUpdatedBy: 'system'` (or, older rows, nothing), and the
 * validation auto-mark stamps the user with the note `Email <status>`, and an import that copies a bounce onto a new copy stamps the user with the note
 * `Inherited on import: ...`. A person re-marking the lead keeps an earlier reason when they give none, so
 * `bounced` written by a person is read as an opt-out. Unclear means opt-out: the person stays off the call list.
 *
 * Read only by the call list export (and contactGuard's export-only `optedOut`). No send decision depends on it: isDoNotContact blocks every such lead.
 */
export function isBounceMark(lead: any): boolean {
  if (lead?.contactStatus !== 'do-not-contact' || lead?.contactStatusReason !== 'bounced') return false;
  const by = lead?.contactStatusUpdatedBy;
  const note = String(lead?.contactStatusNote ?? '');
  return by === undefined || by === null || by === '' || by === 'system' || VALIDATION_NOTE.test(note) || INHERITED_NOTE.test(note);
}

/**
 * The reason and note to write when a person sets do-not-contact or unsubscribed without giving a reason. An earlier `bounced` reason (and its note) is
 * replaced, so the record no longer reads as a bounce: the person asked for this. Otherwise nothing (the stored reason stays, as before).
 */
export function staleBounceReasonUpdate(
  existing: any, contactStatus: string, givenReason: unknown, givenNote: unknown,
): { contactStatusReason?: ContactStatusReason; contactStatusNote?: null } {
  if (givenReason || (contactStatus !== 'do-not-contact' && contactStatus !== 'unsubscribed')) return {};
  if (existing?.contactStatusReason !== 'bounced') return {};
  return { contactStatusReason: 'admin-flagged', ...(givenNote ? {} : { contactStatusNote: null }) };
}

/**
 * Returns a human-readable reason why a lead is flagged as do-not-contact.
 */
export function getDoNotContactReason(lead: any): string | null {
  if (!isDoNotContact(lead)) return null;

  if (lead.contactStatus === 'do-not-contact' || lead.contactStatus === 'unsubscribed') {
    const status = lead.contactStatus === 'unsubscribed' ? 'Unsubscribed' : 'Do Not Contact';
    const reason = lead.contactStatusReason ? ` (${lead.contactStatusReason})` : '';
    const note = lead.contactStatusNote ? `: ${lead.contactStatusNote}` : '';
    return `${status}${reason}${note}`;
  }

  // Legacy flag
  return 'Unsubscribed from group email';
}
