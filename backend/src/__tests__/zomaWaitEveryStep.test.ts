/**
 * Every "go to the browser, then come back" step is picked up by zoma_status wait=true (Manan 2026-12-08):
 *  1. a Zoma plan / trial started in Stripe Checkout (plan state read without minting a session);
 *  2. a Meta re-grant of the catalog permissions;
 *  3. links handed out by other tools' errors tell the agent to wait;
 *  4. steps finished on Meta's side (Custom Audience Terms, ad account payment method) via waiting_for.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'zoma-wait-every-step-test-secret';

jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() } }));
jest.mock('../services/stripeService', () => ({ stripeService: {} }));
jest.mock('../services/metaConnectUrl', () => ({ buildMetaConnectUrl: jest.fn() }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: {} }));
jest.mock('../services/journeyTracking', () => ({ aliasJourney: jest.fn(), anonymousSetupId: (id: string) => id, trackJourney: jest.fn() }));
jest.mock('../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), noteSignup: jest.fn(), zomaMilestone: jest.fn() }));

import { runZomaTool, type ZomaOnboardingDeps } from '../mcp/zomaOnboarding';
import { ZOMA_WAIT_AFTER_LINK, zomaErrorNextStep, zomaNextStep } from '../mcp/zomaNextStep';
import { metaCatalogReconnectMessage } from '../mcp/zomaCatalogAccess';

const NOW = 1_800_000_000_000;
const CONNECT = 'https://www.facebook.com/v25.0/dialog/oauth?auth_type=rerequest&state=s';
const metaAccount = (granted: string[] = ['ads_management']) => ({
  platform: 'meta',
  account_id: 'act_111',
  account_name: 'Shop',
  config: {
    account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', currency: 'USD', granted_scopes: granted,
    has_meta_pages: true, meta_page_count: 1, accessible_page_ids: ['1'],
  },
});

function deps(over: Record<string, unknown> = {}) {
  return {
    getUser: jest.fn().mockResolvedValue({ userId: 'u1', zomaAdsExperience: 'runs_ads', email: 'a@b.co' }),
    listAccounts: jest.fn().mockResolvedValue([metaAccount()]),
    findLiveCustomerId: jest.fn(),
    createCustomerForUser: jest.fn(),
    resolvePaymentMethod: jest.fn().mockResolvedValue({ hasPaymentMethod: true }),
    createPaymentMethodSetupSession: jest.fn(),
    buildMetaConnectUrl: jest.fn().mockResolvedValue(CONNECT),
    googleEnabled: () => false,
    xAdsEnabled: () => false,
    linkedInAdsEnabled: () => false,
    pagesUrl: () => 'https://api.agentweb.pro',
    now: () => NOW,
    getUsage: jest.fn(),
    sleep: jest.fn(async () => undefined),
    ...over,
  } as unknown as ZomaOnboardingDeps & Record<string, jest.Mock>;
}

/** The setup_state the agent saw when it handed out the link (same deps shape, nothing changed yet). */
const stateOf = async (d: ZomaOnboardingDeps) => ((await runZomaTool('zoma_status', {}, { userId: 'u1' }, d)) as any).setup_state as string;

describe('1. a plan started in Stripe Checkout', () => {
  it('is picked up, and waiting never creates a Checkout session', async () => {
    let calls = 0;
    const getPlan = jest.fn(async (_u: string, opts?: { mintLink?: boolean }) => {
      calls += 1;
      if (opts?.mintLink === false) {
        return calls <= 3 ? { status: 'none', publish_enabled: false } : { status: 'trialing', publish_enabled: true };
      }
      return { status: 'none', publish_enabled: false, link: 'https://api.agentweb.pro/api/zoma/billing/checkout/x' };
    });
    const since = await stateOf(deps({ getPlan: jest.fn(async () => ({ status: 'none', publish_enabled: false })) }));
    const d = deps({ getPlan });
    const r: any = await runZomaTool('zoma_status', { wait: true, since }, { userId: 'u1' }, d);
    expect(r.waited.changed).toBe(true);
    // Every poll read the plan with mintLink false; only the final status read could mint.
    const pollCalls = getPlan.mock.calls.filter((c) => c[1]?.mintLink === false);
    expect(pollCalls.length).toBeGreaterThanOrEqual(3);
  });

  it('with no open plan step, the plan is read once, not on every poll', async () => {
    const getPlan = jest.fn(async () => ({ status: 'active', publish_enabled: true }));
    const since = await stateOf(deps({ getPlan }));
    getPlan.mockClear();
    const d = deps({ getPlan });
    await runZomaTool('zoma_status', { wait: true, since }, { userId: 'u1' }, d);
    // first wait read + final status read only
    expect(getPlan).toHaveBeenCalledTimes(2);
  });
});

