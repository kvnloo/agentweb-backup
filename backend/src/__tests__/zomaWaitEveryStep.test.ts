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
    expect(getPlan.mock.calls.filter((c) => c[1]?.mintLink !== false)).toHaveLength(1);
  });

  it('a user who never answered the ads question: the wait reads no plan, so it does not report a change', async () => {
    const getPlan = jest.fn(async () => ({ status: 'none', publish_enabled: false }));
    const getUser = jest.fn().mockResolvedValue({ userId: 'u1', zomaAdsExperience: null, email: 'a@b.co' });
    const since = await stateOf(deps({ getPlan, getUser }));
    getPlan.mockClear();
    const r: any = await runZomaTool('zoma_status', { wait: true, since }, { userId: 'u1' }, deps({ getPlan, getUser }));
    expect(r.waited.changed).toBe(false);
    expect(getPlan).not.toHaveBeenCalled();
  });

  it('a plan read that fails mid-wait is not a change', async () => {
    const failed = { status: 'none', publish_enabled: false, error: 'Could not check the Zoma plan right now.', check_failed: true };
    let reads = 0;
    const getPlan = jest.fn(async (_u: string, opts?: { mintLink?: boolean }): Promise<Record<string, unknown>> =>
      opts?.mintLink === false && ++reads > 1 ? failed : { status: 'canceled', publish_enabled: false });
    const since = await stateOf(deps({ getPlan: jest.fn(async () => ({ status: 'canceled', publish_enabled: false })) }));
    const r: any = await runZomaTool('zoma_status', { wait: true, since }, { userId: 'u1' }, deps({ getPlan }));
    expect(r.waited.changed).toBe(false);
  });

  it('a since minted while the plan could not be read does not count as a change', async () => {
    const failed = { status: 'none', publish_enabled: false, error: 'Could not check the Zoma plan right now.', check_failed: true };
    const since = await stateOf(deps({ getPlan: jest.fn(async () => failed) }));
    const d = deps({ getPlan: jest.fn(async () => ({ status: 'canceled', publish_enabled: false })) });
    const r: any = await runZomaTool('zoma_status', { wait: true, since }, { userId: 'u1' }, d);
    expect(r.waited.changed).toBe(false);
    expect((d as any).sleep).toHaveBeenCalled();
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
    const step = zomaErrorNextStep(message);
    expect(step).toContain('call zoma_status with wait=true');
    // The wait comes before the retry: in the step's own words, or by the appended line's "Before any retry".
    expect(step.indexOf('wait=true') < step.search(/retry/i) || step.includes(ZOMA_WAIT_AFTER_LINK)).toBe(true);
  });

  it('a step without its own wait gets the generic wait line appended', () => {
    expect(zomaErrorNextStep('Connect Google Ads → https://api.agentweb.pro/api/zoma/google/start?t=abc')).toContain(ZOMA_WAIT_AFTER_LINK);
  });

  it('a message without a browser link gets no wait hint', () => {
    expect(zomaErrorNextStep('Campaign 123 not found.')).not.toContain('wait=true');
    expect(zomaErrorNextStep('See https://www.facebook.com/business/help/123 for details.')).not.toContain('wait=true');
  });
});

