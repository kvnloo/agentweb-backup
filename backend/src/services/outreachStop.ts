/**
 * ENG-3401: a person who replied to our outreach is kept out of automated outreach (setting `reply_stops_outreach_mode`: off, detect, mark; see replyOptOutMode).
 * The mark is `outreachStop` on the lead. It is found by address over all our rows (the owner's and their organisation's), so one marked row stops the person in every list and
 * a later import does not lose it. What proves a reply is decided in optOutReply, gmailOptOutSweep and dripNativeMailCheck; here: the mark, who it stops, and bringing back.
 * Only `mark` stops anybody. When the setting cannot be read nobody is marked, but somebody already marked is still not written to.
 */
import { crmDb } from './db';
import { addressesOf, leadRowsReader, ourLeadRowsFor } from './contactGuard';
import type { IEmailService } from './emailProviderService';
import { isSenderAuthenticated, senderOf } from './optOutReply';
import { getReplyStopMode } from './replyOptOutMode';
import { plainMailbox } from './strictAddress';

export type OutreachStopKind = 'replied' | 'not_interested';
/** As stored on the lead. `at` is when the latest reply arrived; a person brought them back when `resumedAt` is not before it. */
export interface OutreachStop { at: string; kind: OutreachStopKind; resumedAt?: string; resumedBy?: string }
export interface ActiveStop { at: number; kind: OutreachStopKind }

const time = (v: unknown): number => { const t = Date.parse(String(v ?? '')); return Number.isFinite(t) ? t : NaN; };
const enforced = async (): Promise<boolean> => { const mode = await getReplyStopMode(); return mode === 'mark' || mode === 'unknown'; };

/** The stop in force on this row, or null. A value that cannot be read is a stop. */
export function activeStop(row: any): ActiveStop | null {
  const stored = row?.outreachStop;
  if (stored === undefined || stored === null) return null;
  const at = time(stored.at);
  if (time(stored.resumedAt) >= at) return null;
  return { at: Number.isNaN(at) ? Infinity : at, kind: stored.kind === 'replied' ? 'replied' : 'not_interested' };
}

/** The one stop of a person with several rows: the latest reply, and "not interested" if any row says so. */
const combined = (stops: Array<ActiveStop | null>): ActiveStop | null => {
  const active = stops.filter((s): s is ActiveStop => !!s);
  if (active.length === 0) return null;
  return { at: Math.max(...active.map((s) => s.at)), kind: active.some((s) => s.kind === 'not_interested') ? 'not_interested' : 'replied' };
};

const iso = (ms: number): string => new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();
const keyOf = (row: any): string => `${row.listId}|${row.leadId}`;

/**
 * Marks every row of ours with this address. A reply that was already counted changes nothing, so reading it again does not undo a person's decision to bring them back; a newer
 * one stops them again. "Not interested" is never softened by a later reply: only a person lifts it. `failed` > 0: call again.
 */
export async function markOutreachStop(userId: string, address: string, reply: { receivedAt?: string; kind: OutreachStopKind }): Promise<{ stopped: number; failed: number; /** Counted before, and a person has brought them back since. */ lifted?: true }> {
  const rows = await ourLeadRowsFor([userId], address);
  const at = Number.isNaN(time(reply.receivedAt)) ? Date.now() : time(reply.receivedAt);
  const before = combined(rows.map(activeStop));
  const counted = Math.max(...rows.map((r) => time(r.outreachStop?.at)).filter((t) => !Number.isNaN(t)), -Infinity);
  if (!before && at <= counted) return { stopped: 0, failed: 0, lifted: true };
  const now = combined([before, { at, kind: reply.kind }])!;
  let stopped = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      if (await writeStop(row, address, now)) stopped++;
    } catch (err) {
      failed++;
      console.error(`[outreachStop] could not mark lead ${row.leadId}:`, (err as Error).name);
    }
  }
  return { stopped, failed };
}

/** Writes the stop on one row unless it already says as much. The lookup may lag, so the row itself is read first, and the write happens only while it is as it was read. */
async function writeStop(found: any, address: string, stop: ActiveStop): Promise<boolean> {
  const email = address.trim().toLowerCase();
  for (let attempt = 0; attempt < 3; attempt++) {
    const row: any = await crmDb.getLeadById(found.listId, found.leadId, { consistentRead: true } as any);
    if (!row || String(row.email ?? '').trim().toLowerCase() !== email) return false;
    const own = activeStop(row);
    const next = combined([own, stop])!;
    if (own && own.at === next.at && own.kind === next.kind) return false;
    if (!own && time(row.outreachStop?.at) >= stop.at) return false; // this reply was counted here, and a person brought them back since
    if (await crmDb.setLeadOutreachStop(row, { at: iso(next.at), kind: next.kind })) return true;
  }
  throw new Error('the lead kept changing');
}

/** Looks up the stop of an address, for callers that ask about many. Throws when it cannot be sure. */
export function outreachStopReader(userIds: Array<string | undefined>): (address: string, lead?: { listId: string; leadId: string }) => Promise<ActiveStop | null> {
  const rowsFor = leadRowsReader(userIds);
  return async (address, lead) => {
    const rows = await rowsFor(address);
    const stop = combined(rows.map(activeStop));
    // The customer looks at THIS row: it gets the mark that another list holds, so that it shows why the person is kept out. Best effort.
    const own = stop && lead && rows.find((r) => keyOf(r) === keyOf(lead) && !activeStop(r));
    if (own) await writeStop(own, address, stop).catch((err) => console.warn(`[outreachStop] could not copy the mark to lead ${own.leadId}:`, (err as Error).name));
    return stop;
  };
}

