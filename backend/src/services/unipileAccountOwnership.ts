/**
 * ENG-2840: whose a Unipile account id is, answered from the records we hold. The platform
 * API key reaches every account, so these checks are the only thing that scopes an id to a
 * caller. Storage errors propagate: a question that cannot be answered must refuse.
 *
 * A stored row can be named by either of its two ids (`account_id` and
 * `config.unipile_account_id`, which differ on legacy rows). Org-shared use is a separate
 * question, answered by `resolveLinkedInAccountForWrite`.
 */
import { probeIdForAccount, unipileIdsForAccount } from '../utils/scheduledRunAccountGate';
import type { ConnectedAccount } from './connectedAccountsDb';

const isUnipileRowNamed = (row: any, accountId: string): boolean =>
  row?.platform === 'unipile' && unipileIdsForAccount(row).includes(accountId);

/** The row on the caller's own record that this id names, if any. */
export async function findOwnUnipileAccount(userId: string, accountId: string): Promise<ConnectedAccount | undefined> {
  const { getAccountsByUserId } = await import('./connectedAccountsDb');
  const named = ((await getAccountsByUserId(userId)) ?? []).filter((row) => isUnipileRowNamed(row, accountId));
  return named.find((row) => row.account_id === accountId) ?? named[0];
}

export interface UnipileDisconnectPlan {
  /** The id to revoke at Unipile, or null to leave the provider account alone. */
  providerAccountId: string | null;
  /** The rows that stop working. The org-share guard has to allow every one of them. */
  affected: any[];
  /** The ids that go out of use, under which queued work may be filed. */
  retiredIds: string[];
}

/**
 * What disconnecting one stored row amounts to, given all of that user's rows.
 *
 * The provider account the row names is revoked, which cuts off every row naming it. The
 * exception is a legacy row that a later row for the same account has replaced: removing it
 * revokes nothing, and only its own stored id goes out of use.
 */
export function planUnipileDisconnect(rows: any[], storedAccountId: string): UnipileDisconnectPlan {
  const unipileRows = rows.filter((row) => row?.platform === 'unipile');
  const named = unipileRows.filter((row) => row.account_id === storedAccountId);
  if (!named.length) return { providerAccountId: null, affected: [], retiredIds: [] };
  const providerId = probeIdForAccount(named[0]);
  if (providerId !== storedAccountId && unipileRows.some((row) => row.account_id === providerId)) {
    return { providerAccountId: null, affected: named, retiredIds: [storedAccountId] };
  }
  const affected = unipileRows.filter(
    (row) => row.account_id === storedAccountId || unipileIdsForAccount(row).includes(providerId),
  );
  const retired = new Set<string>();
  for (const row of affected) for (const id of unipileIdsForAccount(row)) retired.add(id);
  return { providerAccountId: providerId, affected, retiredIds: Array.from(retired) };
}

/**
 * The LinkedIn account assigned to a CRM list, while the assignment still holds; null otherwise,
 * which callers treat as no assignment.
 *
 * The id is stored on the list, and a list can change hands (member removal) with it still
 * there, so it is judged each time it is used and nothing stored is changed. Assigning an
 * account takes the right to change the list and the account on one's own record. It holds
 * while the list owner has the account, or while a member of the owner's org has it and either
 * may still change the list or shares it with the org.
 */
