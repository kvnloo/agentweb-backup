/**
 * ENG-3401 (B1-M): every customer-facing word about a lead held because a mailbox, a LinkedIn account or our own reply record could not be read.
 * All of it is DRAFT wording that needs the owner's approval before it ships (design v2.4, PR 2 "Owner email [OWNER]"). Kept in this one file so it can be
 * reviewed and changed in one place.
 *
 * One deliberate difference from the design's text: the design says "your LinkedIn account" and "Reconnect LinkedIn"; here it is "LinkedIn Outreach" (the
 * Unipile connection that sequences read and write through). The portal lists two LinkedIn connections, and a customer told "LinkedIn" reconnects the
 * posting one (the owner's standing rule for customer-facing text).
 */
import type { MailFailureCls, MailFailureProvider } from './mailFailureClass';

/** What the customer reads for a mailbox when its address could not be read from the connected-account record (never an opaque account id). */
export const FALLBACK_MAILBOX_LABEL = 'your connected mailbox';
export const LINKEDIN_LABEL = 'your LinkedIn Outreach account';

/**
 * The label for an account before (or without) the connected-account lookup: LinkedIn has its own; a mailbox gets the fallback. The worker replaces a mailbox's
 * fallback with the address on the connected-account record when it can read one (labelFromAccountRecord).
 */
export function mailboxLabel(provider: MailFailureProvider | 'none' | string): string {
  return provider === 'linkedin' ? LINKEDIN_LABEL : FALLBACK_MAILBOX_LABEL;
}

/** The mailbox address on a connected-account record, as a label: one plain address of at most 120 characters, else the fallback. */
export function labelFromAccountRecord(record: { config?: any; account_name?: unknown } | null | undefined): string {
  const plain = (v: unknown) => {
    const t = typeof v === 'string' ? v.trim() : '';
    return /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(t) && t.length <= 120 ? t : '';
  };
  return plain(record?.config?.email) || plain(record?.account_name) || FALLBACK_MAILBOX_LABEL;
}

/** One problem to tell the owner about: its class, the kind of account, and the account's label. No lead count (design v2.4: a first count is too low). */
export interface MailboxHoldToTell { cls: MailFailureCls; provider: MailFailureProvider | 'none'; label: string }
export interface MailboxHoldEmailPart { sequenceName: string; holds: MailboxHoldToTell[] }

/** The paragraph for one problem in one sequence (design v2.4 wording, with "LinkedIn Outreach" as above). */
export function mailboxHoldLine(sequenceName: string, hold: MailboxHoldToTell): string {
  const name = sequenceName;
  const mailbox = hold.label;
  if (hold.cls === 'reply_record_unavailable') {
    return `Leads in "${name}" have been on hold for over a day because of a problem on our side checking our record of replies. Nothing is sent to them. We've been alerted; you don't need to do anything.`;
  }
  if (hold.cls === 'message') {
    return hold.provider === 'linkedin'
      ? `Some leads in "${name}" have been on hold for over a day because we can't read your LinkedIn conversation with them. Nothing more is sent to them. You can end the sequence for them on the sequence page.`
      : `Some leads in "${name}" have been on hold for over a day because an email we sent them can't be checked for a reply (it was deleted, or a delivery notice can't be read). Nothing more is sent to them. You can end the sequence for them on the sequence page.`;
  }
  if (hold.provider === 'linkedin') {
    return `Leads in "${name}" have been on hold for over a day because we can't read ${LINKEDIN_LABEL}. Nothing is sent to them. Reconnect LinkedIn Outreach in Settings > Connected accounts.`;
  }
  if (hold.cls === 'disconnected') {
    return `Leads in "${name}" that were emailed from ${mailbox} are on hold because we can't read ${mailbox}. It needs reconnecting, it was connected without permission to read mail, or the mailbox can't be reached. Nothing is sent to them until we can read it: open Settings > Connected accounts and reconnect ${mailbox}.`;
  }
  return `Leads in "${name}" that were emailed from ${mailbox} have been on hold for over a day; the latest problem is that ${mailbox}'s provider keeps failing when we check for replies. Nothing is sent to them. We keep trying; if it doesn't clear, you can end the sequence for them on the sequence page.`;
}

export const MAILBOX_HOLD_EMAIL_FOOTER = 'We email you once about each problem, and at most once a week about the same problem.';

/** Whether a problem names a mailbox or account in the subject (our reply record does not; nor does one email's message problem, or a send with no mailbox). */
const namesAccount = (h: MailboxHoldToTell) => h.provider !== 'none' && h.cls !== 'reply_record_unavailable' && !(h.cls === 'message' && h.provider !== 'linkedin');

/**
 * The subject. The design gives two: one sequence (naming its mailbox) and several sequences. NOT in the design, flagged for the owner: one sequence whose
 * problems name no mailbox (our reply record; a message problem), and one sequence with several mailboxes.
 */
export function mailboxHoldSubject(parts: MailboxHoldEmailPart[]): string {
  if (parts.length > 1) return `${parts.length} of your sequences are waiting: we can't check your mailboxes for replies`;
  const [part] = parts;
  const labels = [...new Set(part.holds.filter(namesAccount).map((h) => h.label))];
  if (labels.length === 1) return `Your sequence "${part.sequenceName}" is waiting: we can't check ${labels[0]} for replies`;
  if (labels.length === 0) return `Your sequence "${part.sequenceName}" is waiting: we can't check some leads for replies`;
  return `Your sequence "${part.sequenceName}" is waiting: we can't check your mailboxes for replies`;
}

/** The whole email, as paragraphs (the worker sends them as text and as escaped HTML). */
export function mailboxHoldEmail(parts: MailboxHoldEmailPart[]): { subject: string; paragraphs: string[] } {
  return {
    subject: mailboxHoldSubject(parts),
    // Busy and unknown on one mailbox are two problems with one text: said once.
    paragraphs: [...new Set(parts.flatMap((p) => p.holds.map((h) => mailboxHoldLine(p.sequenceName, h)))), MAILBOX_HOLD_EMAIL_FOOTER],
  };
}