describe("4. steps finished on Meta's side", () => {
  it("Zoma's own write gate ('No payment method on file') still routes to zoma_status, not Meta billing", () => {
    const step = zomaErrorNextStep('No payment method on file, so no change was made. Reads still work. Run zoma_status for the link to add one.');
    expect(step).toMatch(/zoma_status for the link to add a payment method/);
    expect(step).not.toContain('billing_hub');
  });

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
    // Not "the user just finished": the card on the account may be the problem.
    expect(r.summary).toMatch(/^Meta already shows a payment method on ad account act_111/);
    expect(r.summary).toMatch(/expired or declined/);
  });

  it('a Meta-side read that fails at the start (no since): no silent wait, it says so at once', async () => {
    const readMetaAccount = jest.fn().mockRejectedValueOnce(new Error('graph down')).mockResolvedValue({ funding_source: '123' });
    const d = deps({ readMetaAccount });
    const r: any = await runZomaTool('zoma_status', { wait: true, waiting_for: 'meta_payment_method', account_id: '111' }, { userId: 'u1' }, d);
    // An idle wait for metering (Opslane P2): a wait that could not start is not counted as a tool call.
    expect(r.waited).toEqual({ changed: false, seconds: 0 });
    // The account is connected, so the agent is not told its account_id is wrong (Opslane P2).
    expect(r.summary).toMatch(/^Meta did not answer a read of ad account act_111 \(it is connected\)/);
    expect(r.summary).not.toMatch(/connected account_id/);
    expect((d as any).sleep).not.toHaveBeenCalled();
    expect(readMetaAccount).toHaveBeenCalledTimes(1);
  });

  it('a failed Meta read of an account that is not connected says so, and asks for a connected account_id', async () => {
    const readMetaAccount = jest.fn().mockRejectedValue(new Error('no access'));
    const r: any = await runZomaTool('zoma_status', { wait: true, waiting_for: 'meta_payment_method', account_id: '999' }, { userId: 'u1' }, deps({ readMetaAccount }));
    expect(r.waited).toEqual({ changed: false, seconds: 0 });
    expect(r.summary).toMatch(/^Could not read ad account act_999 from Meta, and it is not one of the connected ad accounts/);
  });

  it('a numeric account_id is used only while it is a safe integer: a rounded one never names another account (Opslane P2)', async () => {
    const readSafe = jest.fn().mockResolvedValue({ funding_source: '123' });
    const ok: any = await runZomaTool('zoma_status', { wait: true, waiting_for: 'meta_payment_method', account_id: 111 }, { userId: 'u1' }, deps({ readMetaAccount: readSafe }));
    expect(readSafe).toHaveBeenCalledWith('u1', '111', expect.any(String));
    expect(ok.summary).toMatch(/act_111/);
    const readBig = jest.fn().mockResolvedValue({ funding_source: '123' });
    // eslint-disable-next-line @typescript-eslint/no-loss-of-precision
    const big: any = await runZomaTool('zoma_status', { wait: true, waiting_for: 'meta_payment_method', account_id: 120000000000000001 }, { userId: 'u1' }, deps({ readMetaAccount: readBig }));
    expect(readBig).not.toHaveBeenCalled();
    expect(big.summary).not.toMatch(/act_12000000000000/);
  });

  it('with since, a failed first Meta read is not watched, so it cannot fake a change', async () => {
    const readMetaAccount = jest.fn().mockRejectedValueOnce(new Error('graph down')).mockResolvedValue({ funding_source: '123' });
    const since = await stateOf(deps());
    const r: any = await runZomaTool('zoma_status', { wait: true, since, waiting_for: 'meta_payment_method', account_id: '111' }, { userId: 'u1' }, deps({ readMetaAccount }));
    expect(r.waited.changed).toBe(false);
    expect(readMetaAccount).toHaveBeenCalledTimes(1);
  });

  it('an account_id that is not a string or number is ignored, never a crash', async () => {
    const r: any = await runZomaTool('zoma_status', { wait: true, waiting_for: 'meta_payment_method', account_id: { toString: 1 } }, { userId: 'u1' }, deps());
    expect(r.setup_state).toMatch(/^[0-9a-f]{12}$/);
  });

  it('an unknown waiting_for or a non-numeric account is ignored (plain wait)', async () => {
    const readMetaAccount = jest.fn();
    const r: any = await runZomaTool('zoma_status', { wait: true, waiting_for: 'something', account_id: 'abc' }, { userId: 'u1' }, deps({ readMetaAccount }));
    expect(readMetaAccount).not.toHaveBeenCalled();
    expect(r.waited).toBeUndefined(); // no Meta-side step and no since: current status at once, no wait
  });
});
