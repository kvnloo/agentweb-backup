/**
 * Call list export: the pure part. Turns leads, sequence enrollments, sent-message records and reply stops into one row per person, with that
 * person's outreach status in plain words, and writes the two CSV files (the call list, and the people who must not be contacted).
 *
 * Nothing here reads a database: callListExportService.ts gathers the records and hands them in, so every rule below is tested without mocks.
 * Where each signal comes from, and why, is in the design doc (call-list-export-design.md, section 2) and in the comments of each reader.
 */
import { isDoNotContact } from '../../utils/leadContactStatus';
import { isPushedToSmartlead } from '../smartleadMarkers';
import { isPushedToLemlist } from '../lemlistMarkers';

/** The most people one export may hold (before the do-not-contact split). Above it the export is refused with a sentence, never cut short. */
export const MAX_PEOPLE = 25_000;
/** How many of the caller's own exports the history shows. */
export const HISTORY_LIMIT = 20;
/** Exported files (names, emails, phones) are deleted this many days after the export, and the export leaves the history then. */
export const EXPORT_RETENTION_DAYS = 90;

export type ValidationWord = 'Valid' | 'Valid (catch-all)' | 'Risky' | 'Invalid' | 'Not checked';
export type Category = 'opted_out' | 'bounced' | 'replied' | 'emailed' | 'waiting' | 'not_emailed';

interface Timed { at: number }
/** `Replied or engaged`: a sequence that stops on a reply, an open or a click stopped, and the record cannot say which one it was. */
interface Reply extends Timed { label: 'Interested' | 'Not interested' | 'Replied' | 'Replied on LinkedIn' | 'Replied or engaged' }
interface OptOut { at?: number; reason: string }
interface Bounce { at?: number; undeliverable: boolean }

/** What one lead (one copy of a person, in one list) says about outreach. Built once per lead; the lead item itself is not kept. */
export interface LeadSignals {
  replies: Reply[];
  optOut?: OptOut;
  bounce?: Bounce;
  stopCopy?: { at?: number; kind: string };
  pushedTo?: 'Smartlead' | 'Lemlist';
}

export interface Validation { word: ValidationWord; at?: number }

/**
 * What the do-not-contact check every send uses (contactGuard.leadAddressVerdicts) says about the person's address across every copy of it in the
 * account, not only the lists exported. `optedOut`: a copy is do-not-contact for a reason other than a bounce. `bounced`: a copy is do-not-contact
 * because the address bounced (or was found undeliverable). `unsure`: so many contacts share the address that not every copy could be seen.
 */
export interface AddressVerdict { optedOut: boolean; bounced: boolean; unsure: boolean }

/** One person (one row). Contact fields: the first non-blank value wins, in the order the copies were read. */
export interface Person {
  key: string;
  email: string;             // as written on the first copy that had one
  firstName: string; lastName: string; title: string; company: string; phone: string; linkedin: string; location: string;
  linkedToHubSpot: boolean;
  lists: string[];
  sequences: string[];
  /** Every copy of the person that was read: list and lead id (a deleted lead has no lead record but keeps its ids). */
  refs: Array<{ listId: string; leadId: string }>;
  signals: LeadSignals[];
  validations: Validation[];
  enrollments: EnrollmentSummary[];
  ledger: Array<{ at: number; id?: string }>;
  stop?: { at?: number; kind: string };
  verdict?: AddressVerdict;
  notes: string[];
}

/** The parts of one enrollment the status needs. `emailSendIds`: provider ids of sends the enrollment recorded (no time is kept for them). */
export interface EnrollmentSummary {
  sequenceId: string;
  sequenceName: string;
  status: string;
  exitReason?: string;
  replyAt?: number;
  replyKind?: string;
  /** The sequence ends an enrollment with `engagement` only for a reply (not an open or a click), so that exit is a reply. */
  engagementIsReply: boolean;
  /** The exit recorded its cause as a reply (`exitCause: { cause: 'reply' }`, written on exits since the reply digest work). */
  exitCauseIsReply: boolean;
  linkedInReplyAt?: number;
  completedAt?: number;
  lastEmailSentAt?: number;
  emailSendIds: string[];
  nextSendAt?: string;
  held: boolean;
  /** The step due next is an email step (or the sequence is not known: then it is taken to be). */
  nextStepIsEmail: boolean;
  hasEmailStepAhead: boolean;
}

