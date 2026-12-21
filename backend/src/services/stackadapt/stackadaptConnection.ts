import { ConnectedAccountWithUser, getAccountsWithOwnerIncludingOrgShared } from '../connectedAccountsDb';
import { userDb } from '../db';
import { decryptPassword } from '../../utils/crypto';

/**
 * Finding the StackAdapt token a caller may use (ENG-2491). Strictly org-bound:
 *   - the caller's own connection is used only while it is bound to the caller's current org (or both have none);
 *   - a teammate's connection is used only when it was shared with the org, it records the org it was connected for
 *     (`config.org_id`), and that org is BOTH the caller's and the connector's current org, read consistently. A row
 *     with no org id, or one connected for another org, is never used by anyone but its owner, so leaving or
 *     switching org takes the token away from former teammates even though the row itself is unchanged.
 * A token is also bound to its owner: it must decrypt to the user it is stored under.
 */

export const STACKADAPT_PLATFORM = 'stackadapt' as const;

export const stackAdaptAccountId = (userId: string) => `stackadapt-${userId}`;

export type ResolvedStackAdapt =
  | { ok: true; token: string; ownerUserId: string; accountId: string }
  | { ok: false; reason: 'not_connected' | 'ambiguous' | 'key_unreadable'; message: string };

export const STACKADAPT_NOT_CONNECTED =
  'StackAdapt is not connected for this organization. Connect a StackAdapt API token in Settings first.';

const ownerOf = (a: { userId?: string }, callerUserId: string) => a.userId ?? callerUserId;
const orgIdOf = (a: ConnectedAccountWithUser): string | undefined => {
  const orgId = (a.config as { org_id?: unknown } | undefined)?.org_id;
  return typeof orgId === 'string' && orgId ? orgId : undefined;
};

/**
 * Teammates' StackAdapt connections the caller may use: connected for the caller's current org by a user who is
 * still in it. Exported for connect, which refuses a second connection in an org that already has one.
 */
export async function teammateStackAdaptConnections(
  callerUserId: string,
  candidates?: ConnectedAccountWithUser[],
): Promise<ConnectedAccountWithUser[]> {
  const all = candidates
    ?? (await getAccountsWithOwnerIncludingOrgShared(callerUserId)).filter((a) => a.platform === STACKADAPT_PLATFORM);
  const teammates = all.filter((a) => ownerOf(a, callerUserId) !== callerUserId);
  if (teammates.length === 0) return [];
  const callerOrgId = (await userDb.getUserByIdConsistent(callerUserId))?.orgId;
  if (!callerOrgId) return [];
  const usable: ConnectedAccountWithUser[] = [];
  for (const account of teammates) {
    if (orgIdOf(account) !== callerOrgId || account.sharedWithOrg !== true) continue;
    const connector = await userDb.getUserByIdConsistent(ownerOf(account, callerUserId));
    if (connector?.orgId === callerOrgId) usable.push(account);
  }
  return usable;
}

export async function resolveStackAdapt(userId: string, validatedAccount?: ConnectedAccountWithUser): Promise<ResolvedStackAdapt> {
  if (!userId) return { ok: false, reason: 'not_connected', message: STACKADAPT_NOT_CONNECTED };
  const all = (validatedAccount ? [validatedAccount] : await getAccountsWithOwnerIncludingOrgShared(userId)).filter((a) => a.platform === STACKADAPT_PLATFORM);
  let account = all.find((a) => ownerOf(a, userId) === userId);
  // The caller's own row counts only for the org it was connected for (or no org, while they have none), read
  // consistently: after leaving or switching org it is that org's connection, not theirs to keep using.
  if (account && orgIdOf(account) !== ((await userDb.getUserByIdConsistent(userId))?.orgId || undefined)) account = undefined;
  if (!account) {
    const teammates = await teammateStackAdaptConnections(userId, all);
    if (teammates.length > 1) {
      return {
        ok: false,
        reason: 'ambiguous',
        message: 'Several teammates connected StackAdapt tokens. Keep one connection for the organization and disconnect the others.',
      };
    }
    account = teammates[0];
  }
  if (!account) return { ok: false, reason: 'not_connected', message: STACKADAPT_NOT_CONNECTED };

  const ownerUserId = ownerOf(account, userId);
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
