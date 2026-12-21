import { getAccountByIdConsistent, getAccountsWithOwnerIncludingOrgShared, updateAccountConfig } from './connectedAccountsDb';
import { mergeSettled, readSettled, sameDecisions, type SettledEntry } from './lemlistSettledEvents';
import { getTeam, LemlistApiError, scrubLemlistSecrets } from './lemlistService';
import { decryptPassword } from '../utils/crypto';

/**
 * Finding and trusting a user's stored Lemlist key. Same rules as smartleadConnection.ts: a teammate's connection is usable only when they
 * shared it, write-backs go to the OWNER's record, and a key is only called dead after an independent probe agrees (one 401 can be a blip).
 */

/** The connection id: one Lemlist connection per user, keyed by the user so two org members' shared keys do not collide. */
export const lemlistAccountId = (userId: string): string => `lemlist-${userId}`;

/** The owner a connection id names, or null when the id is not one of ours. */
export function ownerOfLemlistAccountId(accountId: string): string | null {
  const m = /^lemlist-([A-Za-z0-9_.:-]{1,190})$/.exec(accountId);
  return m ? m[1] : null;
}

export type { LemlistCandidate, ResolvedLemlist, LemlistFailureVerdict } from './lemlistResult';
import type { ResolvedLemlist, LemlistFailureVerdict } from './lemlistResult';

const NOT_CONNECTED = 'No Lemlist account is connected. Add your Lemlist API key in Settings, Login Credentials.';
const REJECTED = 'Lemlist rejected the saved API key (it was revoked or regenerated). Replace the key in Settings, Login Credentials.';
const REJECTED_SHARED = 'Lemlist rejected the API key saved on the shared Lemlist connection. Ask the teammate who connected it to replace the key.';

type Probe = 'ok' | 'rejected' | 'unknown';

/** One cheap call with no retries. Only a 401 or 403 from /team proves the key itself is unusable. */
async function probeKey(apiKey: string): Promise<Probe> {
  try {
    await getTeam(apiKey, { maxRetries: 0 });
    return 'ok';
  } catch (error) {
    return error instanceof LemlistApiError && (error.status === 401 || error.status === 403) ? 'rejected' : 'unknown';
  }
}

async function setNeedsReconnect(ownerUserId: string, accountId: string, value: boolean): Promise<void> {
  try {
    await updateAccountConfig(ownerUserId, 'lemlist', accountId, value ? { needs_reconnect: true } : () => ({ updates: {}, unset: ['needs_reconnect'] }));
  } catch (error) {
    console.warn('[Lemlist] Could not update the key flag:', scrubLemlistSecrets(error instanceof Error ? error.message : String(error)));
  }
}

/**
 * The key to use for this user: their own connection first, else the single one a teammate shared. `accountId` picks one explicitly. A
 * flagged key is re-probed once, so a key that recovers works again without the user reconnecting.
 */
export async function resolveLemlist(userId: string, accountId?: string): Promise<ResolvedLemlist> {
  const all = (await getAccountsWithOwnerIncludingOrgShared(userId)).filter(a => a.platform === 'lemlist');
  if (all.length === 0) return { ok: false, reason: 'not_connected', message: NOT_CONNECTED };

  const ownerOf = (a: { userId?: string }) => a.userId ?? userId;
  const own = all.filter(a => ownerOf(a) === userId);
  let account: (typeof all)[number];
  if (accountId) {
    const match = all.find(a => a.account_id === accountId);
    if (!match) return { ok: false, reason: 'not_connected', message: NOT_CONNECTED };
    account = match;
  } else if (own.length === 1) {
    account = own[0];
  } else if (own.length === 0 && all.length === 1) {
    account = all[0];
  } else {
    return {
      ok: false,
      reason: 'choose',
      message: 'Several Lemlist connections are available. Choose which one to use.',
      candidates: all.map(a => ({ accountId: a.account_id, ownerUserId: ownerOf(a), accountName: a.account_name })),
    };
  }

  const ownerUserId = ownerOf(account);
  const rejected = ownerUserId === userId ? REJECTED : REJECTED_SHARED;
  let apiKey: string;
  try {
    apiKey = decryptPassword((account.config as { access_token: string }).access_token).password;
  } catch {
    return { ok: false, reason: 'key_unreadable', message: rejected };
  }

  if ((account.config as { needs_reconnect?: boolean }).needs_reconnect) {
    const probe = await probeKey(apiKey);
    if (probe === 'rejected') return { ok: false, reason: 'key_rejected', message: rejected };
    if (probe === 'ok') await setNeedsReconnect(ownerUserId, account.account_id, false);
  }

  const teamId = (account.config as { team_id?: unknown }).team_id;
  return { ok: true, apiKey, ownerUserId, accountId: account.account_id, accountName: account.account_name, ...(typeof teamId === 'string' ? { teamId } : {}) };
}

/**
 * Is there a stored Lemlist connection with this id, owned by this user? Existence only: no key is read or probed, so it is cheap enough for
 * every webhook delivery. A connection whose key was rejected still exists (its events are still wanted); a removed one does not.
 */
export async function lemlistConnectionExists(ownerUserId: string, accountId: string): Promise<boolean> {
  const all = await getAccountsWithOwnerIncludingOrgShared(ownerUserId);
  return all.some(a => a.platform === 'lemlist' && a.account_id === accountId && (a.userId ?? ownerUserId) === ownerUserId);
}

/** Call after a Lemlist request failed. A 401/403 is checked with an independent probe before the key is flagged dead. */
export async function reportLemlistFailure(resolved: Extract<ResolvedLemlist, { ok: true }>, error: unknown): Promise<LemlistFailureVerdict> {
  if (!(error instanceof LemlistApiError) || (error.status !== 401 && error.status !== 403)) return 'not_an_auth_error';
  const probe = await probeKey(resolved.apiKey);
  if (probe === 'rejected') {
    await setNeedsReconnect(resolved.ownerUserId, resolved.accountId, true);
    return 'key_rejected';
  }
  return error.status === 403 && probe === 'ok' ? 'forbidden_resource' : 'transient_auth_error';
}

/**
 * The replies this connection has already settled (lemlistSettledEvents.ts), read fresh from the owner's record. Empty for a record that has none (an old
 * one) and when the record cannot be read: the caller then relies on its own memory and the reply is handled as it always was.
 */
export async function readLemlistSettledEvents(ownerUserId: string, accountId: string): Promise<SettledEntry[]> {
  const account = await getAccountByIdConsistent(accountId, ownerUserId, 'lemlist');
  return readSettled((account?.config as { recentEvents?: unknown } | undefined)?.recentEvents);
}

/**
 * Adds settled replies to the connection's record as a UNION with whatever is stored now, pruned and bounded. updateAccountConfig re-reads the record and
 * calls this mutation again on a collision (a compare-and-swap on the stored accounts, at most three tries), so two instances writing at once keep each
 * other's entries. A write that would change nothing is skipped. Throws when the write cannot be made: the caller logs it and carries on.
 */
export async function writeLemlistSettledEvents(ownerUserId: string, accountId: string, entries: ReadonlyArray<SettledEntry>, nowMs: number): Promise<void> {
  await updateAccountConfig(ownerUserId, 'lemlist', accountId, fresh => {
    const stored = readSettled(fresh.recentEvents);
    const merged = mergeSettled([stored, entries], nowMs);
    if (sameDecisions(stored, merged)) return { updates: {}, skip: true };
    return { updates: { recentEvents: merged } };
  });
}