const ms = (v: unknown): number | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v !== 'string' || !v) return undefined;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : undefined;
};
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');

/** The form an address is matched under everywhere in the export: trimmed, lower-cased in full. Empty when it is not an address. */
export function emailKey(value: unknown): string {
  const s = str(value).toLowerCase();
  return s.includes('@') && !/\s/.test(s) ? s : '';
}

/**
 * The plain words for a lead's own do-not-contact mark. Never the stored note: it may hold the person's own feedback text or a provider's message.
 */
function optOutWords(lead: any): string {
  if (lead?.contactStatus === 'unsubscribed') return 'Unsubscribed';
  switch (lead?.contactStatusReason) {
    case 'opted-out': return 'Unsubscribed';
    case 'complained': return 'Spam complaint';
    case 'requested-removal': return 'Asked to be removed';
    default: break;
  }
  if (!lead?.contactStatus && lead?.unsubscribedFromGroupEmail === true) return 'Unsubscribed';
  return 'Marked do not contact';
}

/** What one lead item says. Reads the engagements once; keeps only the few signals the status needs. */
export function leadSignals(lead: any): LeadSignals {
  const out: LeadSignals = { replies: [] };
  if (isDoNotContact(lead)) {
    const at = ms(lead?.contactStatusUpdatedAt);
    if (lead?.contactStatusReason === 'bounced') {
      // The validation auto-mark (enrichSoLeadValidation / crmEnrichSo) writes reason "bounced" with this note: the address is undeliverable, nothing bounced.
      out.bounce = { at, undeliverable: str(lead?.contactStatusNote) === 'Email undeliverable' };
    } else {
      out.optOut = { at, reason: optOutWords(lead) };
    }
  }
  const engagements = Array.isArray(lead?.engagements) ? lead.engagements : [];
  for (const e of engagements) {
    const type = str(e?.eventType);
    const at = ms(e?.createdAt);
    if (!type || at === undefined) continue;
    if (type === 'email.received') out.replies.push({ at, label: 'Replied' });
    else if (type === 'lemlist.interested') out.replies.push({ at, label: 'Interested' });
    else if (type === 'lemlist.not_interested') out.replies.push({ at, label: 'Not interested' });
    else if (type === 'email.bounced' && e?.eventData?.soft !== true) out.bounce = out.bounce && !out.bounce.undeliverable ? out.bounce : { at, undeliverable: false };
    else if (type === 'email.unsubscribed') out.optOut = out.optOut ?? { at, reason: 'Unsubscribed' };
  }
  const stop = lead?.outreachStop;
  if (stop && typeof stop === 'object' && typeof stop.kind === 'string') out.stopCopy = { at: ms(stop.at), kind: stop.kind };
  if (isPushedToSmartlead(lead)) out.pushedTo = 'Smartlead';
  else if (isPushedToLemlist(lead)) out.pushedTo = 'Lemlist';
  return out;
}

/**
 * The validation result of a lead in plain words. Only the validator's own record counts (emailTrust.ts rules): a result for another address (the lead was
 * edited since) says nothing. Vendor names, notes and confidence are never read.
 */
export function leadValidation(lead: any): Validation {
  const v = lead?.customFields?.email_validation;
  if (!v || typeof v !== 'object') return { word: 'Not checked' };
  if (typeof v.email === 'string' && v.email.trim().toLowerCase() !== str(lead?.email).toLowerCase()) return { word: 'Not checked' };
  const at = ms(v.checkedAt);
  const checkedAt = at !== undefined && at <= Date.now() + 24 * 3600 * 1000 ? at : undefined;
  if (v.status === 'deliverable') return { word: v.isCatchAll === true ? 'Valid (catch-all)' : 'Valid', at: checkedAt };
  if (v.status === 'undeliverable') return { word: 'Invalid', at: checkedAt };
  if (v.status === 'risky') return { word: 'Risky', at: checkedAt };
  return { word: 'Not checked' };
}

