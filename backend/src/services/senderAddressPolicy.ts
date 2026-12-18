/**
 * ENG-3401: which From address a customer's email may carry when AgentWeb sends it through its own Resend account.
 *
 * One rule, used by every path that puts a customer-chosen address in a Resend From line (sendAsSender's resend branch, which every CRM,
 * sequence, drip and Emma send goes through; the inbound auto-reply; the task notification sender):
 *
 * - The address is written plainly: ASCII `local@domain`, nothing else (no display name, brackets, quotes, white space or line breaks).
 * - Its domain is one the account may use: decided by the domain's holder row when it has one (emailDomainClaimService.mayUseHeldDomain), else
 *   by the domain being registered to the account (emailDomains[], or the legacy emailDomain) or to a member of its organization. Records of
 *   Fathom draft accounts count for nothing. Public mail domains are never accepted; AgentWeb's own domains only for AgentWeb staff (isAdmin) and
 *   for an account whose own record has them (not a teammate's record, not a holder row). A subdomain, parent domain or look-alike of a registered domain is a different domain and is refused:
 *   Resend verifies each on its own.
 * - The display name, if any, has no line break, control character, angle bracket, encoded word (`=?`) or text-direction override, and any
 *   email address written in it (an at-sign followed by a domain, after Unicode normalization) is on one of those same domains; an at-sign with a
 *   non-ASCII dot anywhere in the name, or with a non-ASCII character in the text that follows it, is refused. Every other name keeps working; formatFromLine quotes the ones that need it.
 *
 * Anything that cannot be confirmed (the account cannot be read) is refused. Connected mailboxes (Gmail, Outlook) are not judged here: their
 * provider sends as the signed-in mailbox whatever From is asked for.
 */

import { orgDb, userDb } from './db';
import { emailDomainHolder, isInactiveFathomDraft, mayUseHeldDomain } from './emailDomainClaimService';

export { isInactiveFathomDraft };
import { isAgentWebDomain, isPublicMailDomain, publicMailDomainAdvice, reservedDomainProblem } from './publicMailDomains';

export const SENDER_NOT_ALLOWED_CODE = 'sender_not_allowed';
/** The rule could not be read (the account, its organization or a holder record): a temporary failure, not a refusal. */
export const SENDER_CHECK_UNAVAILABLE_CODE = 'sender_check_unavailable';

const UNCONFIRMED_BODY = 'could not confirm that this sender address belongs to your account. Try again.';
const UNCONFIRMED = `Not sent: ${UNCONFIRMED_BODY}`;

/** Whether a problem from this module means the rule could not be read, rather than that the sender is not allowed. */
export const isSenderCheckFailure = (problem: string | null | undefined): boolean => !!problem && problem.endsWith(UNCONFIRMED_BODY);

/** The answer for a sender problem: 503 when the rule could not be read, 403 when the sender is not allowed. */
export function senderRefusal(problem: string): { status: 403 | 503; code: string; message: string } {
  return isSenderCheckFailure(problem)
    ? { status: 503, code: SENDER_CHECK_UNAVAILABLE_CODE, message: problem }
    : { status: 403, code: SENDER_NOT_ALLOWED_CODE, message: problem };
}

export function sendSenderRefusal<R>(res: { status(code: number): { json(body: unknown): R } }, problem: string): R {
  const r = senderRefusal(problem);
  return res.status(r.status).json({ code: r.code, message: r.message });
}

