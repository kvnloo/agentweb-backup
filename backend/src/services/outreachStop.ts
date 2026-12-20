/**
 * ENG-3401: a person who replied to our outreach is kept out of automated outreach (setting `reply_stops_outreach_mode`: off, detect, mark; see replyOptOutMode).
 * The stop is one row per scope (an organisation, or a user with none) and address (outreachStopStore): it survives deleting and importing the contact again, and
 * it covers people an agent emailed who are not in the CRM. `outreachStop` on the lead rows is a copy for display only, written best effort.
 * What proves a reply is decided in optOutReply, gmailOptOutSweep and dripNativeMailCheck; here: the stop, who it stops, and bringing back.
 * Only `mark` stops anybody. When the setting cannot be read nobody is marked, but somebody already marked is still not written to.
 */
import { crmDb } from './db';
import { canAccessCrmList, getReadableOrgMemberIds } from './crmAccessControl';
import { getDoNotContactReason, isDoNotContact } from '../utils/leadContactStatus';
import { normalizeLinkedInUrl } from '../utils/linkedInUrl';
import { addressesOf, ourLeadRowsFor } from './contactGuard';
import { bringBackScopes, getActiveStops, getStop, getStopAudit, isActive, markStop, resumeStop, scopeOf, scopesOf, stopAddress, strongerKind, type OutreachStopKind, type StopAuditEntry, type StopReplyMeta, type StopRow } from './outreachStopStore';
import { getReplyStopModeForUsers, markScopesListed } from './replyOptOutMode';

export type { OutreachStopKind, StopRow } from './outreachStopStore';

const time = (v: unknown): number => { const t = Date.parse(String(v ?? '')); return Number.isFinite(t) ? t : NaN; };
/**
 * Whether the stop rule keeps anybody out for these users: `reply_stops_outreach_mode` mark (or unreadable after mark), or (CAN, temporary) one of their scopes
 * listed in `reply_stops_outreach_mark_scopes` while it is off or detect (replyOptOutMode.getReplyStopModeForUsers).
 */
const enforced = async (userIds: Array<string | undefined>): Promise<boolean> => { const mode = await getReplyStopModeForUsers(userIds); return mode === 'mark' || mode === 'unknown'; };

/**
 * Records that this person replied to our outreach (`replyId`: the provider id of their reply), in the scope of the user whose outreach it answered. A reply already
 * counted, or one no later than what a person saw when they brought them back, changes nothing (`lifted`). A reply whose time cannot be read is skipped and logged
 * (`skipped`): stamped "now", an old reply read again would stop somebody a person had brought back. `failed` > 0: call again.
 * B1-S: the row also keeps where the reply came from (`channel`, `viaAccount`, `answeredEnrollmentId`, `classifierVersion`; `repliedToUserId` is this user).
 */
export async function markOutreachStop(
  userId: string, address: string,
  reply: { receivedAt?: string; kind: OutreachStopKind; replyId: string } & Omit<StopReplyMeta, 'repliedToUserId'>,
): Promise<{ stopped: number; failed: number; lifted?: true; skipped?: true }> {
  const email = stopAddress(address);
  if (!email) return { stopped: 0, failed: 0 };
  if (Number.isNaN(time(reply.receivedAt))) {
    console.warn(`[outreachStop] reply ${String(reply.replyId).slice(0, 200)} has no readable time: not recorded`);
    return { stopped: 0, failed: 0, skipped: true };
  }
  const at = new Date(time(reply.receivedAt)).toISOString();
  let result: { changed: boolean; lifted?: true };
  try {
    const { receivedAt: _r, kind, replyId, ...meta } = reply;
    result = await markStop(await scopeOf(userId), email, { ...meta, at, kind, replyId, repliedToUserId: userId });
  } catch (err) {
    console.error('[outreachStop] could not record a reply:', (err as Error).name);
    return { stopped: 0, failed: 1 };
  }
  if (result.lifted) return { stopped: 0, failed: 0, lifted: true };
  if (result.changed) await copyToLeads([userId], email);
  return { stopped: result.changed ? 1 : 0, failed: 0 };
}

