/**
 * Call list export: the pure part. Turns leads, sequence enrollments, sent-message records and reply stops into one row per person, with that
 * person's outreach status in plain words, and writes the two CSV files (the call list, and the people who must not be contacted).
 *
 * Nothing here reads a database: callListExportService.ts gathers the records and hands them in, so every rule below is tested without mocks.
 * Where each signal comes from, and why, is in the design doc (call-list-export-design.md, section 2) and in the comments of each reader.
 */
import { isBounceMark, isDoNotContact } from '../../utils/leadContactStatus';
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

/**
 * One person (one row). Copies of a person are merged when they share an email address or a LinkedIn profile, and a copy with neither (only a phone) joins
 * the person with the same phone number; so an opt-out on any copy read here reaches the row. Contact fields: the first non-blank value wins, in the order
 * the copies were read.
 */
export interface Person {
  key: string;
  email: string;             // as written on the first copy that had one
  /** Every address of the person (matched form), in the order seen: the account-wide check, stops, sequences and sent emails are matched on all of them. */
  emails: string[];
  /** Every phone (last ten digits) of the person's copies: the first is in the row, all are checked for a number shared with an opted-out person. */
  phones: string[];
  firstName: string; lastName: string; title: string; company: string; phone: string; linkedin: string; location: string;
  linkedToHubSpot: boolean;
  lists: string[];
  sequences: string[];
  /** Every copy of the person that was read: list and lead id (a deleted lead has no lead record but keeps its ids). */
  refs: Array<{ listId: string; leadId: string }>;
  signals: LeadSignals[];
  validations: Validation[];
  enrollments: EnrollmentSummary[];
  /** Sent-email records. `own`: sent by the caller (counted); a teammate's send only dates the last email. */
  ledger: Array<{ at: number; id?: string; own: boolean }>;
  stop?: { at?: number; kind: string };
  verdict?: AddressVerdict;
  notes: string[];
  /** Internal: every copy so far had neither an address nor a LinkedIn profile (it was matched by phone only). */
  phoneOnly: boolean;
  /** Internal: this record was merged into another one (follow it). */
  mergedInto?: Person;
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
  /** An engagement exit could be a reply: the sequence also stops on replies (or its settings are not known). */
  engagementMayBeReply: boolean;
  /**
   * What the exit recorded as its cause: `reply` for `exitCause.cause` 'reply' or 'reply_rule' (label from `stopKind`), `open_or_click` for 'open' or
   * 'click' (not a reply). Undefined for older rows with no cause.
   */
  exitCauseKind?: 'reply' | 'open_or_click';
  /** The sequence is the caller's own. A teammate's sequence is not named, and its sends are not counted (only dated). */
  own: boolean;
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

/**
 * The form an address is matched under everywhere in the export: trimmed, one pair of angle brackets removed, lower-cased in full. The same rule as the
 * reply-stop store's stopAddress, so a lead stored as `<a@b.com>` finds its stop. Empty when it is not an address.
 */
export function emailKey(value: unknown): string {
  const raw = str(value);
  if (!raw || raw.length > 320) return '';
  const inner = raw.startsWith('<') && raw.endsWith('>') ? raw.slice(1, -1).trim() : raw;
  return /^[^\s@<>",;()]+@[^\s@<>",;()]+$/.test(inner) ? inner.toLowerCase() : '';
}

/** The addresses in a stored recipient value, which may be `"Name <a@x.com>"` or `"a@x.com, b@y.com"` (sent-email records keep to/cc as given). */
export function recipientAddresses(value: unknown): string[] {
  const text = typeof value === 'string' ? value.slice(0, 2000) : '';
  const found = text.match(/[^\s<>",;()]+@[^\s<>",;()]+/g) ?? [];
  return [...new Set(found.map(emailKey).filter(Boolean))];
}

/** Profile slugs that are filler, not a person (a missing identifier is stored as /in/undefined/). */
const PLACEHOLDER_SLUGS = new Set(['undefined', 'null', 'none', 'na', 'n-a', 'n/a', 'unknown', 'nil', '-', '_']);

/** A LinkedIn profile URL in one form: no scheme, no www or country subdomain, no query or fragment, no trailing slash, lower case. */
export function linkedInKey(value: unknown): string {
  // Only a personal profile identifies a person: /in/<slug>, /pub/<slug>/..., or a Sales Navigator lead. A placeholder (N/A, none), the bare site, /in/
  // with no slug, or a company, school or showcase page is shared by many people and gives no key.
  const s = str(value).toLowerCase().replace(/^https?:\/\//, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
  const decode = (v: string) => { try { return decodeURIComponent(v).trim(); } catch { return v.trim(); } };
  const profile = s.match(/^(?:(?:www|[a-z]{2})\.)?linkedin\.com\/(in|pub)\/([^/\s]+)((?:\/[^/\s]+)*)$/);
  if (profile) {
    const slug = decode(profile[2]);
    // A placeholder slug (a missing identifier written as /in/undefined/, or a filler value) is shared by many people: no key.
    if (!/[\p{L}\p{N}]/u.test(slug) || PLACEHOLDER_SLUGS.has(slug)) return '';
    return `${profile[1]}/${slug}${profile[1] === 'pub' ? profile[3] : ''}`;
  }
  const lead = s.match(/^(?:www\.)?linkedin\.com\/sales\/(?:lead|people)\/([^/,\s]+)/);
  return lead && lead[1].length >= 5 ? `sales/${lead[1]}` : '';
}

/** A person's name in one form for matching copies: letters and digits of first and last name, lower case. Empty when either is blank. */
export function nameKey(first: unknown, last: unknown): string {
  const norm = (v: unknown) => str(v).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]/gu, '');
  const f = norm(first), l = norm(last);
  return f && l ? `${f}|${l}` : '';
}

