// ENG-2880: a customer with one connected platform, whichever it is, counts as connected and as set up once Zoma can change ads there.
const mockRecord = jest.fn();
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn(async () => ({ userId: 'u1', email: 'u@b.co', createdAt: '2026-12-28T00:00:00.000Z', zomaAdsExperience: 'runs_ads' })), recordZomaActivationEvent: (...a: any[]) => mockRecord(...a) } }));
jest.mock('../services/stripeService', () => ({ stripeService: {} }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
import { getZomaReadiness } from '../mcp/zomaOnboarding';

const NOW = 1_800_000_000_000;
const x = { platform: 'x_ads', account_id: 'acc1', config: { account_type: 'ad_account', ad_account_id: 'acc1', access_token: 't', access_token_secret: 's', currency: 'USD' } };
const linkedin = (scopes: string[]) => ({ platform: 'linkedin_ads', account_id: '5001', config: { account_type: 'ad_account', ad_account_id: '5001', currency: 'USD', status: 'ACTIVE', access_token: 't', refresh_token: 'r', token_expires_at: NOW + 1e10, scopes } });
const events = async (account?: any, linkedInWrites = true) => {
  const deps: any = {
    getUser: async () => ({ userId: 'u1', email: 'u@b.co', zomaAdsExperience: 'runs_ads' }), listAccounts: async () => (account ? [account] : []),
    findLiveCustomerId: async () => 'cus', createCustomerForUser: async () => 'cus', resolvePaymentMethod: async () => ({ hasPaymentMethod: true, card: { brand: 'visa', last4: '4242' } }),
    createPaymentMethodSetupSession: async () => ({ url: 'u' }), buildMetaConnectUrl: async () => 'm', buildGoogleAdsConnectUrl: async () => 'g', buildXAdsConnectUrl: async () => 'x', buildLinkedInAdsConnectUrl: async () => 'l',
    googleEnabled: () => true, xAdsEnabled: () => true, linkedInAdsEnabled: () => true, linkedInWritesEnabled: () => linkedInWrites, pagesUrl: () => 'https://p', now: () => NOW, getUsage: async () => ({}),
  };
  await getZomaReadiness('u1', deps);
  return mockRecord.mock.calls.map((c) => c[1]);
};
const before = process.env.ZOMA_ACTIVATION_EVENTS_ENABLED;
beforeEach(() => { process.env.ZOMA_ACTIVATION_EVENTS_ENABLED = 'true'; mockRecord.mockReset().mockResolvedValue(true); });
afterAll(() => { if (before === undefined) delete process.env.ZOMA_ACTIVATION_EVENTS_ENABLED; else process.env.ZOMA_ACTIVATION_EVENTS_ENABLED = before; });

const RW = ['r_ads', 'r_ads_reporting', 'rw_ads'];
it.each([['X', x], ['LinkedIn', linkedin(RW)]])('only %s connected: connected and set up', async (_name, account) => {
  expect(await events(account)).toEqual(['onboarding_started', 'ad_account_connected', 'onboarding_completed']);
});
it('LinkedIn that Zoma can only read is connected, not set up', async () => {
  expect(await events(linkedin(RW), false)).toEqual(['onboarding_started', 'ad_account_connected']);
});
it('nothing connected: only started', async () => {
  expect(await events()).toEqual(['onboarding_started']);
});
