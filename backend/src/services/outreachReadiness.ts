import { recipientTrust } from './contactGuard';
import { stoppedRecipients, type Answering } from './outreachStop';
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
 * - A person who replied to our outreach is not written to by an agent, except, in an attended run, to answer their own message once (setting `reply_stops_outreach_mode`, see outreachStop).
 */

export interface OutreachCheck {
  /** Recipients that are leads of ours. */
  leads: number;
  undeliverable: string[];
  risky: string[];
  unvalidated: string[];
  senderWarnings: string[];
  needsConfirmation: boolean;
  /** Recipients kept out of automated outreach because they replied; only there when there are any. */
  stopped?: string[];
  /** Whether they replied could not be read: nothing may be sent. */
  stopUnverified?: true;
}

/** What an agent says an email is. Outreach (the default) is kept from people who replied to earlier outreach and its replies are watched; transactional is neither, and is still refused to do-not-contact. */
export type SendPurpose = 'outreach' | 'transactional';
/** The `purpose` argument of an agent's email tool: outreach when not given; anything else is refused (null). */
export const sendPurposeOf = (value: unknown): SendPurpose | null =>
  value === undefined || value === null || value === '' ? 'outreach' : value === 'outreach' || value === 'transactional' ? value : null;
export const PURPOSE_INVALID_MESSAGE = 'Not sent: purpose must be "outreach" or "transactional". Cold or sales email is outreach.';

export interface OutreachInput {
  userIds: Array<string | undefined>;
  recipients: unknown[];
  senderEmail?: string;
  warmupStartedAt?: string;
  /** The recipient is a lead of ours whose own row says this: used when the address lookup finds nothing (a lead stored as `Name <a@b>`). */
  leadTrust?: EmailTrust;
  /** Judge only this address: a send to ONE lead's address (o'brien@ also reads as brien@, which may be another lead's). */
  exactAddress?: string;
  /** The message this send answers (outreachStop.answeredMessage reads it, only when a recipient is stopped). Its `answered` is set when the caller must claim the answer. */
  answering?: Answering;
  /** Transactional: the reply stop is not checked (everything else is). */
  purpose?: SendPurpose;
}

export const EMPTY_OUTREACH_CHECK: OutreachCheck = { leads: 0, undeliverable: [], risky: [], unvalidated: [], senderWarnings: [], needsConfirmation: false };

export async function checkOutreach(input: OutreachInput): Promise<OutreachCheck> {
  const check = await checkTrust(input);
  try {
    const exact = input.exactAddress?.trim().toLowerCase();
    if (input.purpose === 'transactional') return check;
    const stopped = await stoppedRecipients(input.userIds, exact ? [exact] : input.recipients, input.answering); // a send to ONE lead's address judges only that address
    return stopped.length > 0 ? { ...check, stopped } : check;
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

/** What an agent is told when somebody it wants to write to has replied to our outreach. */
export const stoppedMessage = (addresses: string[]): string =>
  `Not sent: ${addresses.join(', ')} replied to an earlier outreach email, so automated outreach to them is stopped. `
  + 'Do not try to reach them another way. While the user is in this conversation you may answer what they wrote once: reply to their own latest message (the email tool with reply_to_message_id set to its id, to nobody else who is stopped). '
  + 'Not in a scheduled or unattended run, and not if they said they are not interested. For anything else tell the user: a person can bring them back on the contact page in the CRM.';
/** The agent already answered that message once. */
export const alreadyAnsweredMessage = 'Not sent: that message from a person who replied to your outreach has already been answered by an agent. Tell the user; a person can write to them, or bring them back on the contact page in the CRM.';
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
export async function outreachGateRefusal(input: OutreachInput, acknowledged: boolean, who: { userId?: string; unattended?: boolean }): Promise<GateRefusal | null> {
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
  if (gate.stopped) return { success: false, blocked: true, reason: 'replied', code: 409, message: 'Replied to earlier outreach', error: stoppedMessage(gate.stopped) };
  if (gate.undeliverable.length > 0) return { success: false, blocked: true, reason: 'undeliverable', code: 409, message: 'Undeliverable address', error: undeliverableMessage(gate.undeliverable) };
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
