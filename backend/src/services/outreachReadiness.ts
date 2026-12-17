import { recipientTrust } from './contactGuard';
import { stoppedRecipients } from './outreachStop';
import { youngSenderWarning } from './senderDomainAge';
import type { EmailTrust } from './emailTrust';

/**
 * ENG-3401: one check before cold outreach goes out, so what happened to Keensight (41 emails, 27 bounced, nothing verified, nobody asked) cannot be
 * done by an agent or a sequence in one go. A recipient that is a CRM lead of the sender's owner is looked at; an address that is not a lead (a reply to
 * a one-off) is not gated at all.
 *
 * - An address validation has found undeliverable is refused outright.
 * - An address with no validation result (or a risky one), or a sender on a young domain with no warm-up, needs the user's yes: the answer says how
 *   many, and the caller must ask the user and send again with `acknowledge_unverified`.
 * - A person who replied to our outreach is not written to by an agent (setting `reply_stops_outreach_mode`, see outreachStop), except by the generic email tool while a
 *   person in the conversation directs it, and never somebody who said they are not interested (stop policy `directed`, below).
 */

export interface OutreachCheck {
  /** Recipients that are leads of ours. */
  leads: number;
  undeliverable: string[];
  risky: string[];
  unvalidated: string[];
  senderWarnings: string[];
  needsConfirmation: boolean;
  /** Recipients kept out of automated outreach because they replied, that this send may not reach; only there when there are any. */
  stopped?: string[];
  /** Of those, the ones who said they are not interested or asked us to stop. */
  stoppedNotInterested?: string[];
  /** Recipients who replied that this send may still reach, because a person is directing it (stop policy `directed`). */
  directedToStopped?: number;
  /** Whether they replied could not be read: nothing may be sent. */
  stopUnverified?: true;
}

/**
 * Who of the people kept out of automated outreach a send may reach. `never` (the default): nobody (the lead tools, the API and MCP, any run nobody is directing).
 * `directed`: a send a person in the conversation is directing, through the generic email tool, may reach somebody who replied, never somebody who said they are
 * not interested.
 */
export type StopPolicy = 'never' | 'directed';

export interface OutreachInput {
  userIds: Array<string | undefined>;
  recipients: unknown[];
  senderEmail?: string;
  warmupStartedAt?: string;
  /** The recipient is a lead of ours whose own row says this: used when the address lookup finds nothing (a lead stored as `Name <a@b>`). */
  leadTrust?: EmailTrust;
  /** Judge only this address: a send to ONE lead's address (o'brien@ also reads as brien@, which may be another lead's). */
  exactAddress?: string;
  /** Default `never`. */
  stopPolicy?: StopPolicy;
}

export const EMPTY_OUTREACH_CHECK: OutreachCheck = { leads: 0, undeliverable: [], risky: [], unvalidated: [], senderWarnings: [], needsConfirmation: false };

export async function checkOutreach(input: OutreachInput): Promise<OutreachCheck> {
  const check = await checkTrust(input);
  try {
    const exact = input.exactAddress?.trim().toLowerCase();
    const stops = await stoppedRecipients(input.userIds, exact ? [exact] : input.recipients); // a send to ONE lead's address judges only that address
    if (stops.length === 0) return check;
    const notInterested = stops.filter((s) => s.kind === 'not_interested').map((s) => s.address);
    if (input.stopPolicy === 'directed') {
      return notInterested.length > 0 ? { ...check, stopped: notInterested, stoppedNotInterested: notInterested } : { ...check, directedToStopped: stops.length };
    }
    return { ...check, stopped: stops.map((s) => s.address), ...(notInterested.length > 0 ? { stoppedNotInterested: notInterested } : {}) };
  } catch (e) {
    console.error('[outreachGate] could not check who replied, not sending:', e instanceof Error ? e.name : 'UnknownError');
    return { ...check, stopUnverified: true };
  }
}

