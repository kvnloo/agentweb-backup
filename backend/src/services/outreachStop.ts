/**
 * ENG-3401: a person who replied to our outreach is kept out of automated outreach (setting `reply_stops_outreach_mode`: off, detect, mark; see replyOptOutMode).
 * The stop is one row per organisation (or user with none) and address (outreachStopStore): every check is one read, it survives deleting and importing the
 * contact again, and it covers people an agent emailed who are not in the CRM. `outreachStop` on the lead rows is a copy for display only, written best effort.
 * What proves a reply is decided in optOutReply, gmailOptOutSweep and dripNativeMailCheck; here: the stop, who it stops, and bringing back.
 * Only `mark` stops anybody. When the setting cannot be read nobody is marked, but somebody already marked is still not written to.
 */
import { crmDb } from './db';
import { canAccessCrmList } from './crmAccessControl';
import { getDoNotContactReason, isDoNotContact } from '../utils/leadContactStatus';
import { addressesOf, ourLeadRowsFor } from './contactGuard';
import type { IEmailService } from './emailProviderService';
import { isSenderAuthenticated, senderOf } from './optOutReply';
import { getActiveStops, getStop, isActive, markStop, resumeStop, scopeOf, scopesOf, type OutreachStopKind, type StopRow } from './outreachStopStore';
import { getReplyStopMode } from './replyOptOutMode';
import { plainMailbox } from './strictAddress';

export type { OutreachStopKind } from './outreachStopStore';

const time = (v: unknown): number => { const t = Date.parse(String(v ?? '')); return Number.isFinite(t) ? t : NaN; };
const enforced = async (): Promise<boolean> => { const mode = await getReplyStopMode(); return mode === 'mark' || mode === 'unknown'; };
const lower = (a: unknown) => String(a ?? '').trim().toLowerCase();

/**
 * Records that this person replied to our outreach (`replyId`: the provider id of their reply). A reply already counted, or one older than a person's decision to bring
 * them back, changes nothing (`lifted`). `failed` > 0: call again.
 */
export async function markOutreachStop(userId: string, address: string, reply: { receivedAt?: string; kind: OutreachStopKind; replyId: string }): Promise<{ stopped: number; failed: number; lifted?: true }> {
  const email = plainMailbox(address);
  if (!email) return { stopped: 0, failed: 0 };
  const at = new Date(Number.isNaN(time(reply.receivedAt)) ? Date.now() : time(reply.receivedAt)).toISOString();
  let result: { changed: boolean; lifted?: true };
  try {
    result = await markStop(await scopeOf(userId), email, { at, kind: reply.kind, replyId: reply.replyId });
  } catch (err) {
    console.error('[outreachStop] could not record a reply:', (err as Error).name);
    return { stopped: 0, failed: 1 };
  }
  if (result.lifted) return { stopped: 0, failed: 0, lifted: true };
  if (result.changed) await copyToLeads([userId], email);
  return { stopped: result.changed ? 1 : 0, failed: 0 };
}

/** The display copy on the person's lead rows: what the address row says now. Best effort, never fails the caller. */
async function copyToLeads(userIds: Array<string | undefined>, email: string): Promise<void> {
  try {
    const stops = await getActiveStops(await scopesOf(userIds), [email], true);
    const stop = stops.get(email);
    for (const row of await ourLeadRowsFor(userIds, email)) {
      await crmDb.setLeadOutreachStop(row, stop ? { at: stop.at, kind: stop.kind } : null)
        .catch((err) => console.warn(`[outreachStop] could not update the display copy on lead ${row.leadId}:`, (err as Error).name));
    }
  } catch (err) {
    console.warn('[outreachStop] could not update the display copies:', (err as Error).name);
  }
}

/** The stops in force for these addresses, by lower-cased address; empty when the setting stops nobody. Throws when it cannot be sure. */
export async function stoppedAmong(userIds: Array<string | undefined>, addresses: unknown[]): Promise<Map<string, StopRow>> {
  return (await enforced()) ? activeStopsOf(userIds, addresses) : new Map();
}

async function activeStopsOf(userIds: Array<string | undefined>, addresses: unknown[]): Promise<Map<string, StopRow>> {
  const plain = [...new Set(addresses.map((a) => plainMailbox(String(a ?? ''))).filter((a): a is string => !!a))];
  if (plain.length === 0) return new Map();
  return getActiveStops(await scopesOf(userIds), plain);
}

