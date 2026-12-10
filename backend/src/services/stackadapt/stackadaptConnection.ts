import { getAccountsWithOwnerIncludingOrgShared } from '../connectedAccountsDb';
import { decryptPassword } from '../../utils/crypto';

/**
 * Finding the StackAdapt token a caller may use (ENG-2491). Strictly org-scoped: the only candidates are the caller's
 * own connection and connections that members of the caller's OWN org shared (getAccountsWithOwnerIncludingOrgShared
 * reads nothing outside that org). Connect saves the token shared with the org, so one agency token serves every
 * member. A token is also bound to its owner: it must decrypt to the user it is stored under.
 */

export const STACKADAPT_PLATFORM = 'stackadapt' as const;

export const stackAdaptAccountId = (userId: string) => `stackadapt-${userId}`;

export type ResolvedStackAdapt =
  | { ok: true; token: string; ownerUserId: string; accountId: string }
  | { ok: false; reason: 'not_connected' | 'ambiguous' | 'key_unreadable'; message: string };

export const STACKADAPT_NOT_CONNECTED =
  'StackAdapt is not connected for this organization. Connect a StackAdapt API token in Settings first.';

export async function resolveStackAdapt(userId: string): Promise<ResolvedStackAdapt> {
  if (!userId) return { ok: false, reason: 'not_connected', message: STACKADAPT_NOT_CONNECTED };
  const all = (await getAccountsWithOwnerIncludingOrgShared(userId)).filter((a) => a.platform === STACKADAPT_PLATFORM);
  const ownerOf = (a: { userId?: string }) => a.userId ?? userId;
  const own = all.filter((a) => ownerOf(a) === userId);
  const account = own[0] ?? (all.length === 1 ? all[0] : undefined);
  if (!account) {
    if (all.length > 1) {
      return {
        ok: false,
        reason: 'ambiguous',
        message: 'Several teammates connected StackAdapt tokens. Keep one connection for the organization and disconnect the others.',
      };
    }
    return { ok: false, reason: 'not_connected', message: STACKADAPT_NOT_CONNECTED };
  }

  const ownerUserId = ownerOf(account);
  try {
    const decrypted = decryptPassword((account.config as { access_token: string }).access_token);
    if (!decrypted.password || decrypted.userId !== ownerUserId) throw new Error('owner mismatch');
    return { ok: true, token: decrypted.password, ownerUserId, accountId: account.account_id };
  } catch {
    return {
      ok: false,
      reason: 'key_unreadable',
      message: 'The saved StackAdapt token could not be read. Reconnect StackAdapt in Settings.',
    };
  }
}

/** True when the caller's org has a usable StackAdapt connection. Any failure answers false (the tool stays hidden). */
export async function hasStackAdaptConnection(userId: unknown): Promise<boolean> {
  if (typeof userId !== 'string' || !userId) return false;
  try {
    return (await resolveStackAdapt(userId)).ok;
  } catch {
    return false;
  }
}