/** The display copy on the person's lead rows: what the stop rows say now. Best effort, never fails the caller. */
async function copyToLeads(userIds: Array<string | undefined>, email: string): Promise<void> {
  try {
    const stop = (await getActiveStops(await scopesOf(userIds), [email], true)).get(email);
    for (const row of await ourLeadRowsFor(userIds, email)) {
      await crmDb.setLeadOutreachStop(row, stop ? { at: stop.at, kind: stop.kind } : null)
        .catch((err) => console.warn(`[outreachStop] could not update the display copy on lead ${row.leadId}:`, (err as Error).name));
    }
  } catch (err) {
    console.warn('[outreachStop] could not update the display copies:', (err as Error).name);
  }
}

/** The stops in force for these addresses, by address in its stop form (stopAddress); empty when the setting stops nobody. Throws when it cannot be sure. */
export async function stoppedAmong(userIds: Array<string | undefined>, addresses: unknown[]): Promise<Map<string, StopRow>> {
  return (await enforced(userIds)) ? activeStopsOf(userIds, addresses) : new Map();
}

/**
 * ENG-3401 (B1-S): the stops in force for these addresses in these users' scopes, whatever `reply_stops_outreach_mode` says (stoppedAmong reads them only while it
 * stops anybody). For what a person or a later step needs to know about a stop as it is stored (resume, the contact page). Throws when it cannot be read.
 */
export async function activeStopsOf(userIds: Array<string | undefined>, addresses: unknown[]): Promise<Map<string, StopRow>> {
  const plain = [...new Set(addresses.map(stopAddress).filter((a): a is string => !!a))];
  if (plain.length === 0) return new Map();
  return getActiveStops(await scopesOf(userIds), plain);
}

/** Whether a lead's address is among the stops `stoppedAmong` found. */
export const isStoppedLead = (stops: Map<string, unknown>, lead: { email?: unknown }): boolean => { const email = stopAddress(lead?.email); return !!email && stops.has(email); };

/** For pushes to Smartlead and Lemlist: which of these addresses (lower-cased as given) are stopped. Throws when it cannot be sure. */
export async function stoppedEmails(userIds: Array<string | undefined>, emails: string[]): Promise<Set<string>> {
  const stops = await stoppedAmong(userIds, emails);
  return new Set(emails.filter((e) => isStoppedLead(stops, { email: e })).map((e) => String(e ?? '').trim().toLowerCase()));
}

/**
 * For enrolling many: the stop of each lead, read in batches. Each lead is judged in the scopes of the sequence owner and of ITS OWN list's owner (a stop written in
 * the list owner's own scope, before they joined an organisation, is part of what that list sees), as the worker judges it before every step. The list owners come
 * from the lists. Null when the setting does not stop anybody. A failed lookup enrolls: the worker checks again before every send, and holds the step when it cannot.
 */
export async function enrollmentStops(userId: string, inputs: Array<{ leadEmail: string; listId?: string }>): Promise<((input: { leadEmail: string; listId?: string }) => OutreachStopKind | null) | null> {
  const byList = new Map<string, Map<string, StopRow>>();
  try {
    // CAN: nothing listed and the global setting not mark: nothing is read, exactly as before. Otherwise each list is judged in its own scopes (only mark leaves out).
    // A listed scope whose users' scopes cannot be read throws here: enrolled, as for any failed lookup (the worker holds every step it cannot judge).
    if ((await getReplyStopModeForUsers([userId])) !== 'mark' && !(await markScopesListed())) return null;
    const groups = new Map<string, string[]>();
    for (const input of inputs) {
      const listId = typeof input.listId === 'string' ? input.listId : '';
      if (!groups.has(listId)) groups.set(listId, []);
      groups.get(listId)!.push(input.leadEmail);
    }
    const owners = await crmDb.getLeadListOwners([...groups.keys()].filter(Boolean));
    let any = false;
    for (const [listId, emails] of groups) {
      const judged = [userId, listId ? owners.get(listId) : undefined];
      if ((await getReplyStopModeForUsers(judged)) !== 'mark') continue; // this list's scopes are not marked: nobody left out of it
      any = true;
      byList.set(listId, await getActiveStops(await scopesOf(judged), emails));
    }
    if (!any) return null;
  } catch (err) {
    console.error('[outreachStop] could not check the leads at enrolment:', (err as Error).name);
    return null;
  }
  return (input) => { // enrolled under a LinkedIn profile: no address
    const email = stopAddress(input.leadEmail);
    return (email && byList.get(typeof input.listId === 'string' ? input.listId : '')?.get(email)?.kind) || null;
  };
}