/** Several copies of one address: the newest dated result wins; undated ones lose to dated ones; among equals the stricter one holds (addressTrust rule). */
export function combineValidation(vs: Validation[]): ValidationWord {
  const rank: Record<ValidationWord, number> = { Invalid: 0, Risky: 1, 'Valid (catch-all)': 2, Valid: 3, 'Not checked': 4 };
  const known = vs.filter((v) => v.word !== 'Not checked');
  if (known.length === 0) return 'Not checked';
  known.sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity) || rank[a.word] - rank[b.word]);
  return known[0].word;
}

/** A lead linked to a HubSpot contact by the last sync (the id is not cleared when the contact is deleted in HubSpot: the column says "as of the last sync"). */
export function linkedToHubSpot(lead: any): boolean {
  return !!(str(lead?.syncMetadata?.hubspot_contact_id) || str(lead?.customFields?.hubspot_contact_id));
}

/** The person key of a lead: its address; with none, its LinkedIn profile; with neither, the lead itself (never merged with anyone). */
export function personKey(email: unknown, linkedin: unknown, listId: string, leadId: string): string {
  const e = emailKey(email);
  if (e) return `e:${e}`;
  const li = str(linkedin).toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/\/+$/, '');
  if (li) return `l:${li}`;
  return `id:${listId}:${leadId}`;
}

/** Collects people, merging copies of one person. Keeps nothing of a lead but the projected fields and signals. */
export class PeopleBook {
  private readonly people = new Map<string, Person>();
  get size(): number { return this.people.size; }
  all(): Person[] { return [...this.people.values()]; }
  get(key: string): Person | undefined { return this.people.get(key); }

  /** True when adding this key would take the book past MAX_PEOPLE. */
  wouldOverflow(key: string, max = MAX_PEOPLE): boolean { return !this.people.has(key) && this.people.size >= max; }

  private ensure(key: string): Person {
    let p = this.people.get(key);
    if (!p) {
      p = { key, email: '', firstName: '', lastName: '', title: '', company: '', phone: '', linkedin: '', location: '', linkedToHubSpot: false,
        lists: [], sequences: [], refs: [], signals: [], validations: [], enrollments: [], ledger: [], notes: [] };
      this.people.set(key, p);
    }
    return p;
  }

  /** Adds one lead (a copy of a person in a list). Blank fields are filled from later copies; the first non-blank value stays. */
  addLead(lead: any, listName: string): Person {
    const listId = str(lead?.listId);
    const leadId = str(lead?.leadId);
    const p = this.ensure(personKey(lead?.email, lead?.linkedin, listId, leadId));
    const fill = (field: 'email' | 'firstName' | 'lastName' | 'title' | 'company' | 'phone' | 'linkedin' | 'location', value: unknown) => {
      if (!p[field]) p[field] = str(value);
    };
    fill('email', lead?.email);
    fill('firstName', lead?.firstName);
    fill('lastName', lead?.lastName);
    fill('title', lead?.title);
    fill('company', lead?.company);
    fill('phone', lead?.phone);
    fill('linkedin', lead?.linkedin);
    fill('location', typeof lead?.location === 'string' ? lead.location : lead?.customFields?.location);
    if (linkedToHubSpot(lead)) p.linkedToHubSpot = true;
    if (listName && !p.lists.includes(listName)) p.lists.push(listName);
    p.refs.push({ listId, leadId });
    p.signals.push(leadSignals(lead));
    p.validations.push(leadValidation(lead));
    return p;
  }

  /** A person known only from an enrollment (the lead, or its list, is gone): the address the enrollment holds, and a note. */
  addMissingLead(enrollment: { listId?: unknown; leadId?: unknown; leadEmail?: unknown }, listName: string): Person {
    const listId = str(enrollment.listId);
    const leadId = str(enrollment.leadId);
    const identity = str(enrollment.leadEmail);
    const isEmail = !!emailKey(identity);
    const p = this.ensure(personKey(isEmail ? identity : '', isEmail ? '' : identity, listId, leadId));
    if (isEmail && !p.email) p.email = identity;
    if (!isEmail && identity && !p.linkedin) p.linkedin = identity;
    if (listName && !p.lists.includes(listName)) p.lists.push(listName);
    p.refs.push({ listId, leadId });
    if (!p.notes.includes(NOTE_NOT_IN_CRM)) p.notes.push(NOTE_NOT_IN_CRM);
    return p;
  }
}

