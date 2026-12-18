/**
 * ENG-3234: a Meta connection without a recorded ads_management grant can read but the write gate
 * refuses every change on it, telling the user to "run zoma_status for the link". zoma_status must
 * then offer that reconnect link instead of "All set". A granted connection is unchanged, and a
 * read-only (Databricks) caller never sees the step.
 */
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() } }));
jest.mock('../services/stripeService', () => ({ stripeService: {} }));
jest.mock('../services/metaConnectUrl', () => ({ buildMetaConnectUrl: jest.fn() }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { runZomaTool, type ZomaOnboardingDeps } from '../mcp/zomaOnboarding';

const NOW = 1_800_000_000_000;
const LINK = 'https://facebook.example/reconnect';

const metaAccount = (over: any = {}, id = '111') => ({
  platform: 'meta',
  account_id: `act_${id}`,
  account_name: 'Phoenix',
  config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: id, currency: 'USD', granted_scopes: ['ads_management', 'ads_read'], ...over },
});

function deps(accounts: any[]): ZomaOnboardingDeps & Record<string, jest.Mock> {
  return {
    getUser: jest.fn().mockResolvedValue({ userId: 'u1', zomaAdsExperience: 'runs_ads', email: 'a@b.co' }),
    listAccounts: jest.fn().mockResolvedValue(accounts),
    findLiveCustomerId: jest.fn(),
    createCustomerForUser: jest.fn(),
    resolvePaymentMethod: jest.fn().mockResolvedValue({ hasPaymentMethod: true }),
    createPaymentMethodSetupSession: jest.fn(),
    buildMetaConnectUrl: jest.fn().mockResolvedValue(LINK),
    buildGoogleAdsConnectUrl: jest.fn(),
    googleEnabled: () => false,
    pagesUrl: () => 'https://api.agentweb.pro',
    now: () => NOW,
    getUsage: jest.fn(),
  } as any;
}
const status = (d: ZomaOnboardingDeps, databricks = false): Promise<any> => runZomaTool('zoma_status', {}, { userId: 'u1', ...(databricks ? { databricks: true } : {}) }, d);

describe('ENG-3234 zoma_status offers a Meta reconnect when the ads permission is missing', () => {
  it('missing grant: not "All set"; the next step is the reconnect link, and the checklist says why', async () => {
    const d = deps([metaAccount({ granted_scopes: ['ads_read'] })]);
    const r = await status(d);
    expect(r.summary).not.toContain('All set');
    expect(r.summary).toContain('  [ ] Meta permission to change ads');
    expect(r.next_step).toBe(
      [
        'Reading your Meta campaigns and reports works. Changing ads needs one more permission from Meta.',
        `Reconnect Meta and allow Zoma to manage your ads → ${LINK}`,
        'Tell me when it is done and I will re-check.',
      ].join('\n'),
    );
    expect(r.meta).toMatchObject({ ready: true, reason: 'meta_reconnect_for_changes', link: LINK });
    expect(r.writes_enabled).toBe(false);
    expect(d.buildMetaConnectUrl).toHaveBeenCalledWith('u1');
  });

  it('unrecorded grant (older connection): same step, because the write gate refuses it too', async () => {
    const r = await status(deps([metaAccount({ granted_scopes: undefined })]));
    expect(r.meta.reason).toBe('meta_reconnect_for_changes');
    expect(r.summary).not.toContain('All set');
  });

  it('granted: unchanged, "All set" and no reconnect link', async () => {
    const d = deps([metaAccount()]);
    const r = await status(d);
    expect(r.summary).toContain('All set. Your ad account is connected to Zoma.');
    expect(r.summary).not.toContain('Meta permission to change ads');
    expect(r.meta.reason).toBeUndefined();
    expect(r.meta.link).toBeUndefined();
    expect(r.writes_enabled).toBe(true);
    expect(d.buildMetaConnectUrl).not.toHaveBeenCalled();
  });

  it('a Databricks caller gets the step too: since stage 1 it can change ads (writes stay off until granted)', async () => {
    const d = deps([metaAccount({ granted_scopes: ['ads_read'] })]);
    const r = await status(d, true);
    expect(r.meta.reason).toBe('meta_reconnect_for_changes');
    expect(r.summary).toContain('Meta permission to change ads');
    expect(r.writes_enabled).toBe(false);
    expect(d.buildMetaConnectUrl).toHaveBeenCalled();
  });

  it('two accounts, one granted: names the one that needs the permission', async () => {
    const r = await status(deps([metaAccount({}, '111'), metaAccount({ granted_scopes: ['ads_read'] }, '222')]));
    expect(r.summary).toContain('  [ ] Meta permission to change ads (222)');
    expect(r.next_step).toContain('Changing ads on act_222 needs one more permission from Meta.');
    expect(r.meta.reconnect_account_ids).toEqual(['222']);
    expect(r.writes_enabled).toBe(true);
  });

  it('the link could not be made: says to call zoma_status again, never a dead arrow', async () => {
    const d = deps([metaAccount({ granted_scopes: ['ads_read'] })]);
    (d.buildMetaConnectUrl as jest.Mock).mockRejectedValue(new Error('boom'));
    const r = await status(d);
    expect(r.next_step).toContain('Call zoma_status again for a fresh Meta reconnect link');
    expect(r.next_step).not.toContain('→ undefined');
  });
});