/** What enrolling tells the customer about the people left out. */
export function leftOutNote(replied: number, notInterested: number): string {
  const total = replied + notInterested;
  const people = total === 1 ? '1 person was' : `${total} people were`;
  const why = notInterested === 0 ? 'already replied to one of your outreach emails'
    : replied === 0 ? 'answered one of your outreach emails that they are not interested, or asked you to stop'
      : `already replied to one of your outreach emails (${notInterested} of them to say they are not interested, or to ask you to stop)`;
  return `${people} not enrolled because they ${why}. Nothing is sent to them. If you still want to email someone, bring them back on their contact page first, then enroll them again.`;
}

/**
 * Whether the person of this enrollment is stopped: checked before every step, one read. However the enrollment came (a form post proves nothing about who sent it),
 * only a person bringing them back lets it go on. Read in the scopes of the sequence owner and of the enrollment's list owner, taken from the list (never from the
 * lead row's own `userId`, which a client can set). Throws when it cannot be read; throws ProfileNotCheckable (by name) for a LinkedIn step whose profile cannot be
 * checked at all.
 */
export async function isEnrollmentStopped(
  enrollment: { enrollmentId?: string; userId: string; listId?: string }, lead: any, step: { linkedin?: boolean } = {},
  /** B1-S: given the stop that decides, when one does (the worker records it as the exit's cause). */
  found?: (stop: StopRow) => void,
): Promise<boolean> {
  const stop = await enrollmentStopOf(enrollment, lead, step);
  if (stop) found?.(stop);
  return stop !== null;
}

/**
 * ENG-3401 (B1-S): isEnrollmentStopped, with the stop that decides (for the exit's cause: when, which kind, by which channel); null when nothing stops them.
 * Same reads, same throws.
 */
export async function enrollmentStopOf(enrollment: { enrollmentId?: string; userId: string; listId?: string }, lead: any, step: { linkedin?: boolean } = {}): Promise<StopRow | null> {
  // CAN: nothing listed and the global setting stops nobody: nothing is read, exactly as before. Otherwise judged in the sequence owner's and the list owner's scopes.
  if (!(await enforced([enrollment.userId])) && !(await markScopesListed())) return null;
  const listOwner = enrollment.listId ? ((await crmDb.getLeadListById(enrollment.listId)) as { userId?: string } | null)?.userId : undefined;
  if (!(await enforced([enrollment.userId, listOwner]))) return null;
  // The step row's own address first: a person who replied is stopped as that, whatever can or cannot be read about their profile.
  const own = stopAddress(lead?.email);
  const ownStop = own ? (await getActiveStops(await scopesOf([enrollment.userId, listOwner]), [own])).get(own) : undefined;
  if (ownStop) return ownStop;
  // A LinkedIn step reaches the profile, not the row: judged like an agent's LinkedIn send, by every lead of ours on that profile (this row may have no address
  // while another row of the same person does). A value that is not a personal profile URL ("n/a", a company page) finds nobody (linkedInLeadsByUrl).
  if (!step.linkedin || typeof lead?.linkedin !== 'string' || !lead.linkedin.trim()) return null;
  const others = await profileLeadsOf(enrollment, String(lead.linkedin));
  // The own address again too: a stop for it may sit in the scopes of another row's list owner only.
  const emails = [...new Set([own, ...others.map((l) => stopAddress(l?.email))].filter((e): e is string => !!e))];
  if (emails.length === 0) return null; // no address anywhere: a LinkedIn-only person
  const stops = await getActiveStops(await scopesOf([enrollment.userId, listOwner, ...others.map((l) => l.listOwner)]), emails);
  const found = emails.map((e) => stops.get(e)).filter((r): r is StopRow => !!r);
  return found.reduce<StopRow | null>((a, b) => (!a ? b : strongerKind(a.kind, b.kind) !== a.kind ? b : a), null);
}