async function checkTrust(input: OutreachInput): Promise<OutreachCheck> {
  // A reply is checked like any other send: the id of an earlier message proves nothing about who the new message goes to (Outlook ignores it, and Gmail does
  // not compare the recipients with that message), so it cannot waive the check.
  let trusts = await recipientTrust(input.userIds, ...input.recipients);
  if (input.exactAddress) { const want = input.exactAddress.trim().toLowerCase(); if (trusts.some((t) => t.address === want)) trusts = trusts.filter((t) => t.address === want); } // only when this very address was read: a stored `Pat <a@b>` is judged by every address in it
  if (trusts.length === 0 && input.leadTrust) trusts = [{ address: String(input.recipients[0] ?? ''), trust: input.leadTrust }];
  if (trusts.length === 0) return EMPTY_OUTREACH_CHECK;
  const pick = (t: string) => trusts.filter((x) => x.trust === t).map((x) => x.address);
  const undeliverable = pick('undeliverable');
  const risky = pick('risky');
  const unvalidated = pick('unvalidated');
  const warning = await youngSenderWarning(input.senderEmail, input.warmupStartedAt).catch(() => null);
  const senderWarnings = warning ? [warning] : [];
  return { leads: trusts.length, undeliverable, risky, unvalidated, senderWarnings, needsConfirmation: undeliverable.length === 0 && (risky.length + unvalidated.length + senderWarnings.length) > 0 };
}

export const undeliverableMessage = (addresses: string[]): string =>
  `Not sent: ${addresses.join(', ')} ${addresses.length === 1 ? 'was' : 'were'} checked by email validation and cannot receive mail (the address does not exist or is refused). `
  + 'Take them out of this send and tell the user which addresses were refused and why; do not retry them.';

/**
 * What an agent is told when somebody it wants to write to replied to our outreach. It names no other tool or way to reach them: every such way is refused too.
 * `noUser`: nobody is directing this run (a schedule, an unattended run, the API or MCP).
 */
export function stoppedMessage(addresses: string[], notInterested: string[] = [], noUser = false): string {
  const ni = new Set(notInterested);
  const replied = addresses.filter((a) => !ni.has(a));
  const who = [
    ...(replied.length ? [`${replied.join(', ')} replied to one of your outreach emails`] : []),
    ...(notInterested.length ? [`${notInterested.join(', ')} said they are not interested, or asked you to stop`] : []),
  ].join('; ');
  return `Not sent: ${who}, so automated outreach to them is stopped. Do not try to reach them another way. `
    + (noUser ? 'Nobody is directing this run: do not retry, and report them as not sent. ' : 'Tell the user. ')
    + 'Only a person can bring them back, on the contact page in the CRM.';
}
export const stopUnverifiedMessage = 'Not sent: could not check whether a recipient has replied to earlier outreach, so nothing was sent. Tell the user and let them decide; do not retry in a loop and do not try to reach this person another way.';

/** What the agent is told when the validation lookup itself failed (the send is refused, not attempted). */
export const validationLookupFailedMessage = 'Not sent: could not check whether the recipient addresses have been verified, so nothing was sent. Tell the user and let them decide; do not retry in a loop.';

export function confirmationMessage(check: OutreachCheck, unattended = false): string {
  const parts: string[] = [];
  if (check.unvalidated.length) parts.push(`${check.unvalidated.length} of ${check.leads} recipient(s) have no email verification at all`);
  if (check.risky.length) parts.push(`${check.risky.length} of ${check.leads} are marked risky by email validation`);
  for (const w of check.senderWarnings) parts.push(w);
  const unverified = check.unvalidated.length + check.risky.length > 0;
  return `Not sent yet: ${parts.join('; ')}. `
    + (unverified ? 'Sending to unverified addresses is how bounces and blocked sending domains happen. ' : '')
    + (unattended
      ? 'There is no user in this run to ask and a yes cannot be given here: do not retry and do not call this tool again for these recipients. Report them as not sent, with these numbers. '
      : 'Tell the user these exact numbers and ask whether to send anyway. Only if the user answers yes in their own message, call this tool again with acknowledge_unverified=true. ')
    + 'Do not call these addresses verified, and do not call a send delivered when the mail provider has only accepted it.';
}

