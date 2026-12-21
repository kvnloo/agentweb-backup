import { createHash } from 'crypto';
import { userDb, orgDb } from '../db';
import { roleOf, hasOwnLiveSubscription } from '../orgAuthz';
import { settingsService } from '../settingsService';
import { getAccountsWithOwnerIncludingOrgShared, getAccountWithOwnerConsistent, ConnectedAccountWithUser } from '../connectedAccountsDb';
import { readAccount } from './providers';
import { Channel, DashboardError, dates } from './metrics';
import type { AuthenticatedRequest } from '../../middleware/auth';

const PILOT = '3583d005-434b-449f-901d-1b250452d19d';
const platforms: Record<Channel, string> = { google: 'google_ads', meta: 'meta', linkedin: 'linkedin_ads', stackadapt: 'stackadapt' };
const TTL = 15 * 60 * 1000;
const MAX_CACHE = 200;
const MAX_ACCOUNTS = 20;
// One request-wide budget for provider reads: accounts that cannot start inside it come back as 'timeout' (status partial), never as zeros.
const REQUEST_MS = 45_000;
const cache = new Map<string, { viewer: string; channel: Channel; expires: number; result: any }>();
const invalidate = (viewer: string) => { for (const [key, entry] of cache) if (entry.viewer === viewer) cache.delete(key); };
const connectionRevision = (account: ConnectedAccountWithUser) => createHash('sha256').update(JSON.stringify(account)).digest('hex');