/** A profile found not checkable for an enrollment is remembered this long, so the step's retries do not each pay the whole read budget again. */
const NOT_CHECKABLE_MEMORY_MS = 6 * 60 * 60 * 1000;
const notCheckable = new Map<string, { until: number; err: ProfileNotCheckable }>();
async function profileLeadsOf(enrollment: { enrollmentId?: string; userId: string }, profileUrl: string): Promise<any[]> {
  const key = enrollment.enrollmentId ? `${enrollment.enrollmentId}\0${profileUrl.trim().slice(0, 600)}` : '';
  const known = key ? notCheckable.get(key) : undefined;
  if (known && known.until > Date.now()) throw known.err;
  try {
    return await linkedInLeadsByUrl(enrollment.userId, profileUrl);
  } catch (err) {
    if (key && err instanceof ProfileNotCheckable) {
      if (notCheckable.size > 5000) notCheckable.clear();
      notCheckable.set(key, { until: Date.now() + NOT_CHECKABLE_MEMORY_MS, err });
    }
    throw err;
  }
}

/** The recipients of an agent's direct send who are stopped, with why. Nothing is read when the setting stops nobody. Throws when it cannot be sure. */
export async function stoppedRecipients(userIds: Array<string | undefined>, recipients: unknown[]): Promise<Array<{ address: string; kind: OutreachStopKind }>> {
  if (!(await enforced(userIds))) return []; // nothing else is read or parsed: exactly as before this setting
  const addresses = [...new Set(recipients.flatMap((r) => addressesOf(r)).map(stopAddress).filter((a): a is string => !!a))];
  const stops = await activeStopsOf(userIds, addresses);
  return addresses.filter((a) => stops.has(a)).map((a) => ({ address: a, kind: stops.get(a)!.kind }));
}

/** The sentence a customer reads on a contact that is kept out, from the stop rows; null when nothing stops them or it cannot be read. */
export async function outreachStopNotice(userIds: Array<string | undefined>, lead: any): Promise<string | null> {
  let stop: StopRow | undefined;
  try {
    const email = stopAddress(lead?.email);
    stop = email ? (await stoppedAmong(userIds, [email])).get(email) : undefined;
  } catch (err) {
    console.warn('[outreachStop] could not read the stop for the contact page:', (err as Error).name);
    return null;
  }
  return stop ? noticeOf(stop) : null;
}

/** The notice for a stop in force (outreachStopNotice). */
function noticeOf(stop: StopRow): string {
  const day = Number.isFinite(time(stop.at)) ? ` on ${new Date(time(stop.at)).toUTCString().slice(5, 16)}` : '';
  return stop.kind === 'replied'
    ? `This person replied to one of your outreach emails${day}, so they get no more automated outreach. You can still write to them yourself, or bring them back.`
    : `This person answered one of your outreach emails${day} that they are not interested, or asked you to stop, so they get no more automated outreach. Only a person on your team can bring them back.`;
}

/** ENG-3401 (B1-S): one stop row of a contact as the contact page gets it (any mode), with its history. No address, no scope digest. */
export interface OutreachStopRecord {
  scope: 'organization' | 'user';
  active: boolean;
  kind: OutreachStopKind;
  at: string;
  channel?: string;
  resumedAt?: string;
  resumedBy?: string;
  history: StopAuditEntry[];
}

/**
 * ENG-3401 (B1-S): what the contact page shows about a contact's stop. `notice`: the sentence for a stop in force, only while the setting stops anybody (as
 * before); `unverified`: a stop could not be read (the notice is then null: it cannot say either way); `records`: every stop row of the address in the readers'
 * scopes, active or brought back, with its history, in every mode (production writes none outside mark, so there is nothing to show there). Never throws.
 */
export async function outreachStopView(userIds: Array<string | undefined>, lead: any): Promise<{ notice: string | null; unverified?: true; records: OutreachStopRecord[] }> {
  const email = stopAddress(lead?.email);
  if (!email) return { notice: null, records: [] };
  const [noticeRead, recordsRead] = await Promise.allSettled([
    stoppedAmong(userIds, [email]).then((m) => m.get(email)),
    stopRecordsOf(userIds, email),
  ]);
  if (noticeRead.status === 'rejected') console.warn('[outreachStop] could not read the stop for the contact page:', (noticeRead.reason as Error)?.name);
  if (recordsRead.status === 'rejected') console.warn('[outreachStop] could not read the stop history for the contact page:', (recordsRead.reason as Error)?.name);
  const notice = noticeRead.status === 'fulfilled' && noticeRead.value ? noticeOf(noticeRead.value) : null;
  const records = recordsRead.status === 'fulfilled' ? recordsRead.value : [];
  return { notice, records, ...(noticeRead.status === 'rejected' || recordsRead.status === 'rejected' ? { unverified: true as const } : {}) };
}

