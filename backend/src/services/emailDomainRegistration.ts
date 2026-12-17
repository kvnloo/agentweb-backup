/**
 * ENG-3401: who may register a sending domain, decided in one place for both CRM routes, staff assignment and account deletion.
 *
 * Registering: `planEmailDomainRegistration` decides from what is in Resend and who the domain was last registered to, before anything is claimed or
 * written; the route then takes the claim (`claimForRegistration`) and `carryOutEmailDomainPlan` records the account BEFORE the provider is called, so an
 * attempt that fails half way can be repeated by the same account.
 */

import { EMMA_EMAIL_ADDRESS, RESEND_SYSTEM_EMAIL, TEMP_EMAIL_DOMAIN } from '../config';
import { orgDb, userDb, type User } from './db';
import {
  claimEmailDomain, EmailDomainAlreadyClaimedError, emailDomainClaimOwner, emailDomainHolder, keepEmailDomainHolder, mayTakeUpEmailDomain,
  moveEmailDomainClaim, putBackEmailDomainHolder, recordEmailDomainHolder, releaseEmailDomainClaim, type EmailDomainHolderWrite,
} from './emailDomainClaimService';
import { isPublicMailDomain, publicMailDomainAdvice } from './publicMailDomains';
import { resendService } from './resendService';

/** A refusal with the status, code and message the route answers. */
export class EmailDomainRefusedError extends Error {
  constructor(readonly status: 400 | 409, readonly code: string, message: string) {
    super(message);
    this.name = 'EmailDomainRefusedError';
  }
}

/** Refuses gmail.com and the like before anything is looked up. */
export function assertRegistrableDomain(domain: string): void {
  if (isPublicMailDomain(domain)) throw new EmailDomainRefusedError(400, 'public_mail_domain', publicMailDomainAdvice(domain));
}

const notYours = () => new EmailDomainRefusedError(409, 'domain_not_yours',
  'This domain is already set up in AgentWeb but is not registered to your account. Contact support@agentweb.pro to have it added to your account.');
const inUse = () => new EmailDomainRefusedError(409, 'domain_in_use', 'This domain is already in use by another account');

/** The domains AgentWeb itself sends and receives mail on, and everything under or above them. */
const OWN_ROOTS = new Set([RESEND_SYSTEM_EMAIL, EMMA_EMAIL_ADDRESS, TEMP_EMAIL_DOMAIN].map((a) => a.split('@').pop()!.toLowerCase().split('.').slice(-2).join('.')));
const isAgentWebDomain = (domain: string) => OWN_ROOTS.has(domain.split('.').slice(-2).join('.'));

type Account = Pick<User, 'userId'> & { orgId?: string | null };
type ResendDomain = NonNullable<Awaited<ReturnType<typeof resendService.getDomain>>>;
/** `written`: set once the holder row was written for it, so that a failure can put the old row back. */
export type EmailDomainPlan = ({ kind: 'create' } | { kind: 'take' | 'replace'; resendId: string }) & { written?: EmailDomainHolderWrite };

/**
 * `not_started` (the domain was added and nobody ever asked Resend to check it) is the only status a domain that was once verified cannot have: a verified
 * one whose records go missing becomes `temporary_failure` and then `failed`, and asking for a new check makes it `pending`.
 */
const neverVerified = (d: { status: string; records?: Array<{ status: string }> }) => d.status === 'not_started' && (d.records ?? []).every((r) => r.status === 'not_started');

/** What registering this domain means for this account; throws EmailDomainRefusedError when it may not. Call it only when no other account holds the domain. */
export async function planEmailDomainRegistration(domain: string, account: Account, alreadyHolds: boolean): Promise<EmailDomainPlan> {
  const existing = (await resendService.listDomains()).find((d) => d.name.toLowerCase() === domain);
  if (!existing) return { kind: 'create' };
  if (alreadyHolds || (await mayTakeUpEmailDomain(domain, account))) return { kind: 'take', resendId: existing.id };
  // Added by somebody and never verified: it proves nothing about whose it is, so it must not stand in the way. Made anew, it needs its own DNS records.
  if (existing.status === 'not_started' && !isAgentWebDomain(domain)) return { kind: 'replace', resendId: existing.id };
  throw notYours();
}

