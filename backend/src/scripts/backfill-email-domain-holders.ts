/**
 * ENG-3401: one-off. Writes the holder row (who owns a sending domain, see services/emailDomainClaimService) for every domain on an account's record that has
 * none yet, from the records as they are now, so that the rule decides as it does today:
 * - on one account's record: a row for that account alone (it and, while it is in an organization, that organization's current members may use it);
 * - on two or more accounts' records, all members of one organization that exists: a row for that organization;
 * - anything else is listed for a person to decide, and nothing is written for it.
 * Public mail domains and AgentWeb's own domains get no row. Fathom draft accounts (system-created) count for nothing; they are listed with how many domains their records name.
 *
 * It also lists every domain that two or more accounts have on their records, or that accounts in two organizations have.
 *
 * Usage (from backend/): npx ts-node --transpile-only src/scripts/backfill-email-domain-holders.ts --tables dev|prod [--dry-run] [--show-domains]
 * `--dry-run` only reads, counts and prints the decision per domain. Domains are printed as a short hash unless `--show-domains` is given; account and
 * organization ids are printed, never an address or a name. A row written by anything else in the meantime is never overwritten.
 */
/* eslint-disable no-console */
import AWS from 'aws-sdk';
import { createHash, randomUUID } from 'crypto';
import { isInactiveFathomDraft, ownedSendingDomains } from '../services/senderAddressPolicy';
import { isAgentWebDomain, isPublicMailDomain } from '../services/publicMailDomains';
import { paginatedQuery, paginatedScan } from '../utils/dynamoPagination';

const PARTITION = '__system__:emailDomainClaims';
const HOLDER_PREFIX = 'emailDomainHolder:';
const CLAIM_PREFIX = 'emailDomainClaim:';

type User = { userId?: string; orgId?: string; emailDomain?: string; emailDomains?: unknown; fathomDraftAccount?: boolean; isActive?: boolean };
export type Decision =
  | { decision: 'exists' }
  | { decision: 'reserved' }
  | { decision: 'write'; holderUserId: string; orgId?: string }
  | { decision: 'conflict'; accounts: Array<{ userId: string; orgId?: string }> };
export type Plan = { domain: string } & Decision;

