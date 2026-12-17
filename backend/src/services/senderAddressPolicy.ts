/**
 * ENG-3401: which From address a customer's email may carry when AgentWeb sends it through its own Resend account.
 *
 * One rule, used by every path that puts a customer-chosen address in a Resend From line (sendAsSender's resend branch, which every CRM,
 * sequence, drip and Emma send goes through; the inbound auto-reply; the task notification sender):
 *
 * - The address is written plainly: ASCII `local@domain`, nothing else (no display name, brackets, quotes, white space or line breaks).
 * - Its domain is exactly one registered to the account (emailDomains[], or the legacy emailDomain), or to a member of the same organization, or
 *   one the organization keeps (its holder row names the organization): a domain can be registered by one login only, so a teammate sending from
 *   the company domain depends on the colleague who registered it, and must not lose it when that colleague leaves.
 *   A subdomain, parent domain or look-alike of a registered domain is a different domain and is refused: Resend verifies each on its own.
 * - The display name, if any, has no line break, control character, angle bracket, encoded word (`=?`) or text-direction override, and any
 *   email address written in it is on one of those same domains. Every other name keeps working; formatFromLine quotes the ones that need it.
 *
 * Anything that cannot be confirmed (the account cannot be read) is refused. Connected mailboxes (Gmail, Outlook) are not judged here: their
 * provider sends as the signed-in mailbox whatever From is asked for.
 */

import { orgDb, userDb } from './db';
import { emailDomainHolder } from './emailDomainClaimService';
import { isPublicMailDomain, publicMailDomainAdvice } from './publicMailDomains';

export const SENDER_NOT_ALLOWED_CODE = 'sender_not_allowed';

/** Thrown before anything is sent or any daily-limit slot is used. */
export class SenderAddressNotAllowedError extends Error {
  public readonly code = SENDER_NOT_ALLOWED_CODE;
  public readonly statusCode = 403;
  constructor(message: string) {
    super(message);
    this.name = 'SenderAddressNotAllowedError';
  }
}

const MAX_ADDRESS_LENGTH = 254;
const MAX_NAME_LENGTH = 200;
// A label: letters, digits and inner hyphens. At least two labels, the last alphabetic.
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
// Dot-atom local part: no leading, trailing or doubled dot.
const LOCAL = /^[a-z0-9_%+-]+(?:\.[a-z0-9_%+-]+)*$/;
// Not every invisible character: joiners and variation selectors are part of real names and emoji.
const DIRECTION = /[\u202a-\u202e\u2066-\u2069]/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu; // zero-width characters and marks, U+FEFF, variation selectors
type DomainHolder = { emailDomain?: unknown; emailDomains?: unknown };
type Account = DomainHolder & { userId?: string; orgId?: string | null };

/** The domain of a plainly written address, lowercased, or null when the address is not written plainly. */
export function plainAddressDomain(address: unknown): string | null {
  if (typeof address !== 'string' || address.length === 0 || address.length > MAX_ADDRESS_LENGTH) return null;
  const lower = address.toLowerCase();
  const at = lower.indexOf('@');
  if (at <= 0 || at !== lower.lastIndexOf('@')) return null;
  const local = lower.slice(0, at);
  const domain = lower.slice(at + 1);
  if (local.length > 64 || !LOCAL.test(local) || !DOMAIN.test(domain)) return null;
  return domain;
}

/** The sending domains registered to this account (lowercased). */
export function ownedSendingDomains(user: DomainHolder | null | undefined): Set<string> {
  const out = new Set<string>();
  const add = (d: unknown) => { if (typeof d === 'string' && d.trim()) out.add(d.trim().toLowerCase()); };
  if (Array.isArray(user?.emailDomains)) for (const entry of user!.emailDomains as any[]) add(entry?.domain);
  add(user?.emailDomain);
  return out;
}