export const NOTE_NOT_IN_CRM = 'No longer in your CRM (only the address the sequence used is known)';
export const DELETED_SEQUENCE_NAME = '(deleted sequence)';

/** The parts of one enrollment the status needs, from the stored row and its sequence (absent when the sequence was deleted). */
export function summarizeEnrollment(row: any, sequence: any | null | undefined): EnrollmentSummary {
  const steps: any[] = Array.isArray(sequence?.steps) ? sequence.steps : [];
  const isEmailStep = (s: any) => String(s?.channel ?? 'email').trim().toLowerCase() !== 'linkedin';
  const current = typeof row?.currentStep === 'number' && row.currentStep >= 0 ? row.currentStep : 0;
  const engagement: unknown[] = Array.isArray(sequence?.exitConditions?.onEmailEngagement) ? sequence.exitConditions.onEmailEngagement : [];
  const cause = row?.exitCause && typeof row.exitCause === 'object' ? row.exitCause : {};
  return {
    sequenceId: str(row?.sequenceId),
    sequenceName: str(sequence?.name) || DELETED_SEQUENCE_NAME,
    status: str(row?.status),
    exitReason: str(row?.exitReason) || undefined,
    replyAt: ms(cause.stopAt) ?? ms(cause.at) ?? ms(row?.completedAt),
    replyKind: str(cause.stopKind) || undefined,
    engagementIsReply: engagement.length > 0 && engagement.every((e) => e === 'replied'),
    exitCauseIsReply: str(cause.cause) === 'reply',
    linkedInReplyAt: ms(row?.linkedInReplyAt),
    completedAt: ms(row?.completedAt),
    lastEmailSentAt: ms(row?.lastEmailSentAt),
    emailSendIds: Array.isArray(row?.emailSends) ? row.emailSends.map((s: any) => str(s?.messageId)).filter(Boolean) : [],
    nextSendAt: str(row?.nextSendAt) || undefined,
    held: !!str(row?.heldReason),
    nextStepIsEmail: steps.length === 0 ? true : isEmailStep(steps[current]),
    hasEmailStepAhead: steps.length === 0 ? true : steps.slice(current).some(isEmailStep),
  };
}

export interface PersonStatus {
  category: Category;
  status: string;
  lastEmailed: string;
  emailsSent: number;
  nextScheduled: string;
  repliedOn: string;
  reply: string;
  validation: ValidationWord;
  optOutReason: string;
  optOutSince: string;
  /** Do-not-contact file only: what the reason does and does not mean. */
  optOutNote: string;
  notes: string[];
}

/** How dates are written: YYYY-MM-DD in one time zone (the caller's, sent by the browser; UTC when none was sent or it is not a real zone). */
export interface DateOptions { timeZone?: string }

