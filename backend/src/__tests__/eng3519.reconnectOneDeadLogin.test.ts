/**
 * ENG-3519: with one login on a platform gone and another still working, a tool call on the dead one answers
 * authorization_expired and sends the agent to zoma_status, so zoma_status must name that account and give a link.
 */
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() } }));
jest.mock('../services/stripeService', () => ({ stripeService: {} }));
jest.mock('../services/metaConnectUrl', () => ({ buildMetaConnectUrl: jest.fn() }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { runZomaTool } from '../mcp/zomaOnboarding';
import { resolveProviderAccount, ZOMA_PROVIDERS, type ZomaPlatform } from '../mcp/zomaProviders';

const NOW = 1_800_000_000_000;
const ME = 'u1';
type Case = { field: ZomaPlatform | 'meta'; label: string; dead: any; account: (id: string, over?: any, userId?: string) => any; shown: (id: string) => string };
const account = (platform: string, config: (id: string) => any) => (id: string, over: any = {}, userId: string | undefined = ME) =>
  ({ platform, account_id: id, account_name: id, userId, config: { ...config(id), ...over } });
const CASES: Case[] = [
  { field: 'google_ads', label: 'Google Ads', dead: { needs_reconnect: true }, shown: (id) => id,
    account: account('google_ads', (id) => ({ customer_id: id, refresh_token: 'r' })) },
  { field: 'x_ads', label: 'X Ads', dead: { needs_reconnect: true }, shown: (id) => id,
    account: account('x_ads', (id) => ({ ad_account_id: id, access_token: 't', access_token_secret: 's' })) },
  { field: 'linkedin_ads', label: 'LinkedIn Ads', dead: { needs_reconnect: true }, shown: (id) => id,
    account: account('linkedin_ads', () => ({ account_type: 'ad_account', access_token: 't', refresh_token: 'r', scopes: ['r_ads', 'r_ads_reporting', 'rw_ads'] })) },
  { field: 'meta', label: 'Meta', dead: { token_expires_at: NOW - 1 }, shown: (id) => `act_${id}`,
    account: account('meta', (id) => ({ account_type: 'ad_account', access_token: 't', ad_account_id: id, granted_scopes: ['ads_management'] })) },
];
const link = (field: string) => `https://${field}.example/connect`;

const status = (accounts: any[], over: any = {}, args: any = {}): Promise<any> => runZomaTool('zoma_status', args, { userId: ME }, {
  getUser: async () => ({ userId: ME, zomaAdsExperience: 'runs_ads', email: 'a@b.co' }),
  listAccounts: async () => accounts,
  resolvePaymentMethod: async () => ({ hasPaymentMethod: true }),
  buildMetaConnectUrl: async () => link('meta'),
  buildGoogleAdsConnectUrl: async () => link('google_ads'),
  buildXAdsConnectUrl: async () => link('x_ads'),
  buildLinkedInAdsConnectUrl: async () => link('linkedin_ads'),
  googleEnabled: () => true, xAdsEnabled: () => true, linkedInAdsEnabled: () => true, linkedInWritesEnabled: () => true,
  pagesUrl: () => 'https://api.example', now: () => NOW, ...over,
} as any);

describe.each(CASES)('ENG-3519 zoma_status with several $label logins', ({ field, label, dead, account: acc, shown }) => {
  const line = (ids: string[], tail = ` → ${link(field)}`) =>
    `The ${label} connection for this ${field === 'meta' ? 'ad account' : 'account'} was revoked or expired. Affected account: ${ids.map(shown).join(', ')}. Reconnect ${label}${tail}`;

  it('stays ready, names the dead account and gives a connect link', async () => {
    const r = await status([acc('11'), acc('22', dead), acc('33', dead)]);
    expect(r[field]).toMatchObject({ ready: true, link: link(field), needs_reconnect_account_ids: ['22', '33'] });
    expect(r[field].accounts).toHaveLength(1);
    expect(r.next_step).toBeNull();
    expect(r.summary).toContain(line(['22', '33']));
    expect(r.summary).toContain(`since=${r.setup_state}`);
  });

  it('starts with the words the ads tools use when called on that account', () => {
    const refusal = resolveProviderAccount(ZOMA_PROVIDERS[field], [acc('11'), acc('22', dead)], '22', NOW, 'u1');
    expect(refusal).toMatchObject({ ok: false, connectionRecovery: { error: 'authorization_expired', platform: field } });
    expect((refusal as any).message).toBe(line(['22'], '.').replace(/ Affected account: \S+/, ''));
  });

  it.each([
    ['every account works', [acc('11'), acc('22')], true],
    ['no account works', [acc('11', dead), acc('22', dead)], false],
    ['the dead account belongs to a teammate', [acc('11'), acc('22', dead, 'teammate')], true],
  ])('%s: nothing extra', async (_name, accounts, ready) => {
    const r = await status(accounts);
    expect(r[field].ready).toBe(ready);
    expect(r[field].link).toBe(ready ? undefined : link(field));
    expect(r[field]).not.toHaveProperty('needs_reconnect_account_ids');
    expect(r.summary).not.toContain('was revoked or expired');
  });

  it('without a link it names the account and says how to get one', async () => {
    const fail = async () => { throw new Error('down'); };
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = await status([acc('11'), acc('22', dead)], {
      buildMetaConnectUrl: fail, buildGoogleAdsConnectUrl: fail, buildXAdsConnectUrl: fail, buildLinkedInAdsConnectUrl: fail,
    });
    expect(r.summary).toContain(line(['22'], `. Call zoma_status again for a fresh ${label} connect link (the link could not be created just now).`));
    jest.restoreAllMocks();
  });

  it('a wait ends when the customer reconnects', async () => {
    let accounts = [acc('11'), acc('22', dead)];
    const { setup_state } = await status(accounts);
    let polls = 0;
    const r = await status([], {
      listAccounts: async () => accounts,
      sleep: async () => { if (++polls === 2) accounts = [acc('11'), acc('22')]; },
    }, { wait: true, since: setup_state });
    expect(r.waited.changed).toBe(true);
    expect(polls).toBe(2);
    expect(r[field].link).toBeUndefined();
  });
});

it('ENG-3519 a Meta account that was never shared is not listed as one to reconnect', async () => {
  const meta = CASES[3].account;
  const r = await status([meta('11'), meta('22', { ads_scope_revoked_at: 'x', ads_scope_tier: 'asset' })]);
  expect(r.meta).not.toHaveProperty('needs_reconnect_account_ids');
  expect(r.meta.link).toBeUndefined();
});

it('a Meta account that was never shared is listed once its login has also expired (ENG-3521)', async () => {
  const meta = CASES[3].account;
  const r = await status([meta('11'), meta('22', { ads_scope_revoked_at: 'x', ads_scope_tier: 'asset', token_expires_at: NOW - 1 })]);
  expect(r.meta).toMatchObject({ ready: true, link: link('meta'), needs_reconnect_account_ids: ['22'] });
});