// Same /paid-social page and billing inheritance as portal subscription access; strict reads replace its grant-all-on-error fallback.
async function pageAllowed(user: any, org: any): Promise<boolean> {
  const allows = (pages: unknown, emptyMeansAll: boolean) => Array.isArray(pages) && pages.every(p => typeof p === 'string') &&
    ((emptyMeansAll && pages.length === 0) || pages.some(p => p === '*' || p === '/paid-social' || p === '/marketing/paid-social'));
  if (user.allowedPages !== undefined && !allows(user.allowedPages, false)) return false;
  const billing = org.ownerUserId !== user.userId && !hasOwnLiveSubscription(user)
    ? await userDb.getUserByIdConsistent(org.ownerUserId) : user;
  if (!billing || billing.orgId !== org.orgId) return false;
  const setting = await settingsService.getSettingConsistent('subscription_types');
  try {
    const tiers: unknown = JSON.parse(setting?.settingValue ?? 'null');
    if (!Array.isArray(tiers) || tiers.some(t => !t || typeof t.name !== 'string')) return false;
    const matches = tiers.filter(t => t.name === (billing.subscriptionType || 'Free'));
    return matches.length === 1 && allows(matches[0].allowedPages, true);
  } catch { return false; }
}
async function freshConnection(candidate: ConnectedAccountWithUser, viewer: string, orgId: string) {
  const snapshot = await getAccountWithOwnerConsistent(candidate.account_id, candidate.userId, candidate.platform);
  const owner = snapshot?.owner, current = snapshot?.account;
  if (!owner || owner.isActive === false || owner.orgId !== orgId || !current || current.userId !== owner.userId ||
    current.platform !== candidate.platform || current.account_id !== candidate.account_id ||
    (owner.userId !== viewer && current.sharedWithOrg !== true) ||
    ((current.config as any)?.org_id && (current.config as any).org_id !== orgId)) return null;
  return current;
}
async function access(req: AuthenticatedRequest) {
  const id = req.user?.userId;
  if (typeof id !== 'string' || !id) throw new DashboardError('unauthenticated');
  if (req.isSelfCall || req.isOutsideAgentCall || req.restrictionProfile || req.delegateInfo) throw new DashboardError('forbidden');
  const user = await userDb.getUserByIdConsistent(id);
  const org = user?.orgId ? await orgDb.getOrgById(user.orgId, undefined, true) : null;
  // No admin override, fallback org, or synthetic-account special case.
  const allowed = !!(user && user.userId === id && user.isActive !== false && org && user.orgId === org.orgId && org.paidAdsDashboardEnabled === true &&
    (process.env.NODE_ENV !== 'production' || org.orgId === PILOT) &&
    ['owner', 'admin'].includes(roleOf({ userId: id, orgId: user.orgId, orgRole: user.orgRole }, org)) && await pageAllowed(user, org));
  if (!allowed) invalidate(id);
  return { allowed, user, org };
}
export async function dashboardAccess(req: AuthenticatedRequest) {
  return { allowed: (await access(req)).allowed };
}
export async function dashboardReport(req: AuthenticatedRequest, query: Record<string, unknown>) {
  if (Object.keys(query).some(k => k !== 'range' && k !== 'channel') || !['7','14','30'].includes(query.range as string) ||
    typeof query.channel !== 'string' || !Object.prototype.hasOwnProperty.call(platforms, query.channel)) throw new DashboardError('invalid_query');
  const deadline = Date.now() + REQUEST_MS;
  const gate = await access(req);
  if (!gate.allowed || !gate.user || !gate.org) throw new DashboardError('forbidden');
  const viewer = gate.user.userId, orgId = gate.org.orgId, channel = query.channel as Channel, range = Number(query.range);
  const candidates = await getAccountsWithOwnerIncludingOrgShared(viewer);
  if (!Array.isArray(candidates)) throw new DashboardError('unavailable');
  const valid: ConnectedAccountWithUser[] = [];
  let discoveryIncomplete = false;
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || candidate.platform !== platforms[channel] || typeof candidate.userId !== 'string' || typeof candidate.account_id !== 'string') continue;
    const current = await freshConnection(candidate, viewer, orgId);
    if (!current) { discoveryIncomplete = true; invalidate(viewer); continue; }
    if (channel === 'meta' && current.config?.account_type !== 'ad_account') continue;
    if (channel === 'linkedin' && current.config?.account_type !== 'ad_account') continue;
    const identity = `${current.userId}:${current.account_id}`;
    if (!seen.has(identity)) { valid.push(current); seen.add(identity); }
    // One more than the cap is enough to know the list is truncated; do not pay consistent reads for the rest.
    if (valid.length > MAX_ACCOUNTS) break;
  }
  if (channel === 'stackadapt' && valid.length > 1) {
    invalidate(viewer);
    return { channel, range, asOf: new Date().toISOString(), status: 'partial', truncated: false,
      accounts: [{ status: 'error', error: 'ambiguous' }] };
  }
  // Discard entries no longer represented by a fresh connection snapshot, including a removed listing.
  const now = new Date();
  const keys = new Set<string>();
  const accounts: any[] = [];
  const delivered = new Map<any, { account: ConnectedAccountWithUser; revision: string }>();
  for (const candidate of valid.slice(0, MAX_ACCOUNTS)) {
    const account = await freshConnection(candidate, viewer, orgId);
    if (!account) { invalidate(viewer); continue; }
    // Hash connection revision/config so reconnects and sharing changes cannot reuse old data. Never store tokens in cache keys.
    const revision = connectionRevision(account);
    // Provider metadata supplies the zone on the first read; actual account-local dates prevent midnight reuse.
    const prefix = JSON.stringify([orgId, viewer, channel, account.userId, account.account_id, revision, range]);
    let entryKey: string | undefined;
    for (const [key, entry] of cache) {
      if (entry.expires <= now.getTime()) { cache.delete(key); continue; }
      if (!key.startsWith(prefix + '|')) continue;
      const d = dates(range, entry.result.timezone, now);
      if (entry.result.startDate === d.startDate && entry.result.endDate === d.endDate) { entryKey = key; break; }
    }
    if (entryKey) { keys.add(entryKey); const result = cache.get(entryKey)!.result; accounts.push(result); delivered.set(result, { account, revision }); continue; }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const result = { accountId: account.account_id, status: 'error', error: 'timeout' };
      accounts.push(result); delivered.set(result, { account, revision });
      continue;
    }
    try {
      const result = await readAccount(channel, account, viewer, range, now, remaining);
      const refreshed = await freshConnection(account, viewer, orgId);
      if (!refreshed) { invalidate(viewer); continue; }
      // A fresh read may save rotated credentials. Pin its post-read revision;
      // cached reads must retain the revision under which the cache was selected.
      accounts.push(result); delivered.set(result, { account, revision: connectionRevision(refreshed) });
      if (result.status === 'complete') {
        const key = `${prefix}|${result.startDate}|${result.endDate}`;
        keys.add(key);
        if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value!);
        cache.set(key, { viewer, channel, expires: Date.now() + TTL, result });
      }
    } catch (error) {
      const result = { accountId: account.account_id, status: 'error', error: error instanceof DashboardError ? error.code : 'unavailable' };
      accounts.push(result); delivered.set(result, { account, revision });
    }
  }
  for (const [key, entry] of cache) if (entry.viewer === viewer && entry.channel === channel && !keys.has(key)) cache.delete(key);
  // Recheck authorization after provider work as well; never return a response to a viewer removed during reporting.
  const finalGate = await access(req);
  if (!finalGate.allowed || finalGate.org?.orgId !== orgId) { invalidate(viewer); throw new DashboardError('forbidden'); }
  for (let i = accounts.length - 1; i >= 0; i--) {
    const snapshot = delivered.get(accounts[i])!;
    const current = await freshConnection(snapshot.account, viewer, orgId);
    if (!current || connectionRevision(current) !== snapshot.revision) { invalidate(viewer); accounts.splice(i, 1); }
  }
  if (!discoveryIncomplete && channel === 'stackadapt' && accounts.length === 1 && accounts[0].error === 'not_connected') {
    invalidate(viewer);
    return { channel, range, asOf: now.toISOString(), status: 'not_connected', truncated: false, accounts: [] };
  }
  return { channel, range, asOf: now.toISOString(), status: discoveryIncomplete ? 'partial' : valid.length === 0 ? 'not_connected' :
    accounts.length !== valid.length || valid.length > MAX_ACCOUNTS || accounts.some(a => a.status !== 'complete') ? 'partial' : 'complete',
    truncated: valid.length > MAX_ACCOUNTS, accounts };
}