export async function resolveListLinkedInAccountId(
  list: { userId?: string; listId?: string; linkedInAccountId?: unknown } | null | undefined,
): Promise<string | null> {
  const accountId = list?.linkedInAccountId;
  const ownerId = list?.userId;
  if (typeof accountId !== 'string' || !accountId || !ownerId) return null;
  if (await findOwnUnipileAccount(ownerId, accountId)) return accountId;

  const { userDb, orgDb } = await import('./db');
  const orgId = ((await userDb.getUserById(ownerId)) as { orgId?: string } | null | undefined)?.orgId;
  if (orgId) {
    const { canDestructiveCrmList } = await import('./crmAccessControl');
    for (const member of (await orgDb.getOrgMembers(orgId)) as any[]) {
      if (member.userId === ownerId) continue;
      const rows: any[] = Array.isArray(member.connected_accounts) ? member.connected_accounts : [];
      const held = rows.filter((row) => isUnipileRowNamed(row, accountId));
      if (!held.length) continue;
      if (held.some((row) => row.sharedWithOrg) || (await canDestructiveCrmList(member.userId, { userId: ownerId }))) {
        return accountId;
      }
    }
  }
  console.warn(`[listLinkedInAccount] list ${list?.listId}: nobody may stand behind the assigned LinkedIn account any more, ignoring it`);
  return null;
}

/** What a caller is told when a send is refused because the list's account has lapsed. */
export const LIST_ACCOUNT_UNAVAILABLE = {
  message: 'The LinkedIn account assigned to this list is no longer available, so nothing was sent. Choose another account in the list settings.',
  code: 'list_linkedin_account_unavailable',
};

/**
 * Whether a send on a CRM list is refused because the account assigned to it has lapsed. Reads
 * and drafts may use another account; a send may not quietly do so.
 *
 * A send that names the lapsed account took it from the list. An invitation also takes its
 * sender from the list when none is named, and the sender's own account (which the portal fills
 * in by default) is no stand-in, so both are refused as well. An account somebody else shares
 * with the org has to be named on purpose, and still sends. A list with no account assigned is
 * never refused.
 */
export async function isSendRefusedOnLapsedList(
  list: { userId?: string; listId?: string; linkedInAccountId?: unknown },
  send: { kind: 'invite' | 'message'; userId: string; accountId?: unknown },
): Promise<boolean> {
  const assigned = list.linkedInAccountId;
  if (typeof assigned !== 'string' || !assigned) return false;
  const named = typeof send.accountId === 'string' && send.accountId ? send.accountId : null;
  if (send.kind === 'message' && named !== assigned) return false;
  if (await resolveListLinkedInAccountId(list)) return false;
  return !named || named === assigned || !!(await findOwnUnipileAccount(send.userId, named));
}

/** Whether the id is one of the platform's site-wide accounts, which belong to no customer. */
export async function isSiteWideUnipileAccountId(accountId: string, opts: { enabledOnly?: boolean } = {}): Promise<boolean> {
  const { settingsService } = await import('./settingsService');
  const setting = await settingsService.getSetting('site-wide-unipile-accounts');
  if (!setting?.settingValue) return false;
  const entries = JSON.parse(setting.settingValue) as Array<{ account_id?: string; enabled?: boolean }>;
  return entries.some((entry) => entry.account_id === accountId && (!opts.enabledOnly || entry.enabled !== false));
}

/**
 * Whether connections or invitations are cached under this id. That data outlives a disconnect,
 * so an id that has any has been in use here and cannot be a connection new to whoever asks.
 */
export async function hasCachedUnipileData(accountId: string): Promise<boolean> {
  const [{ hasConnectionCache }, { hasSentInvitationCache }] = await Promise.all([
    import('./unipileConnectionsDb'),
    import('./unipileSentInvitationsDb'),
  ]);
  return (await Promise.all([hasConnectionCache(accountId), hasSentInvitationCache(accountId)])).some(Boolean);
}

/** Whether another member of the caller's org already has this account on their record. */
export async function isUnipileAccountHeldByOrgMember(userId: string, accountId: string): Promise<boolean> {
  const { userDb, orgDb } = await import('./db');
  const orgId = ((await userDb.getUserById(userId)) as { orgId?: string } | null | undefined)?.orgId;
  if (!orgId) return false;
  const members = await orgDb.getOrgMembers(orgId);
  return members.some((member: any) =>
    member.userId !== userId && (member.connected_accounts ?? []).some((row: any) => isUnipileRowNamed(row, accountId)));
}
