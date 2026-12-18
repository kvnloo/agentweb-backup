/**
 * ENG-3401: read-only count of the stored senders the sender address rule (services/senderAddressPolicy) does not accept, per account.
 *
 * Scans AW-Users, AW-Settings (crm_sender_emails_*) and AW-Tasks. It only reads, and prints account ids, counts and reasons: never an address, a domain or a name.
 *
 * Usage (from backend/): npx ts-node --transpile-only src/scripts/count-sender-address-refusals.ts --tables dev|prod
 * `--tables` is required, so the table set never depends on NODE_ENV. Credentials and region come from the environment.
 */
/* eslint-disable no-console */
import AWS from 'aws-sdk';
import { normalizeSenderConfig, isMailboxSender, senderSettingName } from '../services/crmSenderService';
import { ownedSendingDomains, plainAddressDomain, senderAddressProblemFor } from '../services/senderAddressPolicy';
import { isAgentWebDomain, isPublicMailDomain } from '../services/publicMailDomains';
import { paginatedScan } from '../utils/dynamoPagination';

export type Reason = 'address_not_plain' | 'domain_not_registered' | 'agentweb_domain' | 'public_mail_domain' | 'name_not_allowed' | 'account_not_found';
type User = {
  userId?: string; orgId?: string; isAdmin?: boolean; fathomDraftAccount?: boolean; isActive?: boolean; emailDomain?: string; emailDomains?: unknown;
  defaultSenderUsername?: string; fromName?: string; displayName?: string; name?: string;
};
type Row = { account: string; crmSenders: number; crmDefaultSender: boolean; taskSenders: number; accountDefaultSender: boolean; reasons: Partial<Record<Reason, number>> };
export type Report = { checked: { users: number; resendSenders: number; mailboxSendersNotChecked: number; taskSenders: number; unreadableSettings: number }; refused: { accounts: number; crmSenders: number; taskSenders: number }; accounts: Row[] };

const SETTING_PREFIX = senderSettingName('');

/** An account id as printed: anything that could hold an address is not printed. */
const printable = (id: string) => (/^[A-Za-z0-9_-]{1,80}$/.test(id) ? id : '(id not printable)');