/** For enrolling many: whether this lead is stopped. Null when the setting does not stop anybody. A failed lookup enrolls: the worker checks again before every send. */
export async function enrollmentStopCheck(userId: string): Promise<((input: { listId: string; leadId: string; leadEmail: string }) => Promise<OutreachStopKind | null>) | null> {
  if ((await getReplyStopMode()) !== 'mark') return null;
  const read = outreachStopReader([userId]);
  return async (input) => {
    if (plainMailbox(input.leadEmail) === null) return null; // enrolled under a LinkedIn profile: no address to look up
    try {
      return (await read(input.leadEmail, input))?.kind ?? null;
    } catch (err) {
      console.error(`[outreachStop] could not check lead ${input.leadId} at enrolment:`, (err as Error).name);
      return null;
    }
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
 * Whether the person of this enrollment is stopped: checked before every step. A sequence that the person's own later action started (a form) goes on. Throws when it cannot be read.
 */
export async function isEnrollmentStopped(enrollment: { userId: string; enrolledAt: string; inbound?: boolean; autoEnrolled?: boolean }, lead: any): Promise<boolean> {
  if (!(await enforced())) return false;
  const email = String(lead?.email ?? '').trim();
  const stop = combined([activeStop(lead), email ? await outreachStopReader([enrollment.userId])(email, lead) : null]);
  if (!stop) return false;
  return !((enrollment.inbound === true || enrollment.autoEnrolled === true) && time(enrollment.enrolledAt) > stop.at);
}

/**
 * The recipients of an agent's direct send who are stopped. Nobody is when they all are the person whose own message is being answered (`answering` reads its author, and only if it matters).
 * Throws when it cannot be sure.
 */
export async function stoppedRecipients(userIds: Array<string | undefined>, recipients: unknown[], answering?: () => Promise<string | null>): Promise<string[]> {
  if (!(await enforced())) return [];
  const read = outreachStopReader(userIds);
  const stopped: string[] = [];
  for (const address of new Set(recipients.flatMap((r) => addressesOf(r)))) if (await read(address)) stopped.push(address);
  if (stopped.length === 0 || !answering) return stopped;
  const author = await answering();
  return stopped.every((address) => address === author) ? [] : stopped;
}

/** Who wrote the message being answered, as the mailbox says: verified by Google, or (Outlook, which hands over no such result) its one plainly written From. Null when not certain. */
export async function authorOfMessage(provider: Pick<IEmailService, 'getInboundMessage' | 'getEmails'>, ownerUserId: string, accountId: string, messageId: unknown): Promise<string | null> {
  if (typeof messageId !== 'string' || !messageId) return null;
  try {
    if (provider.getInboundMessage) {
      const message = await provider.getInboundMessage(ownerUserId, accountId, messageId);
      const author = senderOf(message);
      return message.id === messageId && author && isSenderAuthenticated(message.authenticationResults, author) ? author : null;
    }
    const [message] = await provider.getEmails(ownerUserId, accountId, [messageId]);
    return message && 'from' in message ? plainMailbox(message.from) : null;
  } catch (err) {
    console.warn('[outreachStop] could not read the message being answered:', (err as Error).name);
    return null;
  }
}

/** The sentence a customer reads on a contact that is kept out; null when nothing stops them. */
export async function outreachStopNotice(lead: any): Promise<string | null> {
  const stop = activeStop(lead);
  if (!stop || !(await enforced())) return null;
  const day = Number.isFinite(stop.at) ? ` on ${new Date(stop.at).toUTCString().slice(5, 16)}` : '';
  return stop.kind === 'replied'
    ? `This person replied to one of your outreach emails${day}, so they get no more automated outreach. You can still write to them yourself, or bring them back.`
    : `This person answered one of your outreach emails${day} that they are not interested, or asked you to stop, so they get no more automated outreach. Only a person on your team can bring them back.`;
}

/**
 * A person brings somebody back: every row of ours with the address. One row that is left stopped keeps them out, so a partial failure is safe and is reported. A reply that
 * arrives meanwhile is not overwritten (it counts as failed: look again).
 */
export async function resumeOutreach(userIds: Array<string | undefined>, lead: any, by: string): Promise<{ resumed: number; failed: number }> {
  const email = String(lead.email ?? '').trim();
  const rows = new Map<string, any>([lead, ...(email ? await ourLeadRowsFor(userIds, email) : [])].map((r) => [keyOf(r), r]));
  let resumed = 0;
  let failed = 0;
  for (const found of rows.values()) {
    try {
      const row: any = await crmDb.getLeadById(found.listId, found.leadId, { consistentRead: true } as any);
      const stop = activeStop(row);
      if (!stop) continue;
      const at = iso(stop.at);
      if (await crmDb.setLeadOutreachStop(row, { at, kind: stop.kind, resumedAt: iso(Math.max(Date.now(), time(at))), resumedBy: by })) resumed++;
      else failed++;
    } catch (err) {
      failed++;
      console.error(`[outreachStop] could not bring back lead ${found.leadId}:`, (err as Error).name);
    }
  }
  return { resumed, failed };
}
