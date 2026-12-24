/**
 * The company mailing address (CAN-SPAM: every commercial email, B2B included, must carry a valid physical postal address).
 *
 * One per company: AW-Settings row `outreach_mailing_address:org:<orgId>` for a user in an org, `outreach_mailing_address:user:<userId>` for a user
 * with none (the scope the outreach pause uses: the user record's orgId). In an org only the org row counts. Value: JSON
 * `{"address", "updatedAt", "updatedBy"}`. Only a person sets it: a solo user, or an org owner or admin, in their own login session, or AgentWeb staff
 * in the admin delegate-access session for such an account (mailingAddressEditAllowance); never an agent, a share-link visitor, a contractor or an
 * agent's `client_id` delegate token.
 *
 * Added to every outreach email to a lead as a small footer line (utils/emailVariables injectUnsubscribeUrl, appendMailingAddressText). Activating an
 * email sequence and a group email need it (422 mailing_address_required); a sequence that is already active keeps sending without it and says so.
 */
import { orgDb, userDb } from './db';
import { settingsService } from './settingsService';
import { roleOf } from './orgAuthz';
import { stripUnsafeChars } from './smartleadSafeText';

export const MAILING_ADDRESS_MAX_LENGTH = 300;
export const MAILING_ADDRESS_MAX_LINES = 6;

export interface MailingAddressScope {
  kind: 'org' | 'user';
  id: string;
}

export const mailingAddressSettingName = (scope: MailingAddressScope): string => `outreach_mailing_address:${scope.kind}:${scope.id}`;

const WHERE = 'To set it: in CRM, click Add mailing address on the Sequences tab, or open any lead list and click the Senders button with the envelope icon, then Company mailing address.';
const WHY = 'US law (CAN-SPAM) requires a valid physical postal address in every commercial email, B2B outreach included, and AgentWeb adds it to the footer of each email.';

/** Why an activation or a group email is refused, and where to fix it. Shown to the customer and to the agent. */
export type MailingAddressGatedAction = 'activate this sequence' | 'add email steps to this active sequence' | 'send this group email';

export const mailingAddressRequiredMessage = (action: MailingAddressGatedAction): string =>
  `Add your company mailing address before you ${action}. ${WHY} ${WHERE}`;

export const MAILING_ADDRESS_UNVERIFIED_MESSAGE = 'Could not check your company mailing address just now, so nothing was started or sent. Try again in a moment.';

/** On a send that went out (or a sequence that keeps sending) without the address. */
export const MAILING_ADDRESS_MISSING_NOTE = `Your company mailing address is not set, so this email went out without the postal address US law (CAN-SPAM) requires. ${WHERE} It is added to every outreach email from then on.`;
export const MAILING_ADDRESS_MISSING_SEQUENCE_NOTE = `Your company mailing address is not set, so emails from this sequence go out without the postal address US law (CAN-SPAM) requires. ${WHERE} It is added to every email from then on.`;

export type MailingAddressInput = { ok: true; value: string | null } | { ok: false; error: string };

/**
 * Validates and normalizes what a person typed: line breaks unified, invisible, direction-changing and control characters removed, spaces collapsed,
 * blank lines dropped. `null` clears the address. A string must still hold something after that, within the length and line limits.
 */
export function normalizeMailingAddress(raw: unknown): MailingAddressInput {
  if (raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: 'The mailing address must be text.' };
  if (raw.length > MAILING_ADDRESS_MAX_LENGTH * 4) return { ok: false, error: `The mailing address is too long (at most ${MAILING_ADDRESS_MAX_LENGTH} characters).` };
  const lines = stripUnsafeChars(raw.replace(/\r\n?/g, '\n'))
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0);
  const value = lines.join('\n');
  if (!value) return { ok: false, error: 'The mailing address cannot be empty. Enter a street address or a PO box, with city and postal code.' };
  if (value.length > MAILING_ADDRESS_MAX_LENGTH) return { ok: false, error: `The mailing address is too long (at most ${MAILING_ADDRESS_MAX_LENGTH} characters).` };
  if (lines.length > MAILING_ADDRESS_MAX_LINES) return { ok: false, error: `The mailing address has too many lines (at most ${MAILING_ADDRESS_MAX_LINES}).` };
  return { ok: true, value };
}

/** Where this user's company address lives: their org's row, or their own when they have no org. Throws when the user record cannot be read. */
export async function mailingAddressScopeOf(userId: string, opts: { consistent?: boolean } = {}): Promise<MailingAddressScope> {
  if (typeof userId !== 'string' || !userId.trim()) throw new Error('No user to find the mailing address for');
  const user = opts.consistent ? await userDb.getUserByIdConsistent(userId) : await userDb.getUserById(userId);
  if (!user || user.userId !== userId) throw new Error('User record could not be read');
  return typeof user.orgId === 'string' && user.orgId.trim() ? { kind: 'org', id: user.orgId } : { kind: 'user', id: userId };
}

/** A stored value read as an address; anything else (another shape, an invalid value) is none. */
export function parseStoredMailingAddress(stored: unknown): string | null {
  if (typeof stored !== 'string' || !stored) return null;
  try {
    const checked = normalizeMailingAddress(JSON.parse(stored)?.address);
    return checked.ok ? checked.value : null;
  } catch {
    return null;
  }
}

/** The company address for this user's account, or null when none is set. Throws when it cannot be read. */
export async function getMailingAddress(userId: string): Promise<string | null> {
  const scope = await mailingAddressScopeOf(userId);
  const setting = await settingsService.getSetting(mailingAddressSettingName(scope));
  return parseStoredMailingAddress(setting?.settingValue);
}