/** The zone itself when it is a time zone this server knows (IANA name such as America/New_York), else undefined. */
export function knownTimeZone(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim() || value.length > 64) return undefined;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value.trim() }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** A function writing a time (ms) as YYYY-MM-DD in the zone; '' for no time. */
const formats = new Map<string, Intl.DateTimeFormat>();
export function dayWriter(opts: DateOptions = {}): (t: number | undefined) => string {
  const asked = typeof opts.timeZone === 'string' ? opts.timeZone : '';
  let format = formats.get(asked);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', { timeZone: knownTimeZone(asked) ?? 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' });
    if (formats.size > 500) formats.clear();
    formats.set(asked, format);
  }
  const f = format;
  return (t) => {
    if (t === undefined || !Number.isFinite(t)) return '';
    const parts = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The emails we have a record of for one person, and the last one's time. Counted: every send an enrollment recorded (`emailSends`, by message id), and every
 * sent-email record with a provider id that is not one of those (a direct, group or agent send). A record with no id cannot be told apart from a sequence send,
 * so it is not counted (its time still dates the last email). The sent-email record starts late and can miss sends, so a count is a floor, never proof that
 * nothing was sent: the status never rests on its absence.
 */
export function countSends(p: Person): { count: number; last?: number } {
  const ids = new Set<string>();
  for (const e of p.enrollments) for (const id of e.emailSendIds) ids.add(id);
  for (const row of p.ledger) if (row.id) ids.add(row.id);
  const times = [
    ...p.ledger.map((r) => r.at),
    ...p.enrollments.map((e) => e.lastEmailSentAt).filter((t): t is number => t !== undefined),
  ];
  return { count: ids.size, last: times.length ? Math.max(...times) : undefined };
}

export const REASON_UNSUBSCRIBED = 'Unsubscribed';
const REASON_OTHER_COPY = 'Opted out or marked do not contact in another list';
const REASON_UNSURE = 'Could not be checked against your do-not-contact records';
const NOTE_EMAIL_ONLY = 'Unsubscribed from email. That is not a phone opt-out, but they are kept off the call list to be safe: check with your team before calling.';
const NOTE_UNSURE = 'So many contacts share this address that not all of them could be checked, so this person is kept off the call list to be safe.';
const NOTE_ENGAGED = 'The sequence stopped after a reply, an open or a click; the record does not say which.';

/** The person's outreach status. Strongest first: opted out, bounced, replied, emailed, waiting for the first email, not emailed. */
export function decideStatus(p: Person, opts: DateOptions = {}): PersonStatus {
  const day = dayWriter(opts);
  const notes = [...p.notes];
  const validation = combineValidation(p.validations);
  const sends = countSends(p);

  // Opted out / do not contact (not a bounce). Any copy of the person, any source: the strongest mark holds.
  const optOuts: OptOut[] = [];
  for (const s of p.signals) if (s.optOut) optOuts.push(s.optOut);
  for (const s of p.signals) if (s.stopCopy?.kind === 'asked_to_stop') optOuts.push({ at: s.stopCopy.at, reason: 'Asked us to stop' });
  if (p.stop?.kind === 'asked_to_stop') optOuts.push({ at: p.stop.at, reason: 'Asked us to stop' });
  for (const e of p.enrollments) {
    if (e.status === 'unsubscribed') optOuts.push({ at: e.completedAt, reason: REASON_UNSUBSCRIBED });
    if (e.exitReason === 'replied' && e.replyKind === 'asked_to_stop') optOuts.push({ at: e.replyAt, reason: 'Asked us to stop' });
  }
  // The account-wide check (every copy of the address, also in lists not exported, also teammates' lists). Undated, so a dated reason of a copy read here wins.
  if (p.verdict?.optedOut && optOuts.length === 0) optOuts.push({ reason: REASON_OTHER_COPY });
  if (p.verdict?.unsure && optOuts.length === 0) optOuts.push({ reason: REASON_UNSURE });

  const bounces: Bounce[] = [];
  for (const s of p.signals) if (s.bounce) bounces.push(s.bounce);
  for (const e of p.enrollments) if (e.status === 'bounced') bounces.push({ at: e.completedAt, undeliverable: false });
  if (p.verdict?.bounced && bounces.length === 0) bounces.push({ undeliverable: false });

  const replies: Reply[] = [];
  for (const s of p.signals) {
    replies.push(...s.replies);
    if (s.stopCopy && s.stopCopy.kind !== 'asked_to_stop') replies.push({ at: s.stopCopy.at ?? 0, label: s.stopCopy.kind === 'not_interested' ? 'Not interested' : 'Replied' });
  }
  if (p.stop && p.stop.kind !== 'asked_to_stop') replies.push({ at: p.stop.at ?? 0, label: p.stop.kind === 'not_interested' ? 'Not interested' : 'Replied' });
  for (const e of p.enrollments) {
    if (e.exitReason === 'replied' && e.replyKind !== 'asked_to_stop') replies.push({ at: e.replyAt ?? 0, label: e.replyKind === 'not_interested' ? 'Not interested' : 'Replied' });
    // An engagement exit: a reply when the exit says so, or (older rows, no cause) when the sequence stops on replies alone. Otherwise it may have been an
    // open or a click: shown as such, never hidden and never called a reply.
    if (e.exitReason === 'engagement') {
      replies.push({ at: e.replyAt ?? e.completedAt ?? 0, label: e.exitCauseIsReply || e.engagementIsReply ? 'Replied' : 'Replied or engaged' });
    }
    if (e.linkedInReplyAt !== undefined) replies.push({ at: e.linkedInReplyAt, label: 'Replied on LinkedIn' });
  }

  const pushed = p.signals.map((s) => s.pushedTo).find(Boolean);
  if (pushed && sends.count === 0 && sends.last === undefined) notes.push(`In a ${pushed} campaign: ${pushed} sends those emails and AgentWeb has no record of them`);

  const base = {
    lastEmailed: day(sends.last), emailsSent: sends.count, nextScheduled: '', repliedOn: '', reply: '', validation, optOutReason: '', optOutSince: '', optOutNote: '', notes,
  };

  if (optOuts.length > 0) {
    // The reason shown is the latest dated one (an undated one only when none is dated).
    const pick = [...optOuts].sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity))[0];
    const optOutNote = pick.reason === REASON_UNSUBSCRIBED ? NOTE_EMAIL_ONLY : pick.reason === REASON_UNSURE ? NOTE_UNSURE : '';
    return { ...base, category: 'opted_out', status: 'Opted out – do not contact', optOutReason: pick.reason, optOutSince: day(pick.at), optOutNote };
  }

  // A real reply says more than "replied or engaged"; a labelled reply (Interested / Not interested) more than a bare "replied" of the same person.
  const byTime = (a: Reply, b: Reply) => b.at - a.at;
  const real = replies.filter((r) => r.label !== 'Replied or engaged').sort(byTime);
  const labelled = real.filter((r) => r.label === 'Interested' || r.label === 'Not interested')[0];
  const latestReply = real[0] ?? [...replies].sort(byTime)[0];
  const replyWords = latestReply ? (labelled?.label ?? latestReply.label) : '';
  const replyDay = latestReply && latestReply.at > 0 ? day(latestReply.at) : '';
  const withReply = latestReply ? { repliedOn: replyDay, reply: replyWords } : {};
  if (replyWords === 'Replied or engaged') notes.push(NOTE_ENGAGED);

  if (bounces.length > 0) {
    const undeliverable = bounces.every((b) => b.undeliverable);
    return { ...base, ...withReply, category: 'bounced', status: undeliverable ? 'Do not email – address undeliverable' : 'Bounced – do not email' };
  }

  // Next email: the earliest scheduled email step of an active enrollment that still has one.
  const active = p.enrollments.filter((e) => e.status === 'active' && e.hasEmailStepAhead);
  const scheduled = active.filter((e) => !e.held && e.nextStepIsEmail && e.nextSendAt).map((e) => e.nextSendAt as string).sort()[0];
  const nextScheduled = scheduled ? day(ms(scheduled)) : active.length > 0 ? (active.every((e) => e.held) ? 'On hold' : 'After a LinkedIn step') : '';

  if (latestReply) {
    const status = replyWords === 'Replied or engaged'
      ? `Replied or engaged${replyDay ? ` – ${replyDay}` : ''}`
      : `Replied${replyDay ? ` – ${replyDay}` : ''}, ${replyWords}`;
    return { ...base, ...withReply, nextScheduled, category: 'replied', status };
  }
  if (sends.count > 0 || sends.last !== undefined) {
    const parts = [sends.last !== undefined ? `last ${day(sends.last)}` : '', sends.count > 0 ? plural(sends.count, 'email', 'emails') : ''].filter(Boolean);
    return { ...base, nextScheduled, category: 'emailed', status: `Emailed – ${parts.join(', ')}` };
  }
  if (active.length > 0) {
    const when = scheduled ? `scheduled ${day(ms(scheduled))}` : nextScheduled === 'On hold' ? 'on hold' : 'after a LinkedIn step';
    return { ...base, nextScheduled, category: 'waiting', status: `Waiting for first email – ${when}` };
  }
  return { ...base, category: 'not_emailed', status: 'Not emailed' };
}

