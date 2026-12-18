import { blockedMessage, blockedRecipients, contactCheckFailureMessage, recipientTrust, tooManyRecipientsError, unreadableRecipientError } from './contactGuard';
import { PROVIDER_TO_PLATFORM } from './crmSenderTypes';
import { userDb } from './db';
import { emailEventsDb } from './emailEventsDb';
import { emailTrust, type EmailTrust } from './emailTrust';
import { plainAddressDomain, senderAddressProblem, sendingDomainsOf } from './senderAddressPolicy';

/**
 * ENG-3401: what a person's send from the CRM screens checks about who it goes to. The same do-not-contact guard and validation lookup as Emma's direct sends,
 * with one difference: an address with no validation result (or a risky one) is left to the person pressing Send, who sees its badge. Asking them first needs a
 * confirmation in the portal, which these screens do not have.
 */

export interface SendRefusal { status: 409 | 422 | 503; code: string; message: string }

function failedCheck(e: unknown, what: 'do-not-contact' | 'email validation'): SendRefusal {
  console.error(`[crmSendGuard] ${what} check failed, not sending:`, e instanceof Error ? e.message : e);
  const reason = contactCheckFailureMessage(e);
  if (reason === unreadableRecipientError) return { status: 422, code: 'unreadable_recipient', message: 'Not sent: the email address contains a character or comment that cannot be read safely (a hidden character, quotes or a comment). Change it to a plain address and send again.' };
  if (reason === tooManyRecipientsError) return { status: 422, code: 'too_many_recipients', message: tooManyRecipientsError };
  return what === 'do-not-contact'
    ? { status: 503, code: 'do_not_contact_unverified', message: 'Could not check whether this contact is marked do-not-contact, so nothing was sent. Try again.' }
    : { status: 503, code: 'email_validation_unverified', message: 'Could not check whether this address has been verified, so nothing was sent. Try again.' };
}

/** Do-not-contact anywhere in the account's CRM (or its organization's), not just on the lead that was opened. */
export async function doNotContactRefusal(userIds: Array<string | undefined>, address: string): Promise<SendRefusal | null> {
  try {
    const blocked = await blockedRecipients(userIds, address);
    return blocked.length > 0 ? { status: 409, code: 'do_not_contact', message: blockedMessage(blocked).split(' Do not try')[0] } : null;
  } catch (e) {
    return failedCheck(e, 'do-not-contact');
  }
}

/** An address email validation found undeliverable. `lead`: the lead being sent to, whose own row is used when the lookup finds nothing. */
export async function undeliverableRefusal(userIds: Array<string | undefined>, address: string, lead?: unknown): Promise<SendRefusal | null> {
  try {
    const trusts = await recipientTrust(userIds, address);
    const exact = trusts.find((t) => t.address === address.trim().toLowerCase());
    // No result for exactly this address (the field holds `Pat <a@b>` or two addresses): any address read out of it that was found undeliverable refuses the send.
    const trust: EmailTrust | undefined = exact ? exact.trust : trusts.some((t) => t.trust === 'undeliverable') ? 'undeliverable' : lead ? emailTrust(lead) : undefined;
    return trust === 'undeliverable'
      ? { status: 409, code: 'undeliverable', message: 'Not sent: email validation found this address cannot receive mail (it does not exist or is refused). Correct the address, or validate it again if it was fixed.' }
      : null;
  } catch (e) {
    return failedCheck(e, 'email validation');
  }
}

/**
 * Whether `messageId` is an email this address really sent to one of these accounts or their teammates (the event the portal's Reply button answers).
 * `sender`: the address the reply goes out from; its domain is looked at too when the account may send from it (a domain the organization keeps).
 */
export async function isReplyToReceivedEmail(userIds: string[], address: string, messageId: unknown, sender?: unknown): Promise<boolean> {
  if (typeof messageId !== 'string' || !messageId) return false;
  try {
    const domains = new Set<string>();
    for (const userId of new Set(userIds)) for (const d of await sendingDomainsOf(await userDb.getUserById(userId))) domains.add(d);
    const senderDomain = plainAddressDomain(sender);
    if (senderDomain && !domains.has(senderDomain) && !(await senderAddressProblem(userIds[0], sender))) domains.add(senderDomain);
    for (const domain of domains) {
      const events = (await emailEventsDb.getEventsByEmailDomainAndLeadEmail(domain, address.trim().toLowerCase())) as any[];
      if ((events ?? []).some((e) => e?.eventType === 'email.received' && [e?.data?.email_id, e?.data?.message_id].includes(messageId))) return true;
    }
  } catch (e) {
    console.error('[crmSendGuard] could not look up the email being replied to:', e instanceof Error ? e.message : e);
  }
  return false;
}

/**
 * A test send: to the sender's own addresses it always goes (their login, and the address of a mailbox they connected), even when that address is also a lead
 * that unsubscribed while testing the link. Any other address, a configured sender's included (its address is not tied to anything when it was saved outside
 * the senders screen, or before that screen checked it), is checked like a real send, so a test cannot reach a contact a real send may not. Keyed by the
 * recipient as given.
 */
export async function testRecipientRefusals(userIds: string[], callerEmail: string | undefined, recipients: string[]): Promise<Map<string, SendRefusal>> {
  const own = new Set<string>();
  const add = (e: unknown) => { if (typeof e === 'string' && e.trim()) own.add(e.trim().toLowerCase()); };
  add(callerEmail);
  try {
    const user = await userDb.getUserById(userIds[0]);
    add(user?.email);
    const mailboxPlatforms = new Set(Object.values(PROVIDER_TO_PLATFORM));
    for (const a of (user?.connected_accounts ?? []) as any[]) if (mailboxPlatforms.has(a?.platform)) add(a?.config?.email || a?.account_id); // the mailbox address, as validateSender reads it
  } catch (e) {
    console.error('[crmSendGuard] could not read the account\'s own addresses, checking every test recipient:', e instanceof Error ? e.message : e);
  }
  const refusals = new Map<string, SendRefusal>();
  for (const recipient of recipients) {
    if (own.has(recipient.trim().toLowerCase())) continue;
    const refusal = (await doNotContactRefusal(userIds, recipient)) ?? (await undeliverableRefusal(userIds, recipient));
    if (refusal) refusals.set(recipient, refusal);
  }
  return refusals;
}