export function countRefusals(users: User[], settings: Array<{ settingName: string; settingValue?: string }>, tasks: Array<{ userId?: string; emailSender?: string; fromName?: string }>): Report {
  const live = users.filter((u) => u.userId && !u.userId.startsWith('deleted_'));
  const byId = new Map(live.map((u) => [u.userId!, u]));
  const orgDomains = new Map<string, Set<string>>();
  for (const u of live) {
    if (!u.orgId) continue;
    const set = orgDomains.get(u.orgId) ?? new Set<string>();
    for (const d of ownedSendingDomains(u)) set.add(d);
    orgDomains.set(u.orgId, set);
  }
  const reasonFor = (userId: string, address: unknown, name: unknown): Reason | null => {
    if (!plainAddressDomain(address)) return 'address_not_plain';
    const user = byId.get(userId);
    if (!user) return 'account_not_found';
    // AgentWeb's own domains count only from the account's own record (or for staff), never from a teammate's.
    const teamDomains = [...((user.orgId && orgDomains.get(user.orgId)) || [])].filter((d) => !isAgentWebDomain(d));
    const owned = new Set([...ownedSendingDomains(user), ...teamDomains]);
    const domain = plainAddressDomain(address)!;
    if (user.isAdmin === true && isAgentWebDomain(domain)) owned.add(domain); // AgentWeb staff send from AgentWeb's own domains
    if (!senderAddressProblemFor(owned, address, name)) return null;
    if (isPublicMailDomain(domain)) return 'public_mail_domain';
    if (!owned.has(domain)) return isAgentWebDomain(domain) ? 'agentweb_domain' : 'domain_not_registered';
    return 'name_not_allowed';
  };

  const rows = new Map<string, Row>();
  const note = (userId: string, reason: Reason): Row => {
    const row = rows.get(userId) ?? { account: printable(userId), crmSenders: 0, crmDefaultSender: false, taskSenders: 0, accountDefaultSender: false, reasons: {} };
    row.reasons[reason] = (row.reasons[reason] ?? 0) + 1;
    rows.set(userId, row);
    return row;
  };
  const checked = { users: live.length, resendSenders: 0, mailboxSendersNotChecked: 0, taskSenders: 0, unreadableSettings: 0 };

  for (const s of settings) {
    if (!s.settingName?.startsWith(SETTING_PREFIX)) continue;
    const userId = s.settingName.slice(SETTING_PREFIX.length);
    let config;
    try {
      config = normalizeSenderConfig(JSON.parse(s.settingValue ?? '{}'));
    } catch {
      checked.unreadableSettings++;
      continue;
    }
    for (const sender of config.senders) {
      if (isMailboxSender(sender)) { checked.mailboxSendersNotChecked++; continue; }
      checked.resendSenders++;
      const reason = reasonFor(userId, sender.email, sender.fromName);
      if (!reason) continue;
      const row = note(userId, reason);
      row.crmSenders++;
      if (sender.id === config.defaultSenderId) row.crmDefaultSender = true;
    }
  }
  for (const t of tasks) {
    if (!t.emailSender || !t.fromName) continue; // an incomplete one was never used
    checked.taskSenders++;
    const reason = reasonFor(t.userId ?? '', t.emailSender, t.fromName);
    if (reason) note(t.userId ?? '', reason).taskSenders++;
  }
  for (const u of live) {
    if (!u.emailDomain || !u.defaultSenderUsername) continue;
    const reason = reasonFor(u.userId!, `${u.defaultSenderUsername}@${u.emailDomain}`, u.fromName ?? u.displayName ?? u.name ?? '');
    if (reason) note(u.userId!, reason).accountDefaultSender = true;
  }

  const accounts = [...rows.values()].sort((a, b) => b.crmSenders + b.taskSenders - (a.crmSenders + a.taskSenders));
  const sum = (k: 'crmSenders' | 'taskSenders') => accounts.reduce((n, r) => n + r[k], 0);
  return { checked, refused: { accounts: accounts.length, crmSenders: sum('crmSenders'), taskSenders: sum('taskSenders') }, accounts };
}

async function main(): Promise<void> {
  const tables = process.argv[process.argv.indexOf('--tables') + 1];
  if (!process.argv.includes('--tables') || (tables !== 'dev' && tables !== 'prod')) {
    console.error('Usage: count-sender-address-refusals.ts --tables dev|prod');
    process.exit(2);
  }
  const prefix = tables === 'prod' ? '' : 'Dev-';
  const client = new AWS.DynamoDB.DocumentClient({ region: process.env.AWS_REGION || 'us-west-2' });
  const users = await paginatedScan<User>(client, {
    TableName: `${prefix}AW-Users`,
    ProjectionExpression: 'userId, orgId, isAdmin, fathomDraftAccount, isActive, emailDomain, emailDomains, defaultSenderUsername, fromName, displayName, #n',
    ExpressionAttributeNames: { '#n': 'name' },
  });
  const settings = await paginatedScan<{ settingName: string; settingValue?: string }>(client, {
    TableName: `${prefix}AW-Settings`,
    FilterExpression: 'begins_with(settingName, :p)',
    ExpressionAttributeValues: { ':p': SETTING_PREFIX },
    ProjectionExpression: 'settingName, settingValue',
  });
  const tasks = await paginatedScan<{ userId?: string; emailSender?: string; fromName?: string }>(client, {
    TableName: `${prefix}AW-Tasks`,
    FilterExpression: 'attribute_exists(emailSender)',
    ProjectionExpression: 'userId, emailSender, fromName',
  });
  console.log(JSON.stringify({ tables, ...countRefusals(users, settings, tasks) }, null, 2));
}

if (require.main === module) {
  main().catch((e) => {
    console.error('Count failed:', e?.code || e?.name || 'error'); // not the message: it can quote a row
    process.exit(1);
  });
}
