/** ENG-3401: the read-only count uses the sending rule itself, and its report holds no address, domain or name. */
jest.mock('../services/db', () => ({ userDb: {}, orgDb: {} }));
jest.mock('../services/settingsService', () => ({ settingsService: {} }));
import { readFileSync } from 'fs';
import { join } from 'path';
import { countRefusals } from '../scripts/count-sender-address-refusals';

const setting = (userId: string, senders: any[], defaultSenderId?: string) => ({ settingName: `crm_sender_emails_${userId}`, settingValue: JSON.stringify({ senders, defaultSenderId }) });

describe('countRefusals', () => {
  const users = [
    { userId: 'own', emailDomains: [{ domain: 'own.com' }] },
    { userId: 'mate', orgId: 'org-1', emailDomain: 'team.com', defaultSenderUsername: 'news', fromName: 'Team' },
    { userId: 'member', orgId: 'org-1' },
    { userId: 'none', emailDomain: 'legacy.com', defaultSenderUsername: 'news', fromName: 'A <b>' },
    { userId: 'deleted_1', orgId: 'org-1', emailDomain: 'gone.com' },
  ];
  const report = countRefusals(users, [
    setting('own', [{ id: '1', email: 'a@own.com', fromName: 'A' }, { id: '2', email: 'a@elsewhere.com', fromName: 'A' }], '2'),
    setting('member', [{ id: '1', email: 'a@team.com', fromName: 'A' }, { id: '2', email: 'a@gone.com', fromName: 'A' }, { id: '3', email: 'a@gmail.com', fromName: 'A', senderType: 'gmail', connectedAccountId: 'x' }]),
    setting('person@secret.com', [{ id: '1', email: 'a@own.com', fromName: 'A' }]),
    { settingName: 'crm_sender_emails_bad', settingValue: 'not json' },
  ], [
    { userId: 'own', emailSender: 'a@own.com', fromName: 'A' },
    { userId: 'own', emailSender: 'a@elsewhere.com', fromName: 'A' },
    { userId: 'own', emailSender: 'a@elsewhere.com' },
  ]);

  it('counts per account what the rule refuses, and leaves the rest out', () => {
    expect(report.checked).toEqual({ users: 4, resendSenders: 5, mailboxSendersNotChecked: 1, taskSenders: 2, unreadableSettings: 1 });
    expect(report.refused).toEqual({ accounts: 4, crmSenders: 3, taskSenders: 1 });
    expect(report.accounts).toEqual(expect.arrayContaining([
      { account: 'own', crmSenders: 1, crmDefaultSender: true, taskSenders: 1, accountDefaultSender: false, reasons: { domain_not_registered: 2 } },
      { account: 'member', crmSenders: 1, crmDefaultSender: false, taskSenders: 0, accountDefaultSender: false, reasons: { domain_not_registered: 1 } },
      { account: '(id not printable)', crmSenders: 1, crmDefaultSender: false, taskSenders: 0, accountDefaultSender: false, reasons: { account_not_found: 1 } },
      { account: 'none', crmSenders: 0, crmDefaultSender: false, taskSenders: 0, accountDefaultSender: true, reasons: { name_not_allowed: 1 } },
    ]));
  });

  it("AgentWeb's own domain: staff and accounts with it on their own records send, teammates and others are counted under its own reason; Fathom drafts lend nothing", () => {
    const r = countRefusals([
      { userId: 'staff', isAdmin: true },
      { userId: 'holder', orgId: 'org-2', emailDomains: [{ domain: 'agentweb.pro' }] },
      { userId: 'mate', orgId: 'org-2' },
      { userId: 'other' },
      { userId: 'draft', orgId: 'org-3', fathomDraftAccount: true, emailDomain: 'corp.com' },
      { userId: 'drafted', orgId: 'org-3' },
    ], [
      setting('staff', [{ id: '1', email: 'a@updates.agentweb.pro', fromName: 'A' }]),
      setting('holder', [{ id: '1', email: 'a@agentweb.pro', fromName: 'A' }]),
      setting('mate', [{ id: '1', email: 'a@agentweb.pro', fromName: 'A' }]),
      setting('other', [{ id: '1', email: 'a@agentweb.pro', fromName: 'A' }, { id: '2', email: 'a@gmail.com', fromName: 'A' }]),
      setting('drafted', [{ id: '1', email: 'a@corp.com', fromName: 'A' }]),
    ], []);
    expect(r.refused).toEqual({ accounts: 3, crmSenders: 4, taskSenders: 0 });
    expect(r.accounts).toEqual(expect.arrayContaining([
      expect.objectContaining({ account: 'mate', reasons: { agentweb_domain: 1 } }),
      expect.objectContaining({ account: 'other', reasons: { agentweb_domain: 1, public_mail_domain: 1 } }),
      expect.objectContaining({ account: 'drafted', reasons: { domain_not_registered: 1 } }),
    ]));
  });

  it('a Fathom draft account once activated sends from the domains on its record and lends them to its teammates', () => {
    const r = countRefusals([
      { userId: 'draft', orgId: 'org-3', fathomDraftAccount: true, isActive: true, emailDomain: 'corp.com' },
      { userId: 'drafted', orgId: 'org-3' },
    ], [
      setting('draft', [{ id: '1', email: 'a@corp.com', fromName: 'A' }]),
      setting('drafted', [{ id: '1', email: 'a@corp.com', fromName: 'A' }]),
    ], []);
    expect(r.refused).toEqual({ accounts: 0, crmSenders: 0, taskSenders: 0 });
  });

  it('prints no address, domain or name', () => {
    expect(JSON.stringify(report)).not.toMatch(/@|\.com|Team/);
  });

  it('the script only scans', () => {
    const source = readFileSync(join(__dirname, '../scripts/count-sender-address-refusals.ts'), 'utf8');
    expect(source).not.toMatch(/\.(put|update|delete|batchWrite|transactWrite)\(|updateUser|setSetting/);
  });
});