/** A phone number's last ten digits (country code and formatting ignored, an extension dropped); empty below seven digits. */
export function phoneKey(value: unknown): string {
  const digits = str(value).replace(/(?:x|ext\.?|extension) *[0-9]+ *$/i, '').replace(/[^0-9]/g, '');
  return digits.length >= 7 ? digits.slice(-10) : '';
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

/** A bounce, not an opt-out (rule in utils/leadContactStatus: do-not-contact + bounced, written by a machine). */
export { isBounceMark };

/** What one lead item says. Reads the engagements once; keeps only the few signals the status needs. */
export function leadSignals(lead: any): LeadSignals {
  const out: LeadSignals = { replies: [] };
  if (isDoNotContact(lead)) {
    const at = ms(lead?.contactStatusUpdatedAt);
    if (isBounceMark(lead)) {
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

/** Collects people, merging copies of one person (see Person). Keeps nothing of a lead but the projected fields and signals. */
export class PeopleBook {
  private readonly people = new Map<string, Person>();
  /** `e:<address>`, `l:<linkedin>`, `p:<phone>`, `id:<list>:<lead>` -> the person (follow mergedInto). */
  private readonly aliases = new Map<string, Person>();
  /**
   * Phone lookups (a shared number, a switchboard, is never enough to merge people on its own), each one key, so a number shared by thousands costs
   * nothing: `pa:<phone>|<name>` a person with an address, `pp:<phone>|<name>` a phone-only person, `po:<phone>` the first phone-only person, `pb:<phone>`
   * the first phone-only person with no name. Entries may be stale after a merge: phoneOnly is checked when read.
   */
  private readonly phoneIndex = new Map<string, Person>();
  private seq = 0;
  get size(): number { return this.people.size; }
  all(): Person[] { return [...this.people.values()]; }
  /** The person a key belongs to (an address as `e:<address>`), after any merge. */
  get(key: string): Person | undefined { const p = this.aliases.get(key); return p ? this.resolve(p) : undefined; }
  /** The record a person was merged into, or itself. */
  resolve(p: Person): Person { let q = p; while (q.mergedInto) q = q.mergedInto; return q; }

  private create(): Person {
    const key = `p${++this.seq}`;
    const p: Person = { key, email: '', emails: [], phones: [], firstName: '', lastName: '', title: '', company: '', phone: '', linkedin: '', location: '', linkedToHubSpot: false,
      lists: [], sequences: [], refs: [], signals: [], validations: [], enrollments: [], ledger: [], notes: [], phoneOnly: true };
    this.people.set(key, p);
    return p;
  }

  /** Folds `other` into `into` (the one read first stays). */
  private merge(into: Person, other: Person): Person {
    if (into === other) return into;
    for (const f of ['email', 'firstName', 'lastName', 'title', 'company', 'phone', 'linkedin', 'location'] as const) if (!into[f]) into[f] = other[f];
    for (const e of other.emails) if (!into.emails.includes(e)) into.emails.push(e);
    for (const ph of other.phones) if (!into.phones.includes(ph)) into.phones.push(ph);
    for (const l of other.lists) if (!into.lists.includes(l)) into.lists.push(l);
    for (const q of other.sequences) if (!into.sequences.includes(q)) into.sequences.push(q);
    for (const n of other.notes) if (!into.notes.includes(n)) into.notes.push(n);
    into.refs.push(...other.refs); into.signals.push(...other.signals); into.validations.push(...other.validations);
    into.enrollments.push(...other.enrollments); into.ledger.push(...other.ledger);
    into.linkedToHubSpot = into.linkedToHubSpot || other.linkedToHubSpot;
    into.phoneOnly = into.phoneOnly && other.phoneOnly;
    into.stop = into.stop ?? other.stop;
    other.mergedInto = into;
    this.people.delete(other.key);
    return into;
  }

  private byPhone(key: string, phoneOnly: boolean): Person | undefined {
    const q = this.phoneIndex.get(key);
    const r = q ? this.resolve(q) : undefined;
    return r && r.phoneOnly === phoneOnly ? r : undefined;
  }

  /**
   * The person for a copy with these identities, merging the people it joins. Email and LinkedIn profile identify a person. A phone number alone does
   * not (a switchboard is shared), so a copy with only a phone joins a person on that number only when the names agree: a person with an address whose
   * first and last name are the same, or another phone-only copy whose name is the same or blank on either side. Otherwise it is its own row.
   */
  private place(e: string, l: string, ph: string, name: string, fallback: string): Person {
    const hits: Person[] = [];
    const add = (p: Person | undefined) => { if (p && !hits.includes(p)) hits.push(p); };
    if (e) add(this.get(`e:${e}`));
    if (l) add(this.get(`l:${l}`));
    if (!e && !l) {
      if (ph) {
        add(name
          ? this.byPhone(`pa:${ph}|${name}`, false) ?? this.byPhone(`pp:${ph}|${name}`, true)
            ?? [this.byPhone(`pb:${ph}`, true)].find((q) => q && !nameKey(q.firstName, q.lastName))
          : this.byPhone(`po:${ph}`, true));
      } else add(this.get(fallback));
    } else if (ph && name) {
      add(this.byPhone(`pp:${ph}|${name}`, true)); // a phone-only copy of this person read earlier joins it
    }
    hits.sort((a, b) => Number(a.key.slice(1)) - Number(b.key.slice(1)));
    let p = hits[0] ?? this.create();
    for (const other of hits.slice(1)) p = this.merge(p, other);
    if (e || l) p.phoneOnly = false;
    if (e) { this.aliases.set(`e:${e}`, p); if (!p.emails.includes(e)) p.emails.push(e); }
    if (l) this.aliases.set(`l:${l}`, p);
    if (!e && !l && !ph) this.aliases.set(fallback, p);
    return p;
  }

  /** Files a person under a phone number, by the person's own name (after this copy's fields were filled in). */
  private indexPhone(p: Person, ph: string): void {
    if (!ph) return;
    if (!p.phones.includes(ph)) p.phones.push(ph);
    const name = nameKey(p.firstName, p.lastName);
    const keep = (key: string) => { if (!this.byPhone(key, p.phoneOnly)) this.phoneIndex.set(key, p); };
    if (!p.phoneOnly) { if (name) keep(`pa:${ph}|${name}`); return; }
    if (name) keep(`pp:${ph}|${name}`); else keep(`pb:${ph}`);
    keep(`po:${ph}`);
  }

  /** Adds one lead (a copy of a person in a list). Blank fields are filled from later copies; the first non-blank value stays. */
  addLead(lead: any, listName: string): Person {
    const listId = str(lead?.listId);
    const leadId = str(lead?.leadId);
    const p = this.place(emailKey(lead?.email), linkedInKey(lead?.linkedin), phoneKey(lead?.phone), nameKey(lead?.firstName, lead?.lastName), `id:${listId}:${leadId}`);
    const fill = (field: 'email' | 'firstName' | 'lastName' | 'title' | 'company' | 'phone' | 'linkedin' | 'location', value: unknown) => {
      if (!p[field]) p[field] = str(value);
    };
    if (emailKey(lead?.email)) fill('email', lead?.email);
    fill('firstName', lead?.firstName);
    fill('lastName', lead?.lastName);
    fill('title', lead?.title);
    fill('company', lead?.company);
    fill('phone', lead?.phone);
    fill('linkedin', lead?.linkedin);
    fill('location', typeof lead?.location === 'string' ? lead.location : lead?.customFields?.location);
    if (linkedToHubSpot(lead)) p.linkedToHubSpot = true;
    this.indexPhone(p, phoneKey(lead?.phone));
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
    const e = emailKey(identity);
    const p = this.place(e, e ? '' : linkedInKey(identity), '', '', `id:${listId}:${leadId}`);
    if (e && !p.email) p.email = identity;
    if (!e && identity && !p.linkedin) p.linkedin = identity;
    if (listName && !p.lists.includes(listName)) p.lists.push(listName);
    p.refs.push({ listId, leadId });
    if (!p.notes.includes(NOTE_NOT_IN_CRM)) p.notes.push(NOTE_NOT_IN_CRM);
    return p;
  }
}

export const NOTE_NOT_IN_CRM = 'No longer in your CRM (only the address the sequence used is known)';
export const DELETED_SEQUENCE_NAME = '(deleted sequence)';
/** A sequence the caller cannot see (sequences are visible to their owner only): its effect on the status is kept, its name is not shown. */
export const TEAMMATE_SEQUENCE_NAME = "A teammate's sequence";

/**
 * The parts of one enrollment the status needs, from the stored row and its sequence (absent when the sequence was deleted). `callerId`: the person
 * exporting; an enrollment of anyone else's sequence is not named and its sends are not counted. Omitted: the enrollment is taken as the caller's.
 */
export function summarizeEnrollment(row: any, sequence: any | null | undefined, callerId?: string): EnrollmentSummary {
  const steps: any[] = Array.isArray(sequence?.steps) ? sequence.steps : [];
  const isEmailStep = (s: any) => String(s?.channel ?? 'email').trim().toLowerCase() !== 'linkedin';
  const current = typeof row?.currentStep === 'number' && row.currentStep >= 0 ? row.currentStep : 0;
  const engagement: unknown[] = Array.isArray(sequence?.exitConditions?.onEmailEngagement) ? sequence.exitConditions.onEmailEngagement : [];
  const cause = row?.exitCause && typeof row.exitCause === 'object' ? row.exitCause : {};
  const causeName = str(cause.cause);
  const own = callerId === undefined || str(row?.userId) === callerId;
  return {
    sequenceId: str(row?.sequenceId),
    sequenceName: !own ? TEAMMATE_SEQUENCE_NAME : str(sequence?.name) || DELETED_SEQUENCE_NAME,
    status: str(row?.status),
    exitReason: str(row?.exitReason) || undefined,
    replyAt: ms(cause.stopAt) ?? ms(cause.at) ?? ms(row?.completedAt),
    replyKind: str(cause.stopKind) || undefined,
    engagementIsReply: engagement.length > 0 && engagement.every((e) => e === 'replied'),
    engagementMayBeReply: !sequence || engagement.length === 0 || engagement.includes('replied'),
    exitCauseKind: causeName === 'reply' || causeName === 'reply_rule' ? 'reply' : causeName === 'open' || causeName === 'click' ? 'open_or_click' : undefined,
    own,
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
 * so it is not counted (its time still dates the last email). A teammate's sends (their sequences, their sent emails) date the last email but are not
 * counted: those records are theirs. The sent-email record starts late and can miss sends, so a count is a floor, never proof that
 * nothing was sent: the status never rests on its absence.
 */
export function countSends(p: Person): { count: number; last?: number } {
  const ids = new Set<string>();
  for (const e of p.enrollments) if (e.own) for (const id of e.emailSendIds) ids.add(id);
  for (const row of p.ledger) if (row.id && row.own) ids.add(row.id);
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
const NOTE_SHARED_NUMBER = 'This phone number also belongs to someone who asked not to be contacted.';
const NOTE_OPENED = 'The sequence stopped after they opened or clicked an email (not a reply).';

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
  // An exit known to be a reply: a reply to another outreach email (`replied`), or a mailbox reply the exit recorded (`engagement` with a reply cause).
  const knownReply = (e: EnrollmentSummary) => e.exitReason === 'replied' || (e.exitReason === 'engagement' && e.exitCauseKind === 'reply');
  for (const e of p.enrollments) {
    if (e.status === 'unsubscribed') optOuts.push({ at: e.completedAt, reason: REASON_UNSUBSCRIBED });
    if (knownReply(e) && e.replyKind === 'asked_to_stop') optOuts.push({ at: e.replyAt, reason: 'Asked us to stop' });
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
  let openedOrClicked = false;
  for (const e of p.enrollments) {
    if (knownReply(e) && e.replyKind !== 'asked_to_stop') replies.push({ at: e.replyAt ?? 0, label: e.replyKind === 'not_interested' ? 'Not interested' : 'Replied' });
    // An engagement exit with no recorded cause (older rows): a reply when the sequence stops on replies alone; "Replied or engaged" when it stops on
    // replies and on opens or clicks; an open or a click when it does not stop on replies at all. A recorded open or click is never a reply.
    if (e.exitReason === 'engagement' && e.exitCauseKind !== 'reply') {
      if (e.exitCauseKind === 'open_or_click' || !e.engagementMayBeReply) openedOrClicked = true;
      else replies.push({ at: e.replyAt ?? e.completedAt ?? 0, label: e.engagementIsReply ? 'Replied' : 'Replied or engaged' });
    }
    if (e.linkedInReplyAt !== undefined) replies.push({ at: e.linkedInReplyAt, label: 'Replied on LinkedIn' });
  }
  if (openedOrClicked) notes.push(NOTE_OPENED);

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
 * A phone number as people write it: an optional leading +, digits, spaces, ( ) . - with at least five digits. Such a value is not a formula a spreadsheet
 * would compute (no second operator, no letters, so no cell reference), and a dialer importing the file needs it exactly as written, so it is never
 * prefixed. Values like -2+3 or +1+x1 are not phone-shaped and get the guard, and so does a + number with an extension (`+1 415 555 0100 x 12`: a
 * spreadsheet would read `x 12` as a cell reference). Only values starting with = + - @ are ever guarded, so a number without a + keeps its extension as is.
 */
const MAX_PHONE_LENGTH = 40;
const PHONE_SHAPED = /^ *(?:\+ ?)?(?=[0-9(])[0-9 ().-]*[0-9](?: *(?:x|ext\.?|extension) *[0-9]+)? *$/i;
const MIN_PHONE_DIGITS = 5;
/** Phone-shaped: an optional leading +, then digits, spaces, ( ) . - only (no second + or any other operator), an extension only after a digit. */
export function isPhoneShaped(s: string): boolean {
  if (s.length > MAX_PHONE_LENGTH || !PHONE_SHAPED.test(s)) return false;
  if (/^ *\+/.test(s) && /[a-z]/i.test(s)) return false; // + then letters: a spreadsheet would read them as a cell reference
  const main = s.replace(/(?:x|ext\.?|extension) *[0-9]+ *$/i, '');
  return (main.match(/[0-9]/g) ?? []).length >= MIN_PHONE_DIGITS;
}

/**
 * One CSV cell. A value a spreadsheet would run as a formula (first character, or first after leading spaces, is = + - @; or it starts with a tab or a
 * carriage return) is turned into text with a leading apostrophe, unless it is shaped like a phone number (above). Every cell is quoted, quotes doubled;
 * NUL characters are dropped.
 */
export function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? '' : String(value);
  s = s.replace(/\u0000/g, '');
  if ((/^[\t\r]/.test(s) || /^\s*[=+\-@]/.test(s)) && !isPhoneShaped(s)) s = `'${s}`;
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
  // Every address of the person: the opted-out one may not be the first, and a rep matches the file against their own records by address.
  const emails = [p.email, ...p.emails.filter((e) => e !== emailKey(p.email))].filter(Boolean).join('; ');
  return [p.firstName, p.lastName, p.title, p.company, emails, p.phone, p.linkedin, p.lists.join('; '), p.sequences.join('; '), s.optOutReason, s.optOutSince, s.optOutNote];
}

/** The two files' text: UTF-8 with a byte order mark (spreadsheets then read accents and other scripts right), CRLF line ends. */
export function buildCsvFiles(people: Person[], opts: DateOptions = {}): { callList: string; doNotContact: string; callListRows: number; doNotContactRows: number; byCategory: Record<Category, number> } {
  const call: string[] = [csvRow([...CALL_LIST_COLUMNS])];
  const dnc: string[] = [csvRow([...DO_NOT_CONTACT_COLUMNS])];
  const byCategory: Record<Category, number> = { opted_out: 0, bounced: 0, replied: 0, emailed: 0, waiting: 0, not_emailed: 0 };
  const decided = people.map((p) => ({ p, s: decideStatus(p, opts) }));
  // A number someone on the do-not-contact file also has (a shared or switchboard line): the rep is told before dialing it.
  // Every number any copy of an opted-out person had (a merged person keeps only the first phone in its row).
  const blockedNumbers = new Set(decided.filter((d) => d.s.category === 'opted_out').flatMap((d) => d.p.phones).filter(Boolean));
  for (const { p, s } of decided) {
    byCategory[s.category]++;
    if (s.category === 'opted_out') { dnc.push(csvRow(doNotContactCells(p, s))); continue; }
    const ph = phoneKey(p.phone);
    if (ph && blockedNumbers.has(ph)) s.notes.push(NOTE_SHARED_NUMBER);
    call.push(csvRow(callListCells(p, s)));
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