/** The claim for a registration. One left behind by an account that is gone, or by this account's own finished registration, is replaced. */
export async function claimForRegistration(domain: string, userId: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await claimEmailDomain(userId, domain);
    } catch (e) {
      if (!(e instanceof EmailDomainAlreadyClaimedError)) throw e;
      const own = e.claimedByUserId === userId;
      const leftOver = own ? e.confirmed : !(await userDb.getUserById(e.claimedByUserId));
      if (!leftOver || attempt > 0) {
        throw own ? new EmailDomainRefusedError(409, 'domain_registration_in_progress', 'This domain is already being set up on your account. Wait ten minutes, then try again.') : inUse();
      }
      await releaseEmailDomainClaim(domain, e.claimedByUserId);
    }
  }
}

/** Does it. The caller holds the claim; when this throws or answers null (Resend did not create or return the domain), or a later step fails, it calls abandonEmailDomainRegistration. */
export async function carryOutEmailDomainPlan(plan: EmailDomainPlan, domain: string, account: Account): Promise<ResendDomain | null> {
  if (plan.kind === 'replace') {
    const now = await resendService.getDomain(plan.resendId); // looked at again right before deleting it, while we hold the claim
    if (!now) return null;
    if (!neverVerified(now)) throw notYours();
  }
  plan.written = await recordEmailDomainHolder(domain, account);
  if (plan.kind === 'take') return resendService.getDomain(plan.resendId);
  if (plan.kind === 'replace' && !(await resendService.removeDomain(plan.resendId))) return null;
  return resendService.createDomain(domain);
}

/** A registration that failed after the claim: the holder row it wrote is put back as it was, then the claim is freed. Never throws. */
export async function abandonEmailDomainRegistration(plan: EmailDomainPlan, domain: string, userId: string): Promise<void> {
  if (plan.written) {
    await putBackEmailDomainHolder(domain, plan.written).catch((e) =>
      console.error(`CRITICAL: could not put back the holder record of "${domain}" after a failed registration by ${userId}:`, e instanceof Error ? e.message : e));
    plan.written = undefined;
  }
  await releaseEmailDomainClaim(domain, userId).catch((e) =>
    console.error(`Failed to release email domain claim for "${domain}" after a failed registration:`, e instanceof Error ? e.message : e));
}

/** Before a domain is taken off an account (removed, replaced, moved, or the account deleted): remember whose it was, then free the claim. */
export async function letGoOfEmailDomain(domain: string, account: Account): Promise<void> {
  const normalized = domain.trim().toLowerCase();
  if (!normalized) return;
  await keepEmailDomainHolder(normalized, account);
  await releaseEmailDomainClaim(normalized, account.userId);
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
 * Staff give a domain to an account. When an account outside its organization holds the domain (or another organization keeps it), that needs `transfer`,
 * which takes it off those accounts. Every step can be repeated, so a request that failed half way is sent again. Answers the accounts it was taken from.
 */
export async function assignEmailDomain(domain: string, target: User, transfer: boolean): Promise<string[]> {
  const [registered, claimOwner, holder] = await Promise.all([userDb.getUsersByEmailDomain(domain), emailDomainClaimOwner(domain), emailDomainHolder(domain)]);
  const holders = registered.filter((u) => u.userId !== target.userId);
  const claimUser = claimOwner && claimOwner !== target.userId ? holders.find((u) => u.userId === claimOwner) ?? ((await userDb.getUserById(claimOwner)) as User | undefined) : null;
  if (claimUser && !holders.includes(claimUser)) holders.push(claimUser);
  const teammate = (u: User) => !!target.orgId && u.orgId === target.orgId;
  const outside = holders.filter((u) => !teammate(u));
  const keptByOrg = !!holder?.orgId && holder.orgId !== target.orgId && holder.holderUserId !== target.userId && !!(await orgDb.getOrgById(holder.orgId));
  if ((outside.length > 0 || keptByOrg) && !transfer) {
    throw new EmailDomainRefusedError(409, 'domain_held_elsewhere',
      `${domain} is registered to another account or organization (${outside.map((u) => u.userId).join(', ') || `organization ${holder!.orgId}`}). Their senders on it will stop working if it is moved. Send the request again with transfer: true to move it.`);
  }
  for (const user of outside) await takeOffAccount(user, domain);
  if (!claimUser || !teammate(claimUser)) await moveEmailDomainClaim(domain, target.userId, claimOwner);
  await recordEmailDomainHolder(domain, target, { reassign: transfer });
  return outside.map((u) => u.userId);
}
