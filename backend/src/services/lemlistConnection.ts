import { getAccountsWithOwnerIncludingOrgShared, updateAccountConfig } from './connectedAccountsDb';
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
