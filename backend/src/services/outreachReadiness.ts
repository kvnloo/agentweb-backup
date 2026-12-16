import { recipientTrust } from './contactGuard';
import { youngSenderWarning } from './senderDomainAge';

/**
 * ENG-3401: one check before cold outreach goes out, so what happened to Keensight (41 emails, 27 bounced, nothing verified, nobody asked) cannot be
 * done by an agent or a sequence in one go. A recipient that is a CRM lead of the sender's owner is looked at; an address that is not a lead (a reply to
 * a customer, a one-off) is not gated at all.
 *
 * - An address validation has found undeliverable is refused outright.
 * - An address with no validation result (or a risky one), or a sender on a young domain with no warm-up, needs the user's yes: the answer says how
 *   many, and the caller must ask the user and send again with `acknowledge_unverified`.
 */

export interface OutreachCheck {
  /** Recipients that are leads of ours. */
  leads: number;
  undeliverable: string[];
  risky: string[];
  unvalidated: string[];
  senderWarnings: string[];
  needsConfirmation: boolean;
}

export interface OutreachInput {
  userIds: Array<string | undefined>;
  recipients: unknown[];
  senderEmail?: string;
  warmupStartedAt?: string;
  /** A reply inside an existing conversation is not cold outreach. */
  isReply?: boolean;
}

export const EMPTY_OUTREACH_CHECK: OutreachCheck = { leads: 0, undeliverable: [], risky: [], unvalidated: [], senderWarnings: [], needsConfirmation: false };

export async function checkOutreach(input: OutreachInput): Promise<OutreachCheck> {
  if (input.isReply) return EMPTY_OUTREACH_CHECK;
  const trusts = await recipientTrust(input.userIds, ...input.recipients);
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

export function confirmationMessage(check: OutreachCheck): string {
  const parts: string[] = [];
  if (check.unvalidated.length) parts.push(`${check.unvalidated.length} of ${check.leads} recipient(s) have no email verification at all`);
  if (check.risky.length) parts.push(`${check.risky.length} of ${check.leads} are marked risky by email validation`);
  for (const w of check.senderWarnings) parts.push(w);
  return `Not sent yet: ${parts.join('; ')}. Sending to unverified addresses is how bounces and blocked sending domains happen. `
    + 'Tell the user these exact numbers and ask whether to send anyway. Only if the user answers yes in their own message, call this tool again with acknowledge_unverified=true. '
    + 'Do not call these addresses verified, and do not call a send delivered when the mail provider has only accepted it.';
}