export interface GateRefusal {
  success: false;
  /** Not a failure of the tool: it declined. Keeps it out of the repeated-failure breaker and out of "the step was done" counts. */
  blocked: true;
  reason: 'undeliverable' | 'needs_confirmation' | 'email_validation_unverified' | 'replied' | 'replied_unverified';
  code: 409 | 428 | 503;
  message: string;
  error: string;
  requires_confirmation?: boolean;
  unvalidated?: number;
  risky?: number;
  senderWarnings?: string[];
}

/**
 * The whole gate for one Emma tool send: null when the send may go ahead, the refusal to hand back otherwise. `acknowledged` is the model's
 * acknowledge_unverified (false for an unattended run, see the callers); a lookup that fails refuses.
 */
export async function outreachGateRefusal(
  input: OutreachInput, acknowledged: boolean,
  /** `noUser`: nobody is directing the run (for the stop's wording). `directed`: filled in when the send may go to people who replied (policy `directed`), with how many. */
  who: { userId?: string; unattended?: boolean; noUser?: boolean; directed?: { toStopped: number } },
): Promise<GateRefusal | null> {
  let gate: OutreachCheck;
  try {
    gate = await checkOutreach(input);
  } catch (e) {
    console.error('[outreachGate] email validation check failed, not sending:', e instanceof Error ? e.message : e);
    const why = e instanceof Error ? e.message : '';
    // Two refusals a retry cannot fix: say what to change instead of "could not check".
    if (/could not be read|too long/.test(why)) return { success: false, blocked: true, reason: 'email_validation_unverified', code: 503, message: 'Could not read a recipient address', error: 'Not sent: a recipient address could not be read safely (a hidden character, quotes, a comment or a very long entry). Ask the user to correct that address, then send again.' };
    if (/Too many recipients/.test(why)) return { success: false, blocked: true, reason: 'email_validation_unverified', code: 503, message: 'Too many recipients', error: 'Not sent: too many recipients in one send to check. Split it into smaller sends.' };
    return { success: false, blocked: true, reason: 'email_validation_unverified', code: 503, message: 'Could not check email validation', error: validationLookupFailedMessage };
  }
  if (gate.stopUnverified) return { success: false, blocked: true, reason: 'replied_unverified', code: 503, message: 'Could not check earlier replies', error: stopUnverifiedMessage };
  if (gate.stopped) return { success: false, blocked: true, reason: 'replied', code: 409, message: 'Replied to earlier outreach', error: stoppedMessage(gate.stopped, gate.stoppedNotInterested, who.noUser === true || who.unattended === true) };
  if (gate.undeliverable.length > 0) return { success: false, blocked: true, reason: 'undeliverable', code: 409, message: 'Undeliverable address', error: undeliverableMessage(gate.undeliverable) };
  if (gate.directedToStopped && who.directed) who.directed.toStopped = gate.directedToStopped;
  if (!gate.needsConfirmation) return null;
  if (!acknowledged) {
    return {
      success: false, blocked: true, reason: 'needs_confirmation', code: 428, message: "Needs the user's confirmation", error: confirmationMessage(gate, who.unattended === true),
      requires_confirmation: true, unvalidated: gate.unvalidated.length, risky: gate.risky.length, senderWarnings: gate.senderWarnings,
    };
  }
  console.warn('[outreachGate] send to unverified recipient acknowledged', { userId: who.userId, unvalidated: gate.unvalidated.length, risky: gate.risky.length, senderWarnings: gate.senderWarnings.length });
  return null;
}
