/**
 * ENG-3401: who may register a sending domain, decided in one place for both CRM routes, staff assignment, removal and account deletion.
 *
 * Whose a domain is: its holder row (emailDomainClaimService), written at registration, take-up or staff assignment and changed by nothing else. Registering:
 * `planEmailDomainRegistration` decides from what is in Resend and the holder row, before anything is claimed or written; the route then takes the claim
 * (`claimForRegistration`) and `carryOutEmailDomainPlan` writes the holder row BEFORE the provider is called. A registration that fails after that calls
 * `abandonEmailDomainRegistration`, which puts the row back as it was and frees the claim.
 */

import { orgDb, userDb, type User } from './db';
import {
  claimEmailDomain, confirmEmailDomainHolderUnchanged, mayRegisterGivenUpDomain, releaseEmailDomainHolder, EmailDomainAlreadyClaimedError, EmailDomainHolderChangedError, emailDomainClaimOwner, emailDomainHolder, mayUseHeldDomain,
  moveEmailDomainClaim, putBackEmailDomainHolder, takeOverEmailDomainClaim, readEmailDomainHolder, recordEmailDomainHolder, refreshEmailDomainClaim, releaseEmailDomainClaim,
  type EmailDomainHolder, type EmailDomainHolderVersion, type EmailDomainHolderWrite,
} from './emailDomainClaimService';
import { roleOf } from './orgAuthz';
import { isAgentWebDomain, reservedDomainProblem } from './publicMailDomains';
import { resendService } from './resendService';

/** A refusal with the status, code and message the route answers. */
export class EmailDomainRefusedError extends Error {
  constructor(readonly status: 400 | 409 | 503, readonly code: string, message: string) {
    super(message);
    this.name = 'EmailDomainRefusedError';
  }
}

/** Refuses gmail.com and the like, and AgentWeb's own domains, before anything is looked up. */
export function assertRegistrableDomain(domain: string): void {
  const reserved = reservedDomainProblem(domain);
  if (reserved) throw new EmailDomainRefusedError(400, reserved.code, reserved.message);
}

const notYours = () => new EmailDomainRefusedError(409, 'domain_not_yours',
  'This domain is already set up in AgentWeb but is not registered to your account. Contact support@agentweb.pro to have it added to your account.');
const inUse = () => new EmailDomainRefusedError(409, 'domain_in_use', 'This domain is already in use by another account');
const changed = () => new EmailDomainRefusedError(409, 'domain_changed', 'This domain was changed by another request just now. Try again.');
const inProgress = () => new EmailDomainRefusedError(409, 'domain_registration_in_progress', 'This domain is already being set up on your account. Wait ten minutes, then try again.');

/** The answer when the email provider could not be read (its key could not be fetched, the read failed or took too long): nothing was changed. */
export const emailProviderUnavailable = () => new EmailDomainRefusedError(503, 'resend_unavailable', 'Could not read the domain list from the email provider, so nothing was changed. Try again.');

/** A read from the email provider longer than this counts as failed. */
const EMAIL_PROVIDER_READ_TIMEOUT_MS = 20 * 1000;

/**
 * A read from the email provider (the domain list, or one domain). Throws emailProviderUnavailable when it fails, takes too long, or (`required`) answers
 * nothing; the read itself only reads, so one that answers late changes nothing.
 */
