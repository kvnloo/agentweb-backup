/**
 * ENG-3261: what sequences ask of LinkedIn about a person. Every profile read costs the owner's account a profile view, which LinkedIn counts, so they are few:
 * at most PROFILE_READS_PER_PASS per account in one worker pass, none while an account is backing off after LinkedIn refused it as a whole, and none when our
 * own records already answer (see the connection-request step; an older connection row whose id has another form costs one read to find the id).
 */
import { linkedInOutreachService } from './linkedInOutreachService';

/**
 * Five per account and pass (a pass every five minutes). The default daily limit is 10 requests and each needs one read, so a pass never reads more than it
 * could use; a backlog of people who are passed over after the read (connected, pending, another person's profile) costs at most 60 reads an hour, and none
 * once the day's requests are used up, because the limit is checked before the read.
 */
export const PROFILE_READS_PER_PASS = 5;
/** Like the invitation cooldown: an account LinkedIn refused (rate limit, signed out, restricted) is left alone for an hour. */
export const ACCOUNT_BACKOFF_MS = 60 * 60 * 1000;

/**
 * What a failed LinkedIn call says. 'account': the account cannot do this now (signed out, rate limited, restricted, at its invitation cap). 'recipient':
 * LinkedIn refused this one person. 'unknown': a timeout, a server error, anything else; the call may have gone through.
 */
export function linkedInErrorKind(err: any): 'account' | 'recipient' | 'unknown' {
  const message = String(err?.message ?? '');
  const status = Number(err?.structuredError?.status ?? err?.status ?? err?.code);
  const classification = err?.structuredError?.classification;
  if (/cannot resend yet|restricted|disconnected_account|checkpoint/i.test(message) || /limit_exceeded/.test(String(err?.structuredError?.code ?? ''))
    || status === 429 || status === 401 || status === 403 || classification === 'AUTH_ERROR') return 'account';
  if (/^cannot send invite:|already invited|already connected|should delay/i.test(message) || (status >= 400 && status < 500 && status !== 408)) return 'recipient';
  return 'unknown';
}

/** A read that was not made: the account is backing off, or has used its reads for this pass. Nothing was asked of LinkedIn. */
export class ProfileReadHeldError extends Error {
  constructor(readonly accountLevel: boolean, readonly retryMs: number) {
    super(accountLevel ? 'LinkedIn refused this account a moment ago; it is left alone for now' : 'this account read enough LinkedIn profiles for this pass');
    this.name = 'ProfileReadHeldError';
  }
}

/**
 * A LinkedIn person id of the form a conversation shows its other person under (`attendee_provider_id`): "ACo" and 36 more letters, digits, "_" or "-"
 * (39 in all; seen on a real account 2026-12-18). The connection list may hold another form (a public name); that one is not used as a person id.
 */
export function looksLikeLinkedInPersonId(id: unknown): id is string {
  return typeof id === 'string' && /^ACo[A-Za-z0-9_-]{36}$/.test(id);
}

const readsThisPass = new Map<string, number>();
const backingOffUntil = new Map<string, number>();
/** A profile read in this pass, by account and address: the reply check and the step of one lead ask once (a few minutes at most, then read again). */
const PROFILE_REUSE_MS = 5 * 60 * 1000;
const profilesThisPass = new Map<string, { at: number; profile: Promise<any> }>();

/** Our own LinkedIn member id per account, asked of LinkedIn at most once in one pass. A failed lookup (null) counts too: the pass does not ask again. */
export type MemberIdCache = Map<string, Promise<string | null>>;
let workerPassMemberIds: MemberIdCache = new Map();
/** The member ids found, kept for the life of the process: an account's LinkedIn member does not change (a reconnection makes a new account). */
const memberIdsFound = new Map<string, string>();

/** Forgets the member ids found (tests). */
export function forgetLinkedInMemberIds(): void {
  memberIdsFound.clear();
}

/** Called by the worker at the start of every pass. */
export function startLinkedInPass(): void {
  readsThisPass.clear();
  profilesThisPass.clear();
  workerPassMemberIds = new Map();
}

/** A cache of its own for a pass that is not the worker's (the reply watch). */
export function newMemberIdCache(): MemberIdCache {
  return new Map();
}

/** The account's member id, looked up once per pass (the worker's, unless another cache is given). */
export function accountMemberId(accountId: string, cache: MemberIdCache = workerPassMemberIds): Promise<string | null> {
  const found = memberIdsFound.get(accountId);
  if (found) return Promise.resolve(found);
  let lookup = cache.get(accountId);
  if (!lookup) {
    lookup = Promise.resolve().then(() => linkedInOutreachService.getAccountMemberId(accountId)).then((id) => {
      if (id) memberIdsFound.set(accountId, id);
      return id ?? null;
    }, () => null);
    cache.set(accountId, lookup);
  }
  return lookup;
}

/** Lets every account read again at once (tests, or after LinkedIn confirmed an account is fine). */
export function forgetLinkedInBackoffs(): void {
  backingOffUntil.clear();
}

export function backOffAccount(accountId: string): void {
  backingOffUntil.set(accountId, Date.now() + ACCOUNT_BACKOFF_MS);
}

/** How long the account is still left alone after LinkedIn refused it (0: it may be used). Nothing is read or sent on it for anybody until then. */
export function backingOffMs(accountId: string): number {
  return Math.max(0, (backingOffUntil.get(accountId) ?? 0) - Date.now());
}

/** One of the account's profile reads for this pass: false when the pass has used them all. */
function takeLinkedInCall(accountId: string): boolean {
  const used = readsThisPass.get(accountId) ?? 0;
  if (used >= PROFILE_READS_PER_PASS) return false;
  readsThisPass.set(accountId, used + 1);
  return true;
}

/** The profile, read on `accountId` if the account may read now. An account-level refusal makes the account back off; the error is thrown as it came. */
export async function readLinkedInProfile(url: string, accountId: string): Promise<any> {
  const key = `${accountId}|${url}`;
  const kept = profilesThisPass.get(key);
  if (kept && Date.now() - kept.at < PROFILE_REUSE_MS) return kept.profile;
  const off = backingOffMs(accountId);
  if (off > 0) throw new ProfileReadHeldError(true, off);
  if (!takeLinkedInCall(accountId)) throw new ProfileReadHeldError(false, 5 * 60 * 1000);
  const profile = Promise.resolve().then(() => linkedInOutreachService.getLinkedInProfile(url, accountId));
  profilesThisPass.set(key, { at: Date.now(), profile });
  try {
    return await profile;
  } catch (err) {
    profilesThisPass.delete(key); // a failed read is not kept
    if (linkedInErrorKind(err) === 'account') backOffAccount(accountId);
    throw err;
  }
}