async function stopRecordsOf(userIds: Array<string | undefined>, email: string): Promise<OutreachStopRecord[]> {
  const scopes = await scopesOf(userIds);
  const rows = (await Promise.all(scopes.map((scope) => getStop(scope, email)))).filter((r): r is StopRow => !!r);
  return Promise.all(rows.map(async (row): Promise<OutreachStopRecord> => ({
    scope: row.scope.startsWith('org:') ? 'organization' : 'user', active: isActive(row), kind: row.kind, at: row.at,
    ...(row.channel ? { channel: row.channel } : {}),
    ...(row.resumedAt ? { resumedAt: row.resumedAt, resumedBy: row.resumedBy } : {}),
    history: await getStopAudit(row.scope, email),
  })));
}

/**
 * A person brings somebody back, for their whole organisation: the organisation's stop row and the own row of every current member (bringBackScopes), each only
 * while it is as read (a reply that arrives meanwhile wins and counts as failed: look again). The display copies on the lead rows are cleared best effort.
 */
export async function resumeOutreach(userIds: Array<string | undefined>, lead: any, by: string): Promise<{ resumed: number; failed: number }> {
  const email = stopAddress(lead?.email);
  let resumed = 0;
  let failed = 0;
  if (email) {
    let rows: StopRow[] = [];
    try {
      const scopes = await bringBackScopes(userIds);
      rows = (await Promise.all(scopes.map((scope) => getActiveStops([scope], [email], true)))).flatMap((m) => [...m.values()]);
    } catch (err) {
      failed++;
      console.error('[outreachStop] could not read the stop to bring a contact back:', (err as Error).name);
    }
    for (const row of rows) {
      try {
        if (await resumeStop(row, by)) resumed++;
        // The row changed since it was read. Lifted meanwhile (someone else brought them back at the same moment): nothing left to do here. Still active
        // (a new reply arrived): this person stays kept out.
        else if ((await getActiveStops([row.scope], [email], true)).has(email)) failed++;
      } catch (err) {
        failed++;
        console.error('[outreachStop] could not bring a contact back:', (err as Error).name);
      }
    }
    await copyToLeads(userIds, email);
  }
  if (lead?.outreachStop && failed === 0) { // this row may hold a copy for an address it no longer has
    await crmDb.setLeadOutreachStop({ listId: lead.listId, leadId: lead.leadId, email: lead.email }, null).catch((err) => console.warn('[outreachStop] could not clear the display copy:', (err as Error).name));
  }
  return { resumed, failed };
}

type ChannelRefusal = { success: false; blocked: true; reason: string; error: string };
/** The read budget for one profile URL form: this many index rows, in pages of LINKEDIN_PAGE_ROWS, returning only the attributes judged here. */
const LINKEDIN_PAGE_ROWS = 100;
const LINKEDIN_MAX_ROWS = 2000;
const LINKEDIN_ATTRIBUTES = ['listId', 'leadId', 'email', 'contactStatus', 'contactStatusReason', 'contactStatusNote', 'unsubscribedFromGroupEmail'];
/**
 * The profile cannot be checked at all, whatever is retried: its rows do not fit the read budget, or its URL is too long to look up. Matched by `name` (the worker
 * does, without importing this module's classes).
 */
class ProfileNotCheckable extends Error { constructor(why: string, readonly budget: boolean) { super(why); this.name = 'ProfileNotCheckable'; } }
let linkedInBudgetSpent = 0;
/** How many LinkedIn checks ran out of their read budget since the process started (logged each time). */
export const linkedInReadBudgetSpent = (): number => linkedInBudgetSpent;
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** The CRM lead named by list_id and lead_id, with its list's owner; null when there is none or this user may not use its list. */
async function namedLeadOf(userId: string, listId: string, leadId: string): Promise<any | null> {
  const list: any = await crmDb.getLeadListById(listId);
  if (!list || !(await canAccessCrmList(userId, list))) return null;
  const lead: any = await crmDb.getLeadById(listId, leadId, { consistentRead: true } as any);
  return lead ? { ...lead, listOwner: list.userId } : null;
}