export async function readEmailProvider<T>(what: string, read: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${EMAIL_PROVIDER_READ_TIMEOUT_MS / 1000} s`)), EMAIL_PROVIDER_READ_TIMEOUT_MS); }),
    ]);
  } catch (e) {
    console.error(`[emailDomains] could not read ${what} from the email provider:`, e instanceof Error ? e.message : e);
    throw emailProviderUnavailable();
  } finally {
    clearTimeout(timer);
  }
}

/** One domain from the email provider; it answers nothing when it could not be read (or the domain is gone), and that counts as a failed read. */
async function readProviderDomain(resendId: string): Promise<ResendDomain> {
  const found = await readEmailProvider('a domain', () => resendService.getDomain(resendId));
  if (!found) {
    console.error('[emailDomains] the email provider returned no domain for an id it had just listed');
    throw emailProviderUnavailable();
  }
  return found;
}

type Account = Pick<User, 'userId'> & { orgId?: string | null; orgRole?: string };
type ResendDomain = NonNullable<Awaited<ReturnType<typeof resendService.getDomain>>>;
/**
 * `keepHolder`: the holder row already lets this account use the domain and stays as it is. `claimKept`: the account's own finished claim was renewed, not
 * taken anew, so a failure does not free it. `written`: set once the holder row was written, so that a failure can put the old row back.
 */
export type EmailDomainPlan = ({ kind: 'create' } | { kind: 'take' | 'replace'; resendId: string }) & {
  keepHolder?: boolean; claimKept?: boolean; written?: EmailDomainHolderWrite;
  /** The holder row the decision was made from: the row is written only if it is still that one. */
  holderVersion?: EmailDomainHolderVersion;
  /** A domain already on the account's record taken up: its row names the account alone, as the records rule read it (its current teammates still may). */
  holderAlone?: boolean;
  /** Another account's finished claim was taken over (the holder row allowed it): a failure gives it back to that account. */
  claimTakenFrom?: string;
};

/**
 * `not_started` (the domain was added and nobody ever asked Resend to check it) is the only status a domain that was once verified cannot have: a verified
 * one whose records go missing becomes `temporary_failure` and then `failed`, and asking for a new check makes it `pending`.
 */
const neverVerified = (d: { status: string; records?: Array<{ status: string }> }) => d.status === 'not_started' && (d.records ?? []).every((r) => r.status === 'not_started');

/**
 * What registering this domain means for this account; throws EmailDomainRefusedError when it may not. Call it only when no other account has the domain on
 * its record. `alreadyHolds`: it is on this account's own record (only counts for a domain with no holder row yet).
 */
export async function planEmailDomainRegistration(domain: string, account: Account, alreadyHolds: boolean): Promise<EmailDomainPlan> {
  const [domains, { holder, version }] = await Promise.all([readEmailProvider('the domain list', () => resendService.listDomains()), readEmailDomainHolder(domain)]);
  const plan = (p: EmailDomainPlan): EmailDomainPlan => ({ ...p, holderVersion: version });
  const existing = domains.find((d) => d.name.toLowerCase() === domain);
  if (holder?.released) {
    // Given up: the ones it was given up by (the account the row names; for an organization that exists, its members) register it again as anyone registers
    // a domain, with a fresh row; everybody else as if nobody held it.
    if (await mayRegisterGivenUpDomain(holder, account)) {
      return plan(existing ? { kind: 'take', resendId: existing.id } : { kind: 'create' });
    }
    if (!existing) return plan({ kind: 'create' });
  } else if (holder) {
    if (await mayUseHeldDomain(holder, account)) return plan(existing ? { kind: 'take', resendId: existing.id, keepHolder: true } : { kind: 'create', keepHolder: true });
    if (!existing) return plan({ kind: 'create' }); // gone from Resend: whoever registers it must add the DNS records
  } else {
    if (!existing) return plan({ kind: 'create', ...(alreadyHolds ? { holderAlone: true } : {}) });
    if (alreadyHolds) return plan({ kind: 'take', resendId: existing.id, holderAlone: true });
  }
  // Added by somebody and never verified: it proves nothing about whose it is, so it must not stand in the way. Made anew, it needs its own DNS records.
  // Not one an organization that still exists holds: it is set up for its members.
  if (existing.status === 'not_started' && !isAgentWebDomain(domain) && !(await heldByLiveOrganization(holder))) return plan({ kind: 'replace', resendId: existing.id });
  throw notYours();
}

/** Whether this holder row names an organization that still exists (and was not given up). */
async function heldByLiveOrganization(holder: EmailDomainHolder | null): Promise<boolean> {
  return !!holder?.orgId && !holder.released && !!(await orgDb.getOrgById(holder.orgId));
}

/**
 * The claim for a registration. Answers true when it is the account's own finished claim, renewed in place. A claim left behind by an account that is gone
 * is replaced; so is another account's finished claim when the holder row lets this account register the domain. Anyone else's, or this account's own
 * unfinished one, is refused.
 */
export async function claimForRegistration(domain: string, userId: string, account: Account = { userId }, plan?: EmailDomainPlan): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await claimEmailDomain(userId, domain);
      return false;
    } catch (e) {
      if (!(e instanceof EmailDomainAlreadyClaimedError)) throw e;
      if (e.claimedByUserId === userId) {
        if (!e.confirmed) throw inProgress();
        if (await refreshEmailDomainClaim(domain, userId)) return true;
      } else {
        if (e.confirmed && (await holderRowLetsRegister(domain, account))) {
          if (await takeOverEmailDomainClaim(domain, userId, e.claimedByUserId)) {
            if (plan) plan.claimTakenFrom = e.claimedByUserId;
            return false;
          }
          throw inUse();
        }
        if (attempt > 0 || (await userDb.getUserById(e.claimedByUserId))) throw inUse();
        await releaseEmailDomainClaim(domain, e.claimedByUserId);
      }
    }
  }
  throw inUse();
}

/**
 * Does it. The caller holds the claim; when this throws or answers null, or a later step fails, it calls abandonEmailDomainRegistration (the holder row is put
 * back and the claim freed or given back). A read from the provider that fails throws emailProviderUnavailable (503: nothing changed). Null: a write to the
 * provider failed (the domain was not created, or the unverified one could not be removed), answered 500 as before.
 */
export async function carryOutEmailDomainPlan(plan: EmailDomainPlan, domain: string, account: Account): Promise<ResendDomain | null> {
  if (plan.kind === 'replace') {
    const now = await readProviderDomain(plan.resendId); // looked at again right before deleting it, while we hold the claim
    if (!neverVerified(now)) throw notYours();
  }
  if (!plan.keepHolder) {
    try {
      plan.written = await recordEmailDomainHolder(domain, account, plan.holderVersion ?? null, { alone: plan.holderAlone });
    } catch (e) {
      if (e instanceof EmailDomainHolderChangedError) throw changed();
      throw e;
    }
  }
  let details: ResendDomain | null;
  if (plan.kind === 'take') details = await readProviderDomain(plan.resendId);
  else if (plan.kind === 'replace' && !(await resendService.removeDomain(plan.resendId))) return null;
  else details = await resendService.createDomain(domain);
  if (details && plan.keepHolder) {
    // The row was kept as it was read: it must still be that row, and not given up meanwhile.
    try {
      await confirmEmailDomainHolderUnchanged(domain, plan.holderVersion ?? null);
    } catch (e) {
      if (e instanceof EmailDomainHolderChangedError) throw changed();
      throw e;
    }
  }
  return details;
}

/**
 * Whether the holder row lets this account register the domain (it may use it, or it may register it again after it was given up). Then accounts that have
 * the domain on their records do not stand in the way: the row decides. False when there is no row.
 */
export async function holderRowLetsRegister(domain: string, account: Account): Promise<boolean> {
  const holder = await emailDomainHolder(domain);
  if (!holder) return false;
  return holder.released ? mayRegisterGivenUpDomain(holder, account) : mayUseHeldDomain(holder, account);
}

/** A registration that failed after the claim: the holder row it wrote is put back as it was, then a claim it took is freed (or given back to the account it was taken over from). Never throws. */
export async function abandonEmailDomainRegistration(plan: EmailDomainPlan, domain: string, userId: string): Promise<void> {
  if (plan.written) {
    await putBackEmailDomainHolder(domain, plan.written).catch((e) =>
      console.error(`CRITICAL: could not put back the holder record of "${domain}" after a failed registration by ${userId}:`, e instanceof Error ? e.message : e));
    plan.written = undefined;
  }
  if (plan.claimKept) return;
  if (plan.claimTakenFrom) {
    // A claim taken over from another account goes back to it (finished, as it was), unless somebody else has taken it since.
    await moveEmailDomainClaim(domain, plan.claimTakenFrom, userId).catch((e) =>
      console.error(`Failed to give back the email domain claim for "${domain}" after a failed registration:`, e instanceof Error ? e.message : e));
    return;
  }
  await releaseEmailDomainClaim(domain, userId).catch((e) =>
    console.error(`Failed to release email domain claim for "${domain}" after a failed registration:`, e instanceof Error ? e.message : e));
}

/** Is this account an owner or admin of this organization now? */
async function runsOrganization(account: Account, orgId: string): Promise<boolean> {
  if (account.orgId !== orgId) return false;
  const role = roleOf({ userId: account.userId, orgId: account.orgId ?? undefined, orgRole: account.orgRole }, await orgDb.getOrgById(orgId));
  return role === 'owner' || role === 'admin';
}

/**
 * A domain comes off an account (removed by the person, replaced, moved by staff, or the account deleted): its claim is freed, and its holder row is marked
 * given up when this account may give the domain up: it holds it alone, or (`byPerson`, a removal the person asked for) it runs the organization that holds it. An
 * organization's domain otherwise stays with the organization.
 */
export async function letGoOfEmailDomain(domain: string, account: Account, opts: { byPerson?: boolean } = {}): Promise<void> {
  const normalized = domain.trim().toLowerCase();
  if (!normalized) return;
  const holder = await emailDomainHolder(normalized);
  // A row naming an organization that no longer exists is the account's alone (as mayUseHeldDomain reads it).
  const orgLives = !!holder?.orgId && !!(await orgDb.getOrgById(holder.orgId));
  if (holder && !holder.released && (orgLives ? !!opts.byPerson && (await runsOrganization(account, holder.orgId!)) : holder.holderUserId === account.userId)) {
    await releaseEmailDomainHolder(normalized, holder);
  }
  await releaseEmailDomainClaim(normalized, account.userId);
}

/** Whether the domain is still on the account's record once one entry of it is removed: the legacy single field, or the emailDomains[] entry with this id. */
export function domainStaysOnAccount(user: User, domain: string, removing: { scalar: true } | { entryId: string }): boolean {
  const d = domain.trim().toLowerCase();
  const same = (x: unknown) => typeof x === 'string' && x.trim().toLowerCase() === d;
  if (!('scalar' in removing) && same(user.emailDomain)) return true;
  return (user.emailDomains ?? []).some((e) => same(e.domain) && ('scalar' in removing || e.id !== removing.entryId));
}

/** Whether the account's legacy single domain is one it also keeps in emailDomains[] (then letting the single one go changes nothing). */
const inDomainList = (user: User, domain: string) => (user.emailDomains ?? []).some((d) => d.domain?.trim().toLowerCase() === domain);

/** The legacy single domain an account is about to lose because another one (or none) takes its place. */
export async function letGoOfReplacedDomain(user: User, next: string): Promise<void> {
  const old = user.emailDomain?.trim().toLowerCase();
  if (old && old !== next && !inDomainList(user, old)) await letGoOfEmailDomain(old, user);
}

async function takeOffAccount(user: User, domain: string): Promise<void> {
  await letGoOfEmailDomain(domain, user);
  const updates: Partial<User> = {};
  if (user.emailDomain?.trim().toLowerCase() === domain) Object.assign(updates, { emailDomain: '', resendDomainId: '' });
  if (!inDomainList(user, domain)) { if (Object.keys(updates).length) await userDb.updateUser(user.userId, updates); return; }
  const left = user.emailDomains!.filter((d) => d.domain?.trim().toLowerCase() !== domain);
  await userDb.updateUser(user.userId, { ...updates, emailDomains: left, emailDomainList: left.map((d) => d.domain) }, {
    condition: { expression: 'size(#emailDomains) = :expectedSize', names: { '#emailDomains': 'emailDomains' }, values: { ':expectedSize': user.emailDomains!.length } },
  });
}

/**
 * Staff give a domain to an account. When an account outside its organization has the domain on its record, or the holder row gives it to an organization or
 * account that still exists and is not the target's, that needs `transfer`, which takes it off those accounts and rewrites the holder row. Every step can be
 * repeated, so a request that failed half way is sent again. Answers the accounts it was taken from.
 */
export async function assignEmailDomain(domain: string, target: User, transfer: boolean): Promise<string[]> {
  assertRegistrableDomain(domain);
  const [registered, claimOwner, { holder, version }] = await Promise.all([userDb.getUsersByEmailDomainAnyCase(domain), emailDomainClaimOwner(domain), readEmailDomainHolder(domain)]);
  const holders = registered.filter((u) => u.userId !== target.userId);
  const claimUser = claimOwner && claimOwner !== target.userId ? holders.find((u) => u.userId === claimOwner) ?? ((await userDb.getUserById(claimOwner)) as User | undefined) : null;
  if (claimUser && !holders.includes(claimUser)) holders.push(claimUser);
  const teammate = (u: User) => !!target.orgId && u.orgId === target.orgId;
  const outside = holders.filter((u) => !teammate(u));
  const targetMayUse = !!holder && (await mayUseHeldDomain(holder, target));
  // Held by an organization that exists, or (no organization, or one that no longer exists) by an account that exists, and not given up.
  const liveOrg = await heldByLiveOrganization(holder);
  const heldElsewhere = !!holder && !holder.released && !targetMayUse && (liveOrg || !!(await userDb.getUserById(holder.holderUserId)));
  if ((outside.length > 0 || heldElsewhere) && !transfer) {
    const who = outside.map((u) => u.userId).join(', ') || (liveOrg ? `organization ${holder!.orgId}` : holder!.holderUserId);
    throw new EmailDomainRefusedError(409, 'domain_held_elsewhere',
      `${domain} is registered to another account or organization (${who}). Their senders on it will stop working if it is moved. Send the request again with transfer: true to move it.`);
  }
  for (const user of outside) await takeOffAccount(user, domain);
  if (!claimUser || !teammate(claimUser)) await moveEmailDomainClaim(domain, target.userId, claimOwner);
  if (!targetMayUse || transfer) {
    try {
      await recordEmailDomainHolder(domain, target, version);
    } catch (e) {
      if (e instanceof EmailDomainHolderChangedError) throw changed();
      throw e;
    }
  }
  return outside.map((u) => u.userId);
}