describe('2. a Meta re-grant of the catalog permissions', () => {
  it('is picked up (catalog_access appears)', async () => {
    let reads = 0;
    const listAccounts = jest.fn(async () => {
      reads += 1;
      return [reads > 2 ? metaAccount(['ads_management', 'business_management', 'catalog_management']) : metaAccount()];
    });
    const since = await stateOf(deps());
    const r: any = await runZomaTool('zoma_status', { wait: true, since }, { userId: 'u1' }, deps({ listAccounts }));
    expect(r.waited.changed).toBe(true);
    expect(r.meta.accounts[0].catalog_access).toBe('granted');
  });
});

describe('3. links handed out by other tools tell the agent to wait', () => {
  it.each([
    ['catalog reconnect', metaCatalogReconnectMessage(CONNECT)],
    ['Meta reconnect in a write refusal', `Reconnect Meta with this one-click link → ${CONNECT}`],
    ['a Zoma setup page', 'Connect Google Ads → https://api.agentweb.pro/api/zoma/google/start?t=abc'],
  ])('%s', (_label, message) => {
    expect(zomaErrorNextStep(message)).toContain(ZOMA_WAIT_AFTER_LINK);
  });

  it('a message without a browser link gets no wait hint', () => {
    expect(zomaErrorNextStep('Campaign 123 not found.')).not.toContain('wait=true');
    expect(zomaErrorNextStep('See https://www.facebook.com/business/help/123 for details.')).not.toContain('wait=true');
  });
});

describe("4. steps finished on Meta's side", () => {
  it("Meta's 'No Payment Method' points at Meta billing (not the Zoma plan) and the Meta-side wait", () => {
    const step = zomaErrorNextStep('Invalid parameter — No Payment Method: Update payment method: Visit the Billing and payment center to add a valid payment method.');
    expect(step).toMatch(/Meta's billing, not the Zoma plan/);
    expect(step).toContain('https://business.facebook.com/billing_hub/payment_settings');
    expect(step).toContain('waiting_for=meta_payment_method');
    expect(step).not.toMatch(/zoma_status for the link to add a payment method/);
  });

  it('TERMS_NOT_ACCEPTED points at terms_url and the Meta-side wait', () => {
    const step = zomaNextStep('zoma_audiences_write', {}, { success: false, status: 'TERMS_NOT_ACCEPTED', terms_url: 'https://business.facebook.com/ads/manage/customaudiences/tos/?act=111', message: 'x' });
    expect(step).toContain('waiting_for=meta_custom_audience_terms');
  });

  it('waiting_for=meta_payment_method returns when Meta has the payment method', async () => {
    let n = 0;
    const readMetaAccount = jest.fn(async () => (++n > 2 ? { funding_source: '123' } : {}));
    const r: any = await runZomaTool('zoma_status', { wait: true, waiting_for: 'meta_payment_method', account_id: 'act_111' }, { userId: 'u1' }, deps({ readMetaAccount }));
    expect(r.waited.changed).toBe(true);
    expect(readMetaAccount).toHaveBeenCalledWith('u1', '111', 'funding_source');
  });

  it('waiting_for=meta_custom_audience_terms returns when the terms are accepted', async () => {
    let n = 0;
    const readMetaAccount = jest.fn(async () => (++n > 1 ? { tos_accepted: { custom_audience_tos: 1 } } : { tos_accepted: {} }));
    const r: any = await runZomaTool('zoma_status', { wait: true, waiting_for: 'meta_custom_audience_terms', account_id: '111' }, { userId: 'u1' }, deps({ readMetaAccount }));
    expect(r.waited.changed).toBe(true);
  });

  it('a Meta-side step already done when the wait starts returns at once (no since needed)', async () => {
    const readMetaAccount = jest.fn(async () => ({ funding_source: '123' }));
    const d = deps({ readMetaAccount });
    const r: any = await runZomaTool('zoma_status', { wait: true, waiting_for: 'meta_payment_method', account_id: '111' }, { userId: 'u1' }, d);
    expect(r.waited).toEqual({ changed: true, seconds: 0 });
    expect((d as any).sleep).not.toHaveBeenCalled();
  });

  it('a Meta-side read that fails at the start is not watched, so it cannot fake a change', async () => {
    const readMetaAccount = jest.fn().mockRejectedValueOnce(new Error('graph down')).mockResolvedValue({ funding_source: '123' });
    const r: any = await runZomaTool('zoma_status', { wait: true, waiting_for: 'meta_payment_method', account_id: '111' }, { userId: 'u1' }, deps({ readMetaAccount }));
    expect(r.waited.changed).toBe(false);
    expect(readMetaAccount).toHaveBeenCalledTimes(1);
  });

  it('an unknown waiting_for or a non-numeric account is ignored (plain wait)', async () => {
    const readMetaAccount = jest.fn();
    const r: any = await runZomaTool('zoma_status', { wait: true, waiting_for: 'something', account_id: 'abc' }, { userId: 'u1' }, deps({ readMetaAccount }));
    expect(readMetaAccount).not.toHaveBeenCalled();
    expect(r.waited).toBeUndefined(); // no Meta-side step and no since: current status at once, no wait
  });
});