/**
 * The CRM leads this user may read whose stored profile URL is this profile (as given, in its canonical form, and as the bare profile, each with and without the trailing slash). Whose a row
 * is, is always its LIST's owner, never the row's own `userId` (a client can set that): the lists of all rows are read in batches, once per list, and a row counts
 * only when its list's owner is this user or an organisation member whose CRM they may read. Throws when a read fails; throws ProfileNotCheckable when the URL is
 * too long or a form has more rows than the read budget.
 */
async function linkedInLeadsByUrl(userId: string, profileUrl: string): Promise<any[]> {
  const raw = profileUrl.trim();
  // The profile id as the LinkedIn service reads it (the path segment after /in/). None ("n/a", a bare linkedin.com, a company page): nobody's profile.
  const canonical = normalizeLinkedInUrl(raw);
  const id = canonical.includes('/in/') ? canonical.slice(canonical.indexOf('/in/') + 4).split('/')[0] : '';
  if (!id) return [];
  if (raw.length > 500) throw new ProfileNotCheckable('The profile URL is too long to look up', false);
  // As given, canonical, and the bare profile (a URL with extra path such as /overlay/contact-info/ reaches the same person), each with and without the slash.
  const bare = `https://www.linkedin.com/in/${id}`;
  const forms = [...new Set([raw, canonical, canonical.replace(/\/+$/, ''), bare, `${bare}/`].filter(Boolean))];
  const rows = new Map<string, any>();
  for (const form of forms) {
    const { items, complete } = await crmDb.findLeadsByLinkedinPaged(form, { pageSize: LINKEDIN_PAGE_ROWS, maxRows: LINKEDIN_MAX_ROWS, attributes: LINKEDIN_ATTRIBUTES });
    if (!complete) {
      linkedInBudgetSpent++;
      console.warn(`[outreachStop] a LinkedIn check ran out of its read budget (${linkedInBudgetSpent} since start)`);
      throw new ProfileNotCheckable('The profile has more rows than one check reads', true);
    }
    for (const row of items) if (typeof row?.listId === 'string' && row.listId && row?.leadId) rows.set(`${row.listId}|${row.leadId}`, row);
  }
  if (rows.size === 0) return [];
  const [readable, owners] = await Promise.all([
    getReadableOrgMemberIds(userId).then((ids) => new Set([userId, ...ids])),
    crmDb.getLeadListOwners([...new Set([...rows.values()].map((r) => r.listId as string))]),
  ]);
  const ours: any[] = [];
  for (const row of rows.values()) {
    const owner = owners.get(row.listId);
    if (owner && readable.has(owner)) ours.push({ ...row, listOwner: owner });
  }
  return ours;
}

const LINKEDIN_TEXT = {
  noTarget: 'Not sent: without the profile URL or the CRM lead (list_id and lead_id), whether this person replied to earlier outreach cannot be checked. Send it again with the profile URL, or with list_id and lead_id.',
  namedMissing: 'Not sent: the CRM lead named by list_id and lead_id was not found, or is not on a list you can use, so whether this person replied to earlier outreach cannot be checked. Check list_id and lead_id, or send it with the profile URL alone.',
  providerIdOnly: 'Not sent: a provider id cannot be matched to the CRM lead, so whether this person replied to earlier outreach cannot be checked. Send it again with the lead\'s profile URL as well.',
  replied: 'Not sent: this person replied to one of your outreach emails, so automated outreach to them is stopped, on LinkedIn too. Do not try to reach them another way. Tell the user that only a person can bring them back, on their contact page in the CRM; if they are not in the CRM yet, add them as a lead first, then bring them back on their contact page.',
  unverified: 'Not sent: could not check whether this person has replied to earlier outreach or is marked do-not-contact, so nothing was sent. Tell the user and let them decide; do not retry in a loop.',
  budgetSpent: 'Not sent: this LinkedIn profile could not be checked in full, so whether this person replied to earlier outreach or is marked do-not-contact is not known. Tell the user and let them decide; do not retry.',
};

/**
 * A LinkedIn send an agent makes (invite, message, InMail). Judged by who it reaches: every CRM lead of the caller it can be tied to (the one named by list_id and
 * lead_id, and every one whose stored profile URL is the profile_url), refused when one of them is do-not-contact or, while the setting stops anybody, replied to
 * our outreach. While it stops anybody it is also refused when that cannot be told: the named lead is missing or not the caller's, or the send goes by provider
 * id (which no lead stores) or by nothing at all. Refused when a read fails, or when the profile's rows cannot all be read within the read budget (other
 * customers' rows are read but never judged). In off and detect nothing is read and nothing refused: exactly as before this setting.
 */