/** Thrown before anything is sent or any daily-limit slot is used. */
export class SenderAddressNotAllowedError extends Error {
  public readonly code: string;
  public readonly statusCode: 403 | 503;
  constructor(message: string) {
    super(message);
    this.name = 'SenderAddressNotAllowedError';
    const r = senderRefusal(message);
    this.code = r.code;
    this.statusCode = r.status;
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
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;
/** More distinct domains than this written in one sender name: refused without looking any of them up. */
const MAX_NAME_DOMAINS = 3;
type DomainHolder = { emailDomain?: unknown; emailDomains?: unknown; fathomDraftAccount?: unknown; isActive?: unknown };
type Account = DomainHolder & { userId?: string; orgId?: string | null; isAdmin?: unknown };
// Dots other than "." that Unicode normalization leaves as they are (ideographic full stop, Armenian, Syriac, Arabic full stops, middle dots and the like).
const DOT_LIKE = /[\u00b7\u0387\u0589\u06d4\u0701\u0702\u1362\u166e\u1803\u1809\u2022\u2024-\u2027\u2219\u22c5\u2e33\u2e34\u2e3c\u3002\u30fb\ua4f8\ua60e\ua6f3\ufe12\ufe52\uff0e\uff61\uff65]/u;

/** The domain of a plainly written address, lowercased, or null when the address is not written plainly. */
export function plainAddressDomain(address: unknown): string | null {
  // ASCII as written: lowercasing must not be what makes it ASCII (U+212A KELVIN SIGN lowercases to "k").
  if (typeof address !== 'string' || address.length === 0 || address.length > MAX_ADDRESS_LENGTH || !PRINTABLE_ASCII.test(address)) return null;
  const lower = address.toLowerCase();
  const at = lower.indexOf('@');
  if (at <= 0 || at !== lower.lastIndexOf('@')) return null;
  const local = lower.slice(0, at);
  const domain = lower.slice(at + 1);
  if (local.length > 64 || !LOCAL.test(local) || !DOMAIN.test(domain)) return null;
  return domain;
}

/** The sending domains registered to this account (lowercased). A Fathom draft account's record names none until it is activated: it is system-created, not a customer's. */
export function ownedSendingDomains(user: DomainHolder | null | undefined): Set<string> {
  const out = new Set<string>();
  if (isInactiveFathomDraft(user)) return out;
  const add = (d: unknown) => { if (typeof d === 'string' && d.trim()) out.add(d.trim().toLowerCase()); };
  if (Array.isArray(user?.emailDomains)) for (const entry of user!.emailDomains as any[]) add(entry?.domain);
  add(user?.emailDomain);
  return out;
}

/** The domains of anything in a display name that reads as an email address (the at-sign may be a look-alike, the text any script, characters nobody sees removed). */
function addressDomainsInName(name: string): string[] {
  return [...new Set([...normalizedName(name).matchAll(/@([^\s@"'(),;:[\]\\]+\.[^\s@"'(),;:[\]\\]+)/g)].map((m) => m[1].replace(/\.+$/, '')))];
}
const normalizedName = (name: string) => name.replace(INVISIBLE, '').normalize('NFKC').toLowerCase();
/** What follows an at-sign (or a look-alike of one) in a name, up to a space or punctuation. */
const AT_TOKEN = /[@\uFF20\uFE6B]([^\s@\uFF20\uFE6B"'(),;:[\]\\<>]*)/g;
const nonAsciiAfterAt = (s: string) => [...s.matchAll(AT_TOKEN)].some((m) => /[^\x00-\x7F]/.test(m[1]));

const NAME_HAS_ADDRESS = 'Not sent: the sender name contains an email address that is not on a sending domain registered to your account. Use a plain name.';

/** What is wrong with the address and name whatever the account: their form, and domains nobody may send from. Needs no read. */
function formProblem(address: unknown, name: unknown): string | null {
  const domain = plainAddressDomain(address);
  if (!domain) return 'Not sent: the sender address must be a plain email address (name@yourdomain.com) with nothing else in it.';
  if (name !== undefined && name !== null && name !== '') {
    if (typeof name !== 'string' || name.length > MAX_NAME_LENGTH) return `Not sent: the sender name must be text of at most ${MAX_NAME_LENGTH} characters.`;
    if (CONTROL.test(name) || DIRECTION.test(name) || /[<>]/.test(name) || name.replace(INVISIBLE, '').includes('=?')) return 'Not sent: the sender name cannot contain line breaks, control characters, <, > or =?.';
  }
  if (isPublicMailDomain(domain)) return `Not sent: ${publicMailDomainAdvice(domain)}`; // the domain and not the address: refusals are logged on some paths
  if (typeof name === 'string' && normalizedName(name).includes('@')) {
    const norm = normalizedName(name);
    if (DOT_LIKE.test(norm) || nonAsciiAfterAt(name.replace(INVISIBLE, '')) || nonAsciiAfterAt(norm)) return NAME_HAS_ADDRESS;
    const inName = addressDomainsInName(name);
    if (inName.length > MAX_NAME_DOMAINS || inName.some((d) => !DOMAIN.test(d) || isPublicMailDomain(d))) return NAME_HAS_ADDRESS;
  }
  return null;
}

/** Why a domain with a holder row may not be used by this account: given up, or kept by another account or organization. */
export type HeldDomainRefusal = 'released' | 'held_elsewhere';

/** The rule itself, for a known set of domains: why this address and name may not be used, or null. `held`: why the address's domain, if it has a holder row, was refused. */
export function senderAddressProblemFor(owned: Set<string>, address: unknown, name: unknown, held?: HeldDomainRefusal): string | null {
  const early = formProblem(address, name);
  if (early) return early;
  const domain = plainAddressDomain(address)!;
  if (!owned.has(domain)) {
    const reserved = reservedDomainProblem(domain);
    if (reserved) return `Not sent: ${reserved.message}`;
    if (held === 'released') return `Not sent: ${domain} was removed as a sending domain in AgentWeb. If it is yours, register it again in the CRM; otherwise pick a sender on one of your own sending domains.`;
    if (held === 'held_elsewhere') return `Not sent: ${domain} is registered to another account or organization in AgentWeb. Pick a sender on one of your own sending domains, or contact support@agentweb.pro if the domain is yours.`;
    return `Not sent: the sender address is not on a sending domain registered to your account. Register ${domain} as a sending domain in the CRM, or pick another sender.`;
  }
  if (typeof name === 'string' && addressDomainsInName(name).some((d) => !owned.has(d))) return NAME_HAS_ADDRESS;
  return null;
}

/** The sending domains registered to an account and to the members of its organization. */
export async function sendingDomainsOf(user: Account | null | undefined): Promise<Set<string>> {
  const out = ownedSendingDomains(user);
  if (user?.orgId) for (const member of await orgDb.getOrgMembers(user.orgId)) for (const d of ownedSendingDomains(member)) out.add(d); // Fathom drafts name none
  return out;
}

/**
 * Why this account may not send from this address and name through AgentWeb's Resend account, or null when it may. A failed read refuses (see
 * isSenderCheckFailure). `loaded`: the account's record when the caller already has it, so that it is not read again.
 *
 * Per domain (the address's, and any written in the name): AgentWeb's own domains only for AgentWeb staff and for an account whose own record has them (never a
 * teammate's record or a holder row); any other domain with a holder row is decided by that row alone (mayUseHeldDomain); a domain without one (registered
 * before holder rows existed) by the account's own record and its current teammates' records.
 */
export async function senderAddressProblem(userId: string | undefined, address: unknown, name?: unknown, loaded?: Account | null): Promise<string | null> {
  const early = formProblem(address, name);
  if (early) return early; // refused without a read
  if (!userId && !loaded) return UNCONFIRMED;
  try {
    const user = loaded ?? ((await userDb.getUserById(userId!)) as Account | null | undefined);
    if (!user) return UNCONFIRMED;
    const account = { userId: user.userId ?? userId, orgId: user.orgId };
    const allowed = new Set<string>();
    const own = ownedSendingDomains(user);
    let records: Set<string> | null = null; // the teammates' too, read only when needed
    let held: HeldDomainRefusal | undefined;
    const addressDomain = plainAddressDomain(address)!;
    for (const d of new Set([addressDomain, ...(typeof name === 'string' ? addressDomainsInName(name) : [])])) {
      if (isAgentWebDomain(d)) { if (user.isAdmin === true || own.has(d)) allowed.add(d); continue; } // staff, or the account's own record: nothing else
      const holder = await emailDomainHolder(d);
      const ok = holder ? await mayUseHeldDomain(holder, account) : own.has(d) || (records ??= await sendingDomainsOf(user)).has(d);
      if (ok) allowed.add(d);
      else if (holder && d === addressDomain) held = holder.released && holder.holderUserId === account.userId ? 'released' : 'held_elsewhere'; // "register it again" only to the account the row names
    }
    return senderAddressProblemFor(allowed, address, name, held);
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