/** Like getMailingAddress, but a read failure is "none": a send is never held up by this lookup. Logs ids only. */
export async function getMailingAddressOrNull(userId: string | undefined): Promise<string | null> {
  if (!userId) return null;
  try {
    return await getMailingAddress(userId);
  } catch (error) {
    console.warn(`[mailingAddress] could not read the mailing address of user ${userId}:`, (error as Error)?.name ?? 'Error');
    return null;
  }
}

/** True only when the address is known to be missing (a status hint: a failed read is not reported as missing). */
export async function isMailingAddressMissing(userId: string): Promise<boolean> {
  try {
    return (await getMailingAddress(userId)) === null;
  } catch {
    return false;
  }
}

/** Saves a normalized address in the caller's scope, or deletes it (`null`). */
export async function setMailingAddress(scope: MailingAddressScope, value: string | null, updatedBy: string): Promise<void> {
  const name = mailingAddressSettingName(scope);
  if (value === null) {
    await settingsService.deleteSetting(name);
    return;
  }
  await settingsService.setSetting(name, JSON.stringify({ address: value, updatedAt: new Date().toISOString(), updatedBy }), 'Company mailing address for outreach email (CAN-SPAM)', updatedBy);
}

export type MailingAddressRefusal = { status: 422 | 503; code: 'mailing_address_required' | 'mailing_address_unverified'; message: string };

/** Why this action is refused for lack of an address, or null when the account has one. A failed read refuses too (503): never let through unchecked. */
export async function mailingAddressRefusal(userId: string, action: MailingAddressGatedAction): Promise<MailingAddressRefusal | null> {
  try {
    if (await getMailingAddress(userId)) return null;
  } catch (error) {
    console.warn(`[mailingAddress] check for user ${userId} could not read the address:`, (error as Error)?.name ?? 'Error');
    return { status: 503, code: 'mailing_address_unverified', message: MAILING_ADDRESS_UNVERIFIED_MESSAGE };
  }
  return { status: 422, code: 'mailing_address_required', message: mailingAddressRequiredMessage(action) };
}

/** Whether a sequence's steps include an email step (anything not explicitly LinkedIn, as the worker reads it). */
export function sequenceHasEmailStep(steps: unknown): boolean {
  return Array.isArray(steps) && steps.some((s: any) => s && typeof s === 'object' && String(s.channel ?? 'email').trim().toLowerCase() !== 'linkedin');
}

/** What the route knows about the caller, from authenticateToken. */
export interface MailingAddressCaller {
  userId: string;
  isSelfCall?: boolean;
  isDelegated?: boolean;
  /** delegateInfo.viaStaffPortal: the staff browser delegate session, the delegator still an admin and not a contractor. */
  delegateViaStaffPortal?: boolean;
  delegateIsContractor?: boolean;
  restrictionProfile?: unknown;
  isOutsideAgentCall?: boolean;
}

export type MailingAddressEditAllowance = { ok: true; scope: MailingAddressScope } | { ok: false; status: 403; message: string };

/**
 * Whether this caller may set or clear the company address (it is printed in every outreach email). Only a person: never a self-call token (MCP
 * tools, Emma's own calls, API keys, share-link visitors), an outside agent or a share-link session. A delegate session counts only when it is AgentWeb
 * staff in the admin delegate-access browser flow (`delegateViaStaffPortal`: the token carries `via: 'staff_portal'`, which only
 * mintStaffPortalDelegateToken sets, and the delegator is still an admin and not a contractor), saving the address the customer gave them. Agents'
 * `client_id` delegate tokens, contractor tokens, evaluation tokens and older tokens have no marker and stay refused (resuming outreach keeps its own,
 * stricter rule). Then the account itself decides, as for its own person: a solo user, or an org owner or admin (for staff, the customer they act as).
 * A read that fails throws (the route answers 503).
 */
export async function mailingAddressEditAllowance(caller: MailingAddressCaller): Promise<MailingAddressEditAllowance> {
  const no = (message: string): MailingAddressEditAllowance => ({ ok: false, status: 403, message });
  const staffDelegate = caller.isDelegated === true && caller.delegateViaStaffPortal === true && caller.delegateIsContractor !== true;
  if (caller.isSelfCall || (caller.isDelegated && !staffDelegate) || caller.restrictionProfile || caller.isOutsideAgentCall) {
    return no('Only the account owner (or an owner or admin of the organization), signed in to AgentWeb themselves, can change the company mailing address.');
  }
  const user = await userDb.getUserByIdConsistent(caller.userId);
  if (!user || user.userId !== caller.userId) throw new Error('User record could not be read');
  if (!(typeof user.orgId === 'string' && user.orgId.trim())) return { ok: true, scope: { kind: 'user', id: caller.userId } };
  const org = await orgDb.getOrgById(user.orgId, undefined, true);
  // The org is gone (a consistent read found no item) but the user record still names it: as for the outreach pause, they own what remains. The address
  // is read from that org's row (mailingAddressScopeOf), so it is written there too.
  if (!org) return { ok: true, scope: { kind: 'org', id: user.orgId } };
  const role = roleOf({ userId: user.userId, orgId: user.orgId, orgRole: user.orgRole }, org);
  if (role === 'owner' || role === 'admin') return { ok: true, scope: { kind: 'org', id: user.orgId } };
  return no('Only an owner or admin of your organization can change the company mailing address. Ask one of them.');
}