/** The domains of anything in a display name that reads as an email address (the at-sign may be a look-alike, the text any script, characters nobody sees removed). */
function addressDomainsInName(name: string): string[] {
  return [...name.replace(INVISIBLE, '').normalize('NFKC').toLowerCase().matchAll(/[^\s@]@([^\s@"'(),;:[\]\\]+\.[^\s@"'(),;:[\]\\]+)/g)].map((m) => m[1].replace(/\.+$/, ''));
}

const UNCONFIRMED = 'Not sent: could not confirm that this sender address belongs to your account. Try again.';

/** The rule itself, for a known set of domains: why this address and name may not be used, or null. */
export function senderAddressProblemFor(owned: Set<string>, address: unknown, name: unknown): string | null {
  const domain = plainAddressDomain(address);
  if (!domain) return 'Not sent: the sender address must be a plain email address (name@yourdomain.com) with nothing else in it.';
  if (name !== undefined && name !== null && name !== '') {
    if (typeof name !== 'string' || name.length > MAX_NAME_LENGTH) return `Not sent: the sender name must be text of at most ${MAX_NAME_LENGTH} characters.`;
    if (CONTROL.test(name) || DIRECTION.test(name) || /[<>]/.test(name) || name.replace(INVISIBLE, '').includes('=?')) return 'Not sent: the sender name cannot contain line breaks, control characters, <, > or =?.';
  }
  if (!owned.has(domain)) {
    // The domain and not the address: refusals are logged on some paths.
    return isPublicMailDomain(domain)
      ? `Not sent: ${publicMailDomainAdvice(domain)}`
      : `Not sent: the sender address is not on a sending domain registered to your account. Register ${domain} as a sending domain in the CRM, or pick another sender.`;
  }
  if (typeof name === 'string' && addressDomainsInName(name).some((d) => !owned.has(d))) {
    return 'Not sent: the sender name contains an email address that is not on a sending domain registered to your account. Use a plain name.';
  }
  return null;
}

/** The sending domains registered to an account and to the members of its organization. */
export async function sendingDomainsOf(user: Account | null | undefined): Promise<Set<string>> {
  const out = ownedSendingDomains(user);
  if (user?.orgId) for (const member of await orgDb.getOrgMembers(user.orgId)) for (const d of ownedSendingDomains(member)) out.add(d);
  return out;
}

/**
 * Why this account may not send from this address and name through AgentWeb's Resend account, or null when it may. A failed read refuses.
 * `loaded`: the account's record when the caller already has it, so that its own domains are settled without another read.
 */
export async function senderAddressProblem(userId: string | undefined, address: unknown, name?: unknown, loaded?: Account | null): Promise<string | null> {
  const domain = plainAddressDomain(address);
  if (!domain) return senderAddressProblemFor(new Set(), address, name); // refused without a read
  if (!userId && !loaded) return UNCONFIRMED;
  try {
    const user = loaded ?? ((await userDb.getUserById(userId!)) as Account | null | undefined);
    if (!user) return UNCONFIRMED;
    let problem = senderAddressProblemFor(ownedSendingDomains(user), address, name);
    if (!problem || !user.orgId) return problem;
    // Only when the account's own domains do not settle it: the organization's, and then the ones it keeps from members who left.
    const allowed = await sendingDomainsOf(user);
    problem = senderAddressProblemFor(allowed, address, name);
    if (!problem) return null;
    for (const d of new Set([domain, ...(typeof name === 'string' ? addressDomainsInName(name) : [])])) {
      if (!allowed.has(d) && DOMAIN.test(d) && (await emailDomainHolder(d))?.orgId === user.orgId) allowed.add(d);
    }
    return senderAddressProblemFor(allowed, address, name);
  } catch (e) {
    console.error('[senderAddressPolicy] could not read the account, refusing the sender:', e instanceof Error ? e.message : e);
    return UNCONFIRMED;
  }
}

/** Throws SenderAddressNotAllowedError when the account may not send from this address and name. */
export async function assertSenderAddressAllowed(userId: string | undefined, address: unknown, name?: unknown): Promise<void> {
  const problem = await senderAddressProblem(userId, address, name);
  if (problem) throw new SenderAddressNotAllowedError(problem);
}

/**
 * The custom From line for a task's notification emails (the task's own sender, else the account's legacy default), or null for the system
 * address. A custom sender that does not pass the check is not used; the email still goes out, from the system address. The owner's record the caller
 * loaded decides, so a moment when the table cannot be read does not change who the email is from.
 */
export async function taskCustomFromLine(
  task: { userId?: string; emailSender?: string; fromName?: string } | null | undefined,
  user: (Account & { emailDomain?: string; defaultSenderUsername?: string; fromName?: string }) | null | undefined,
): Promise<string | null> {
  const candidates: Array<[string, string]> = [];
  if (task?.emailSender && task.fromName) candidates.push([task.emailSender, task.fromName]);
  if (user?.emailDomain && user.defaultSenderUsername && user.fromName) candidates.push([`${user.defaultSenderUsername}@${user.emailDomain}`, user.fromName]);
  for (const [address, name] of candidates) {
    const ownerId = task?.userId ?? user?.userId;
    const problem = await senderAddressProblem(ownerId, address, name, user && (!user.userId || user.userId === ownerId) ? user : null);
    if (!problem) return formatFromLine(address, name);
    console.warn(`[senderAddressPolicy] the custom sender of account ${ownerId} is not used for a task email: it did not pass the sender check`);
  }
  return null;
}

/** The From line for an address and name that passed the check above. A name with a separator, quote or at-sign is quoted, so it reads as one name. */
export function formatFromLine(address: string, name?: string | null): string {
  if (!name) return address;
  return /[,;:()[\]"\\@]/.test(name) ? `"${name.replace(/["\\]/g, '\\$&')}" <${address}>` : `${name} <${address}>`;
}