/** The decision for every domain on a live account's record. `orgs`: the organizations that exist. `claims`: domain -> the account holding its claim. */
export function planHolderBackfill(users: User[], existingHolders: Set<string>, orgs: Set<string>, claims: Map<string, string>): {
  plans: Plan[]; shared: Array<{ domain: string; accounts: Array<{ userId: string; orgId?: string }> }>; fathomDrafts: Array<{ userId: string; domains: number }>;
} {
  const byDomain = new Map<string, Array<{ userId: string; orgId?: string }>>();
  const fathomDrafts: Array<{ userId: string; domains: number }> = [];
  for (const u of users) {
    if (!u.userId || u.userId.startsWith('deleted_')) continue;
    if (isInactiveFathomDraft(u)) {
      const domains = ownedSendingDomains({ emailDomain: u.emailDomain, emailDomains: u.emailDomains }).size;
      if (domains > 0) fathomDrafts.push({ userId: u.userId, domains });
      continue;
    }
    const orgId = u.orgId && orgs.has(u.orgId) ? u.orgId : undefined;
    for (const d of ownedSendingDomains(u)) byDomain.set(d, [...(byDomain.get(d) ?? []), { userId: u.userId, ...(orgId ? { orgId } : {}) }]);
  }
  const plans: Plan[] = [];
  const shared: Array<{ domain: string; accounts: Array<{ userId: string; orgId?: string }> }> = [];
  for (const [domain, accounts] of [...byDomain.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (accounts.length > 1) shared.push({ domain, accounts });
    if (existingHolders.has(domain)) { plans.push({ domain, decision: 'exists' }); continue; }
    // Public mail domains: nobody sends from them through Resend. AgentWeb's own: decided by staff and the account's own record only, never a row.
    if (isPublicMailDomain(domain) || isAgentWebDomain(domain)) { plans.push({ domain, decision: 'reserved' }); continue; }
    const orgIds = new Set(accounts.map((a) => a.orgId));
    if (accounts.length === 1) {
      plans.push({ domain, decision: 'write', holderUserId: accounts[0].userId }); // the account alone: its current teammates still may, as today
    } else if (orgIds.size === 1 && accounts[0].orgId) {
      const holder = accounts.find((a) => a.userId === claims.get(domain)) ?? [...accounts].sort((a, b) => a.userId.localeCompare(b.userId))[0];
      plans.push({ domain, decision: 'write', holderUserId: holder.userId, orgId: accounts[0].orgId });
    } else {
      plans.push({ domain, decision: 'conflict', accounts });
    }
  }
  return { plans, shared, fathomDrafts };
}

const label = (domain: string, show: boolean) => (show ? domain : `sha256:${createHash('sha256').update(domain).digest('hex').slice(0, 12)}`);

async function main(): Promise<void> {
  const tables = process.argv[process.argv.indexOf('--tables') + 1];
  if (!process.argv.includes('--tables') || (tables !== 'dev' && tables !== 'prod')) {
    console.error('Usage: backfill-email-domain-holders.ts --tables dev|prod [--dry-run] [--show-domains]');
    process.exit(2);
  }
  const dryRun = process.argv.includes('--dry-run');
  const show = process.argv.includes('--show-domains');
  const prefix = tables === 'prod' ? '' : 'Dev-';
  const client = new AWS.DynamoDB.DocumentClient({ region: process.env.AWS_REGION || 'us-west-2' });
  const users = await paginatedScan<User>(client, { TableName: `${prefix}AW-Users`, ProjectionExpression: 'userId, orgId, emailDomain, emailDomains, fathomDraftAccount, isActive' });
  const orgs = new Set((await paginatedScan<{ orgId?: string }>(client, { TableName: `${prefix}AW-Organizations`, ProjectionExpression: 'orgId' })).map((o) => o.orgId!).filter(Boolean));
  const rows = await paginatedQuery<{ configId: string; ownerUserId?: string }>(client, {
    TableName: `${prefix}AW-Configs`,
    KeyConditionExpression: 'userId = :p AND begins_with(configId, :c)',
    ExpressionAttributeValues: { ':p': PARTITION, ':c': 'emailDomain' },
    ProjectionExpression: 'configId, ownerUserId',
  });
  const existing = new Set(rows.filter((r) => r.configId.startsWith(HOLDER_PREFIX)).map((r) => r.configId.slice(HOLDER_PREFIX.length)));
  const claims = new Map(rows.filter((r) => r.configId.startsWith(CLAIM_PREFIX) && r.ownerUserId).map((r) => [r.configId.slice(CLAIM_PREFIX.length), r.ownerUserId!]));
  const { plans, shared, fathomDrafts } = planHolderBackfill(users, existing, orgs, claims);

  let written = 0;
  let writtenMeanwhile = 0;
  if (!dryRun) {
    for (const p of plans) {
      if (p.decision !== 'write') continue;
      try {
        await client.put({
          TableName: `${prefix}AW-Configs`,
          Item: { userId: PARTITION, configId: `${HOLDER_PREFIX}${p.domain}`, holderUserId: p.holderUserId, ...(p.orgId ? { orgId: p.orgId } : {}), recordedAt: new Date().toISOString(), writeId: randomUUID(), backfilled: true },
          ConditionExpression: 'attribute_not_exists(configId)',
        }).promise();
        written++;
      } catch (e: any) {
        if (e?.code !== 'ConditionalCheckFailedException') throw e;
        writtenMeanwhile++;
      }
    }
  }
  const count = (d: Decision['decision']) => plans.filter((p) => p.decision === d).length;
  console.log(JSON.stringify({
    tables, dryRun,
    counts: { domains: plans.length, alreadyHaveHolder: count('exists'), reserved: count('reserved'), toWrite: count('write'), conflicts: count('conflict'), written, writtenMeanwhile, sharedByAccounts: shared.length },
    decisions: plans.map((p) => ({ ...p, domain: label(p.domain, show) })),
    sharedByAccounts: shared.map((s) => ({ domain: label(s.domain, show), organizations: new Set(s.accounts.map((a) => a.orgId ?? '(none)')).size, accounts: s.accounts })),
    fathomDraftAccountsIgnored: fathomDrafts,
  }, null, 2));
}

if (require.main === module) {
  main().catch((e) => {
    console.error('Backfill failed:', e?.code || e?.name || 'error'); // not the message: it can quote a row
    process.exit(1);
  });
}