/** Whether a lead's address is among the stops `stoppedAmong` found. */
export const isStoppedLead = (stops: Map<string, unknown>, lead: { email?: unknown }): boolean => { const email = plainMailbox(String(lead?.email ?? '')); return !!email && stops.has(email); };

/** For pushes to Smartlead and Lemlist: which of these addresses (lower-cased as given) are stopped. Throws when it cannot be sure. */
export async function stoppedEmails(userIds: Array<string | undefined>, emails: string[]): Promise<Set<string>> {
  const stops = await stoppedAmong(userIds, emails);
  return new Set(emails.filter((e) => isStoppedLead(stops, { email: e })).map(lower));
}

/** For enrolling many: the stop of each lead, read in one batch. Null when the setting does not stop anybody. A failed lookup enrolls: the worker checks again before every send. */
export async function enrollmentStops(userId: string, inputs: Array<{ leadEmail: string; inbound?: boolean }>): Promise<((input: { leadEmail: string }) => OutreachStopKind | null) | null> {
  if ((await getReplyStopMode()) !== 'mark') return null;
  let stops: Map<string, StopRow>;
  try {
    stops = await getActiveStops([await scopeOf(userId)], inputs.filter((i) => !i.inbound).map((i) => plainMailbox(i.leadEmail)).filter((a): a is string => !!a));
  } catch (err) {
    console.error('[outreachStop] could not check the leads at enrolment:', (err as Error).name);
    return null;
  }
  return (input) => { const email = plainMailbox(input.leadEmail); return (email && stops.get(email)?.kind) || null; }; // enrolled under a LinkedIn profile: no address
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
 * Whether the person of this enrollment is stopped: checked before every step, one read. A sequence that the person's own later action started (a form) goes on.
 * Throws when it cannot be read.
 */
export async function isEnrollmentStopped(enrollment: { userId: string; enrolledAt: string; inbound?: boolean; autoEnrolled?: boolean }, lead: any): Promise<boolean> {
  if (!(await enforced())) return false;
  const email = plainMailbox(String(lead?.email ?? ''));
  if (!email) return false; // no address: a LinkedIn-only lead
  const stop = await getStop(await scopeOf(enrollment.userId), email);
  if (!isActive(stop)) return false;
  return !((enrollment.inbound === true || enrollment.autoEnrolled === true) && time(enrollment.enrolledAt) > time(stop.at));
}

/** The message an agent's send answers, as the mailbox says. */
export interface AnsweredMessage { id: string; author: string | null; at: number }
/**
 * An agent's send that answers a message. `answered` is set when the send may go only because it answers a stopped person's own message: the caller must
 * claim it (outreachStopStore.claimAnswer) right before sending, and release it if the send does not go out.
 */
export interface Answering { accountId: string; messageId: string; unattended: boolean; read: () => Promise<AnsweredMessage | null>; answered?: { accountId: string; messageId: string } }

/**
 * The recipients of an agent's direct send who are stopped. An agent may answer a stopped person only in an attended run, only someone who replied (never "not
 * interested"), only their own message (its verified author), only the reply that stopped them or a later message, and only once per message (claimed by the caller).
 * Throws when it cannot be sure.
 */
export async function stoppedRecipients(userIds: Array<string | undefined>, recipients: unknown[], answering?: Answering): Promise<string[]> {
  if (!(await enforced())) return []; // nothing else is read or parsed: exactly as before this setting
  const addresses = [...new Set(recipients.flatMap((r) => addressesOf(r)).map(lower))];
  const stops = await activeStopsOf(userIds, addresses);
  const stopped = addresses.filter((a) => stops.has(a));
  if (stopped.length === 0 || !answering || answering.unattended) return stopped;
  const message = await answering.read();
  const mayAnswer = (a: string) => {
    const stop = stops.get(a)!;
    return stop.kind === 'replied' && !!message && message.author === a && (message.id === stop.replyId || message.at >= time(stop.at));
  };
  const rest = stopped.filter((a) => !mayAnswer(a));
  if (rest.length === 0) answering.answered = { accountId: answering.accountId, messageId: answering.messageId };
  return rest;
}

/**
 * The message being answered: who wrote it, as the mailbox says (verified by Google, or, Outlook handing over no such result, its one plainly written From), and when
 * it arrived. Null when not certain.
 */
export async function answeredMessage(provider: Pick<IEmailService, 'getInboundMessage' | 'getEmails'>, ownerUserId: string, accountId: string, messageId: unknown): Promise<AnsweredMessage | null> {
  if (typeof messageId !== 'string' || !messageId) return null;
  try {
    if (provider.getInboundMessage) {
      const message = await provider.getInboundMessage(ownerUserId, accountId, messageId);
      const author = senderOf(message);
      if (message.id !== messageId) return null;
      return { id: message.id, author: author && isSenderAuthenticated(message.authenticationResults, author) ? author : null, at: time(message.receivedAt) };
    }
    const [message] = await provider.getEmails(ownerUserId, accountId, [messageId]);
    if (!message || !('from' in message) || message.id !== messageId) return null;
    return { id: message.id, author: plainMailbox(message.from), at: time(message.receivedAt ?? message.date) };
  } catch (err) {
    console.warn('[outreachStop] could not read the message being answered:', (err as Error).name);
    return null;
  }
}

/** The sentence a customer reads on a contact that is kept out, from the address row; null when nothing stops them or it cannot be read. */
export async function outreachStopNotice(userIds: Array<string | undefined>, lead: any): Promise<string | null> {
  let stop: StopRow | undefined;
  try {
    const email = plainMailbox(String(lead?.email ?? ''));
    stop = email ? (await stoppedAmong(userIds, [email])).get(email) : undefined;
  } catch (err) {
    console.warn('[outreachStop] could not read the stop for the contact page:', (err as Error).name);
    return null;
  }
  if (!stop) return null;
  const day = Number.isFinite(time(stop.at)) ? ` on ${new Date(time(stop.at)).toUTCString().slice(5, 16)}` : '';
  return stop.kind === 'replied'
    ? `This person replied to one of your outreach emails${day}, so they get no more automated outreach. You can still write to them yourself, or bring them back.`
    : `This person answered one of your outreach emails${day} that they are not interested, or asked you to stop, so they get no more automated outreach. Only a person on your team can bring them back.`;
}

/**
 * A person brings somebody back, for their whole organisation: the stop row of every scope involved, each only while it is as read (a reply that arrives meanwhile
 * wins and counts as failed: look again). The display copies on the lead rows are cleared best effort.
 */
export async function resumeOutreach(userIds: Array<string | undefined>, lead: any, by: string): Promise<{ resumed: number; failed: number }> {
  const email = plainMailbox(String(lead?.email ?? ''));
  let resumed = 0;
  let failed = 0;
  if (email) {
    for (const scope of await scopesOf(userIds)) {
      try {
        const row = await getStop(scope, email, true);
        if (!isActive(row)) continue;
        if (await resumeStop(row, by)) resumed++;
        else failed++;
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

/**
 * A LinkedIn send an agent makes to a CRM lead: refused when the lead is do-not-contact or replied to our outreach (a LinkedIn message is automated outreach too).
 * Null when it may go, or when no lead of the caller is named (there is then no address to check; see the dev note). Refused when it cannot be checked.
 */
export async function linkedInLeadRefusal(userId: string, listId: unknown, leadId: unknown): Promise<{ success: false; blocked: true; reason: string; error: string } | null> {
  if (typeof listId !== 'string' || !listId || typeof leadId !== 'string' || !leadId) return null;
  try {
    const list: any = await crmDb.getLeadListById(listId);
    if (!list || !(await canAccessCrmList(userId, list))) return null; // not a lead of this user: the action's own checks answer that
    const lead: any = await crmDb.getLeadById(listId, leadId, { consistentRead: true } as any);
    if (!lead) return null;
    if (isDoNotContact(lead)) return { success: false, blocked: true, reason: 'do_not_contact', error: `Not sent: this contact is marked do-not-contact (${getDoNotContactReason(lead) ?? 'do-not-contact'}). Change their status first if that is wrong.` };
    if (isStoppedLead(await stoppedAmong([userId, list.userId], [lead.email]), lead)) {
      return { success: false, blocked: true, reason: 'replied', error: 'Not sent: this person replied to one of your outreach emails, so automated outreach to them is stopped, on LinkedIn too. Do not try to reach them another way. Tell the user: a person can write to them, or bring them back on the contact page in the CRM.' };
    }
    return null;
  } catch (err) {
    console.error('[outreachStop] could not check a LinkedIn send:', (err as Error).name);
    return { success: false, blocked: true, reason: 'replied_unverified', error: 'Not sent: could not check whether this person has replied to earlier outreach or is marked do-not-contact, so nothing was sent. Tell the user and let them decide; do not retry in a loop.' };
  }
}