export async function linkedInLeadRefusal(userId: string, listId: unknown, leadId: unknown, profileUrl?: unknown): Promise<ChannelRefusal | null> {
  const named = nonEmpty(listId) && nonEmpty(leadId);
  const url = nonEmpty(profileUrl) ? profileUrl.trim() : '';
  const refuse = (reason: string, error: string): ChannelRefusal => ({ success: false, blocked: true, reason, error });
  try {
    if (!(await enforced([userId]))) return null; // off and detect, nothing listed: exactly as before this setting (nothing is read, nothing throws)
    if (!named && !url) return refuse('replied_unverified', LINKEDIN_TEXT.noTarget);
    if (named && !url) return refuse('replied_unverified', LINKEDIN_TEXT.providerIdOnly); // the send goes to the provider id, which nothing ties to this lead
    const leads: any[] = [];
    if (named) {
      const lead = await namedLeadOf(userId, listId, leadId);
      if (!lead) return refuse('replied_unverified', LINKEDIN_TEXT.namedMissing);
      leads.push(lead);
    }
    leads.push(...await linkedInLeadsByUrl(userId, url));
    const dnc = leads.find((l) => isDoNotContact(l));
    if (dnc) return refuse('do_not_contact', dncText(dnc));
    if (leads.length === 0) return null;
    const stops = await activeStopsOf([userId, ...leads.map((l) => l.listOwner)], leads.map((l) => l.email));
    return leads.some((l) => isStoppedLead(stops, l)) ? refuse('replied', LINKEDIN_TEXT.replied) : null;
  } catch (err) {
    console.error('[outreachStop] could not check a LinkedIn send:', (err as Error).name);
    return refuse('replied_unverified', err instanceof ProfileNotCheckable && err.budget ? LINKEDIN_TEXT.budgetSpent : LINKEDIN_TEXT.unverified);
  }
}

const dncText = (lead: any) => `Not sent: this contact is marked do-not-contact (${getDoNotContactReason(lead) ?? 'do-not-contact'}). Change their status first if that is wrong.`;

/**
 * An X direct message an agent sends: while the setting is mark (or unreadable after mark), refused when the lead it names (lead_email, or list_id and lead_id)
 * replied to our outreach, or when the named lead is missing or not the caller's. A message by handle alone is not checked: no lead stores an X handle we can look
 * up (see the dev note). Refused when a read fails.
 */
export async function xDmRefusal(userId: string, ownerUserId: string, args: { list_id?: unknown; lead_id?: unknown; lead_email?: unknown }): Promise<ChannelRefusal | null> {
  const refuse = (reason: string, error: string): ChannelRefusal => ({ success: false, blocked: true, reason, error });
  const named = nonEmpty(args.list_id) && nonEmpty(args.lead_id);
  if (!named && !nonEmpty(args.lead_email)) return null; // by handle alone: nothing to check, nothing read
  try {
    if (!(await enforced([userId, ownerUserId]))) return null;
    const emails: unknown[] = nonEmpty(args.lead_email) ? [args.lead_email] : [];
    const owners: Array<string | undefined> = [userId, ownerUserId];
    if (named) {
      const lead = await namedLeadOf(userId, args.list_id as string, args.lead_id as string);
      if (!lead) return refuse('replied_unverified', 'Not sent: the CRM lead named by list_id and lead_id was not found, or is not on a list you can use, so whether this person replied to earlier outreach cannot be checked. Check list_id and lead_id.');
      emails.push(lead.email);
      owners.push(lead.listOwner);
    }
    if (emails.length === 0) return null;
    const stops = await activeStopsOf(owners, emails);
    return emails.some((e) => isStoppedLead(stops, { email: e }))
      ? refuse('replied', 'Not sent: this person replied to one of your outreach emails, so automated outreach to them is stopped, on X too. Do not try to reach them another way. Tell the user that only a person can bring them back, on their contact page in the CRM; if they are not in the CRM yet, add them as a lead first, then bring them back on their contact page.')
      : null;
  } catch (err) {
    console.error('[outreachStop] could not check an X message:', (err as Error).name);
    return refuse('replied_unverified', 'Not sent: could not check whether this person has replied to earlier outreach, so nothing was sent. Tell the user and let them decide; do not retry in a loop.');
  }
}
