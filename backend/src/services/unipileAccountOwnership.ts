/**
 * ENG-2840: whose a Unipile account id is, answered from the records we hold. The platform
 * API key reaches every account, so these checks are the only thing that scopes an id to a
 * caller. Storage errors propagate: a question that cannot be answered must refuse.
 *
 * A stored row can be named by either of its two ids (`account_id` and
 * `config.unipile_account_id`, which differ on legacy rows). Org-shared use is a separate
 * question, answered by `resolveLinkedInAccountForWrite`.
 */
import { unipileIdsForAccount } from '../utils/scheduledRunAccountGate';
import type { ConnectedAccount } from './connectedAccountsDb';

const isUnipileRowNamed = (row: any, accountId: string): boolean =>
  row?.platform === 'unipile' && unipileIdsForAccount(row).includes(accountId);

/** The row on the caller's own record that this id names, if any. */
export async function findOwnUnipileAccount(userId: string, accountId: string): Promise<ConnectedAccount | undefined> {
  const { getAccountsByUserId } = await import('./connectedAccountsDb');
  const named = ((await getAccountsByUserId(userId)) ?? []).filter((row) => isUnipileRowNamed(row, accountId));
  return named.find((row) => row.account_id === accountId) ?? named[0];
}

/** Whether the id is one of the platform's site-wide accounts, which belong to no customer. */
export async function isSiteWideUnipileAccountId(accountId: string, opts: { enabledOnly?: boolean } = {}): Promise<boolean> {
  const { settingsService } = await import('./settingsService');
  const setting = await settingsService.getSetting('site-wide-unipile-accounts');
  if (!setting?.settingValue) return false;
  const entries = JSON.parse(setting.settingValue) as Array<{ account_id?: string; enabled?: boolean }>;
  return entries.some((entry) => entry.account_id === accountId && (!opts.enabledOnly || entry.enabled !== false));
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