// ─── CSV ──────────────────────────────────────────────────────────────────────

/**
 * A phone number as people write it: digits, spaces, + ( ) . - and an extension (x 12, ext. 12). Such a value cannot run anything in a spreadsheet, and a
 * dialer importing the file needs it exactly as written, so it is never prefixed. It must hold a digit and may not start with a tab or a line break.
 */
const MAX_PHONE_LENGTH = 40;
const PHONE_SHAPED = /^ *[+(]?[0-9 ().+-]*[0-9][0-9 ().+-]*(?:(?:x|ext\.?|extension) *[0-9]+)? *$/i;

/**
 * One CSV cell. A value a spreadsheet would run as a formula (first character, or first after leading spaces, is = + - @; or it starts with a tab or a
 * carriage return) is turned into text with a leading apostrophe, unless it is shaped like a phone number (above). Every cell is quoted, quotes doubled;
 * NUL characters are dropped.
 */
export function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? '' : String(value);
  s = s.replace(/\u0000/g, '');
  if ((/^[\t\r]/.test(s) || /^\s*[=+\-@]/.test(s)) && !(s.length <= MAX_PHONE_LENGTH && PHONE_SHAPED.test(s))) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export const csvRow = (cells: unknown[]): string => cells.map(csvCell).join(',');

export const CALL_LIST_COLUMNS = [
  'First name', 'Last name', 'Title', 'Company', 'Email', 'Phone', 'LinkedIn', 'Location', 'List', 'Sequence',
  'Outreach status', 'Last emailed', 'Emails we have a record of', 'Next email scheduled', 'Replied on', 'Reply', 'Email check', 'Linked to HubSpot', 'Notes',
] as const;

export const DO_NOT_CONTACT_COLUMNS = [
  'First name', 'Last name', 'Title', 'Company', 'Email', 'Phone', 'LinkedIn', 'List', 'Sequence', 'Do not contact because', 'Since', 'Notes',
] as const;

export function callListCells(p: Person, s: PersonStatus): unknown[] {
  return [
    p.firstName, p.lastName, p.title, p.company, p.email, p.phone, p.linkedin, p.location, p.lists.join('; '), p.sequences.join('; '),
    s.status, s.lastEmailed, s.emailsSent > 0 ? s.emailsSent : '', s.nextScheduled, s.repliedOn, s.reply, s.validation, p.linkedToHubSpot ? 'Yes' : '',
    s.notes.join('; '),
  ];
}

export function doNotContactCells(p: Person, s: PersonStatus): unknown[] {
  return [p.firstName, p.lastName, p.title, p.company, p.email, p.phone, p.linkedin, p.lists.join('; '), p.sequences.join('; '), s.optOutReason, s.optOutSince, s.optOutNote];
}

/** The two files' text: UTF-8 with a byte order mark (spreadsheets then read accents and other scripts right), CRLF line ends. */
export function buildCsvFiles(people: Person[], opts: DateOptions = {}): { callList: string; doNotContact: string; callListRows: number; doNotContactRows: number; byCategory: Record<Category, number> } {
  const call: string[] = [csvRow([...CALL_LIST_COLUMNS])];
  const dnc: string[] = [csvRow([...DO_NOT_CONTACT_COLUMNS])];
  const byCategory: Record<Category, number> = { opted_out: 0, bounced: 0, replied: 0, emailed: 0, waiting: 0, not_emailed: 0 };
  for (const p of people) {
    const s = decideStatus(p, opts);
    byCategory[s.category]++;
    if (s.category === 'opted_out') dnc.push(csvRow(doNotContactCells(p, s)));
    else call.push(csvRow(callListCells(p, s)));
  }
  const BOM = '\uFEFF';
  return {
    callList: BOM + call.join('\r\n') + '\r\n',
    doNotContact: BOM + dnc.join('\r\n') + '\r\n',
    callListRows: call.length - 1,
    doNotContactRows: dnc.length - 1,
    byCategory,
  };
}
