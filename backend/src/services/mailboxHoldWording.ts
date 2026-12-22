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
/** B1-M: one problem and every sequence of the owner's it holds leads in (one email per problem, not per sequence: coordinator, 2026-12-20). */
export interface MailboxHoldProblem { hold: MailboxHoldToTell; sequenceNames: string[] }

/** How many sequence names a paragraph lists before "and N more". */
const NAMES_LISTED = 5;

/** The sequences a paragraph is about, quoted: "A"; "A" and "B"; "A", "B" and "C"; past five, "and N more sequences". NOT in the design (owner approval). */
export function sequenceNameList(names: string[]): string {
  const quoted = [...new Set(names)].map((n) => `"${n}"`);
  if (quoted.length <= 1) return quoted[0] ?? '""';
  if (quoted.length > NAMES_LISTED) return `${quoted.slice(0, NAMES_LISTED).join(', ')} and ${quoted.length - NAMES_LISTED} more sequences`;
  return `${quoted.slice(0, -1).join(', ')} and ${quoted[quoted.length - 1]}`;
}

/** The paragraph for one problem (design v2.4 wording, with "LinkedIn Outreach" as above); `sequenceNames`: the sequences it holds leads in. */
export function mailboxHoldLine(sequenceNames: string | string[], hold: MailboxHoldToTell): string {
  const names = sequenceNameList(typeof sequenceNames === 'string' ? [sequenceNames] : sequenceNames);
  const mailbox = hold.label;
  if (hold.cls === 'reply_record_unavailable') {
    return `Leads in ${names} have been on hold for over a day because of a problem on our side checking our record of replies. Nothing is sent to them. We've been alerted; you don't need to do anything.`;
  }
  if (hold.cls === 'message') {
    return hold.provider === 'linkedin'
      ? `Some leads in ${names} have been on hold for over a day because we can't read your LinkedIn conversation with them. Nothing more is sent to them. You can end the sequence for them on the sequence page.`
      : `Some leads in ${names} have been on hold for over a day because an email we sent them can't be checked for a reply (it was deleted, or a delivery notice can't be read). Nothing more is sent to them. You can end the sequence for them on the sequence page.`;
  }
  if (hold.provider === 'linkedin') {
    return `Leads in ${names} have been on hold for over a day because we can't read ${LINKEDIN_LABEL}. Nothing is sent to them. Reconnect LinkedIn Outreach in Settings > Connected accounts.`;
  }
  if (hold.cls === 'disconnected') {
    return `Leads in ${names} that were emailed from ${mailbox} are on hold because we can't read ${mailbox}. It needs reconnecting, it was connected without permission to read mail, or the mailbox can't be reached. Nothing is sent to them until we can read it: open Settings > Connected accounts and reconnect ${mailbox}.`;
  }
  return `Leads in ${names} that were emailed from ${mailbox} have been on hold for over a day; the latest problem is that ${mailbox}'s provider keeps failing when we check for replies. Nothing is sent to them. We keep trying; if it doesn't clear, you can end the sequence for them on the sequence page.`;
}

export const MAILBOX_HOLD_EMAIL_FOOTER = 'We email you once about each problem, and at most once a week about the same problem.';

/** Whether a problem names a mailbox or account in the subject (our reply record does not; nor does one email's message problem, or a send with no mailbox). */
const namesAccount = (h: MailboxHoldToTell) => h.provider !== 'none' && h.cls !== 'reply_record_unavailable' && !(h.cls === 'message' && h.provider !== 'linkedin');

/**
 * The subject. The design gives two: one sequence naming its mailbox ("Your sequence "Q1" is waiting: we can't check a@x.com for replies") and several
 * sequences ("3 of your sequences are waiting: we can't check your mailboxes for replies"). NOT in the design, for the owner's approval: one sequence whose
 * problems name no mailbox ("…we can't check some leads for replies"), one sequence with several mailboxes ("…we can't check your mailboxes for replies"),
 * several sequences on one mailbox ("3 of your sequences are waiting: we can't check a@x.com for replies") and several sequences naming no mailbox
 * ("3 of your sequences are waiting: we can't check some leads for replies").
 * A mailbox is named only when it is the only one the email is about: a one-message problem on another mailbox makes it "your mailboxes" too (live test,
 * 2026-12-20). A message problem whose mailbox is not known (a send with no mailbox account) is not counted as another mailbox.
 */
export function mailboxHoldSubject(problems: MailboxHoldProblem[]): string {
  const sequences = [...new Set(problems.flatMap((p) => p.sequenceNames))];
  const labels = [...new Set(problems.map((p) => p.hold).filter(namesAccount).map((h) => h.label))];
  // Every mailbox the email is about, also those of one-message problems (which never name themselves in the subject).
  const mailboxes = new Set([...labels, ...problems.map((p) => p.hold)
    .filter((h) => h.cls === 'message' && h.provider !== 'none' && h.label !== FALLBACK_MAILBOX_LABEL).map((h) => h.label)]);
  const what = labels.length === 0 ? 'some leads' : labels.length === 1 && mailboxes.size === 1 ? labels[0] : 'your mailboxes';
  if (sequences.length > 1) return `${sequences.length} of your sequences are waiting: we can't check ${what} for replies`;
  return `Your sequence "${sequences[0] ?? ''}" is waiting: we can't check ${what} for replies`;
}

/** The whole email, as paragraphs (the worker sends them as text and as escaped HTML). */
export function mailboxHoldEmail(problems: MailboxHoldProblem[]): { subject: string; paragraphs: string[] } {
  return {
    subject: mailboxHoldSubject(problems),
    // Two problems with one text (busy and unknown keyed apart before 2026-12-20; LinkedIn account classes) are said once.
    paragraphs: [...new Set(problems.map((p) => mailboxHoldLine(p.sequenceNames, p.hold))), MAILBOX_HOLD_EMAIL_FOOTER],
  };
}
