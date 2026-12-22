/**
 * ChatGPT apps directory: billing text for a caller whose OAuth client was registered from ChatGPT
 * names no price, offers no trial, carries no checkout or Stripe link, promotes no upgrade and points at
 * zomamcp.com/pricing (OpenAI plugin guidelines §5.1). Claude's directory rules do not forbid this, so a
 * Claude caller, like every other caller (Cursor, Codex, Databricks, aw_ keys, Zoma device tokens,
 * unknown OAuth clients), keeps today's text and links exactly.
 */
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn(), getClient: jest.fn() } }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn(), getUsersByIds: jest.fn() } }));
jest.mock('../services/stripeService', () => ({ stripeService: {} }));
jest.mock('../services/metaConnectUrl', () => ({ buildMetaConnectUrl: jest.fn() }));

import type Stripe from 'stripe';
import { directoryClientOf, directoryClientOfRedirectUri } from '../mcp/zomaDirectoryClients';
import { authenticateMetaToolkitCaller, handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import { runZomaTool, type ZomaOnboardingDeps } from '../mcp/zomaOnboarding';
import { zomaErrorNextStep } from '../mcp/zomaNextStep';
import {
  assertZomaPublishAllowed,
  DIRECTORY_PAYMENT_FAILED_MESSAGE,
  DIRECTORY_PLAN_NEEDED_MESSAGE,
  formatZomaBillingUsage,
  formatZomaPlanLine,
  getZomaBillingConfig,
  getZomaPlanSummary,
  paywallMessage,
  resetZomaBillingCacheForTests,
  zomaBillingUsageFor,
  type ZomaBillingDeps,
  type ZomaBillingUsage,
  type ZomaPlanSummary,
} from '../mcp/zomaBilling';

const NOW = Date.parse('2026-11-16T12:00:00Z');
const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const ENABLED_ENV = {
  ZOMA_BILLING_ENABLED: 'true',
  ZOMA_STRIPE_PLAN_PRICE_ID: 'price_plan',
  ZOMA_STRIPE_OVERAGE_PRICE_ID: 'price_overage',
  ZOMA_STRIPE_TRIAL_FEE_PRICE_ID: 'price_fee',
  ZOMA_BILLING_PORTAL_URL: 'https://billing.stripe.com/p/login/test_portal',
} as NodeJS.ProcessEnv;
const CFG = getZomaBillingConfig(ENABLED_ENV);

const CLAUDE_URI = 'https://claude.ai/api/mcp/auth_callback';
const CHATGPT_URI = 'https://chatgpt.com/connector/oauth/cb_8f2a1c';
const CURSOR_URI = 'cursor://anysphere.cursor-mcp/oauth/callback';
const DATABRICKS_URI = 'https://dbc-123.cloud.databricks.com/login/oauth/http.html';

/** Anything a directory caller must never see: a price, a trial offer, a checkout / Stripe link, an upgrade prompt. */
const SELLING = /\$\s?\d|¢|\d+-day trial|checkout|stripe\.com|billing\/checkout|upgrade|\/month|per call/i;

function sub(over: Partial<Stripe.Subscription> & Record<string, any> = {}): Stripe.Subscription {
  return {
    id: 'sub_1', status: 'trialing', created: sec('2026-11-10T00:00:00Z'),
    trial_start: sec('2026-11-10T00:00:00Z'), trial_end: sec('2026-11-17T00:00:00Z'),
    latest_invoice: { id: 'in_fee', status: 'paid' },
    cancel_at_period_end: false, metadata: { product: 'zoma_plan', userId: 'u1' },
    items: { data: [{ current_period_start: sec('2026-11-10T00:00:00Z'), current_period_end: sec('2026-11-17T00:00:00Z') }] },
    ...over,
  } as any;
}

function billingDeps(over: Partial<ZomaBillingDeps> = {}): ZomaBillingDeps & Record<string, jest.Mock> {
  return {
    config: () => CFG,
    getUser: jest.fn().mockResolvedValue({ userId: 'u1', email: 'u1@example.com' }),
    findCustomerId: jest.fn().mockResolvedValue(null),
    createCustomer: jest.fn().mockResolvedValue('cus_new'),
    listSubscriptions: jest.fn().mockResolvedValue([]),
    createCheckoutSession: jest.fn().mockResolvedValue({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' }),
    retrieveCheckoutSession: jest.fn(),
    findOpenCheckoutSession: jest.fn().mockResolvedValue(null),
    sendMeterEvent: jest.fn(),
    searchTrialingSubscriptions: jest.fn().mockResolvedValue([]),
    setSubscriptionMetadata: jest.fn(),
    sendEmail: jest.fn(),
    getUsage: jest.fn(),
    getAdsSummary: jest.fn(),
    recordFunnel: jest.fn().mockResolvedValue(true),
    backendUrl: () => 'https://api.example.com',
    now: () => NOW,
    ...over,
  } as any;
}

const CHECKOUT_LINK = 'https://api.example.com/api/zoma/billing/checkout/cs_test_1';

beforeEach(() => resetZomaBillingCacheForTests());

describe('directory client detection from registered redirect URIs', () => {
  it.each([
    [CLAUDE_URI, 'claude'],
    ['https://claude.com/api/mcp/auth_callback', 'claude'],
    ['https://CLAUDE.ai/api/mcp/auth_callback/', 'claude'],
    [CHATGPT_URI, 'chatgpt'],
    ['https://chatgpt.com/connector_platform_oauth_redirect', 'chatgpt'],
  ])('%s → %s', (uri, client) => {
    expect(directoryClientOfRedirectUri(uri)).toBe(client);
    expect(directoryClientOf([CURSOR_URI, uri])).toBe(client);
  });

  it.each([
    'http://claude.ai/api/mcp/auth_callback', // not https
    'https://claude.ai:8443/api/mcp/auth_callback', // explicit port
    'https://claude.ai.evil.example/api/mcp/auth_callback', // lookalike host
    'https://evil.claude.ai/api/mcp/auth_callback', // subdomain
    'https://claude.ai/api/mcp/auth_callback/extra',
    'http://localhost:3118/callback', // Claude Code loopback: says nothing about the app
    'https://chatgpt.com/connector/oauth/', // no callback id
    'https://chatgpt.com/connector/oauth/a/b',
    'https://chatgpt.com/aip/g-123/oauth/callback', // GPT Actions, not the apps directory
    'https://chat.openai.com/connector_platform_oauth_redirect',
    CURSOR_URI,
    DATABRICKS_URI,
    'not a url',
  ])('%s → undefined', (uri) => {
    expect(directoryClientOfRedirectUri(uri)).toBeUndefined();
  });

  it('no client, an empty list or non-strings → undefined', () => {
    expect(directoryClientOf(null)).toBeUndefined();
    expect(directoryClientOf(undefined)).toBeUndefined();
    expect(directoryClientOf([])).toBeUndefined();
    expect(directoryClientOf([42 as any, null as any])).toBeUndefined();
  });
});

describe('the gateway tags the OAuth caller from its client', () => {
  const deps = (redirectUris: string[] | null): MetaToolkitGatewayDeps => ({
    validateApiKey: jest.fn(),
    validateOAuthToken: jest.fn().mockResolvedValue({ userId: 'u1', clientId: 'client_1' }),
    getOAuthClientRedirectUris: jest.fn().mockResolvedValue(redirectUris),
    listAccounts: jest.fn(),
    execute: jest.fn(),
    recordUsage: jest.fn(),
    now: () => NOW,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) as any },
  });

  it.each([
    [[CLAUDE_URI], 'claude'],
    [[CHATGPT_URI], 'chatgpt'],
  ])('%j → directoryClient %s', async (uris, client) => {
    const caller = await authenticateMetaToolkitCaller('Bearer tok', deps(uris));
    expect(caller).toEqual({ userId: 'u1', authMethod: 'oauth', clientId: 'client_1', databricksOrigin: false, directoryClient: client });
  });

  it.each([[[CURSOR_URI]], [[DATABRICKS_URI]], [null], [[]]])('%j → no directoryClient (today\'s behaviour)', async (uris) => {
    const caller = await authenticateMetaToolkitCaller('Bearer tok', deps(uris));
    expect(caller).not.toHaveProperty('directoryClient');
    expect(caller.databricksOrigin).toBe(uris?.[0] === DATABRICKS_URI);
  });

  it('passes the directory client to the paywall; other callers get the unchanged context', async () => {
    const run = async (uris: string[]) => {
      const assertPublishAllowed = jest.fn().mockResolvedValue(undefined);
      const d = {
        ...deps(uris),
        listAccounts: jest.fn().mockResolvedValue([{
          platform: 'meta', account_id: 'act_111', account_name: 'Shop',
          config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_management'] },
        }]),
        assertPublishAllowed,
        executeWrite: jest.fn().mockResolvedValue({ status: 'PREVIEW', preview_token: 'p' }),
        recordWrite: jest.fn(),
        reportBillableCall: jest.fn().mockResolvedValue(undefined),
      } as MetaToolkitGatewayDeps;
      await handleMetaToolkitCall({
        authorization: 'Bearer tok',
        toolName: 'call_meta_marketing_api',
        args: { action: 'UPDATE', entity_type: 'CAMPAIGN', object_id: '120', params: { status: 'ACTIVE' } },
      }, d).catch(() => undefined);
      return assertPublishAllowed.mock.calls[0]?.[1];
    };
    expect(await run([CLAUDE_URI])).toEqual(expect.objectContaining({ platform: 'meta', directoryClient: 'claude' }));
    const cursor = await run([CURSOR_URI]);
    expect(cursor).toEqual(expect.objectContaining({ platform: 'meta' }));
    expect(cursor).not.toHaveProperty('directoryClient');
  });
});

describe('the publish paywall', () => {
  it('chatgpt: neutral refusal pointing at the pricing page, no checkout session, no price or link', async () => {
    const directoryClient = 'chatgpt';
    const d = billingDeps();
    const err: any = await assertZomaPublishAllowed('u1', { platform: 'meta', directoryClient }, d).catch((e) => e);
    expect(err.message).toBe(
      "This change needs an active Zoma plan. Nothing was changed. You can see Zoma's plans at https://zomamcp.com/pricing.",
    );
    expect(err.message).toBe(DIRECTORY_PLAN_NEEDED_MESSAGE);
    expect(err.message).not.toMatch(SELLING);
    expect(err.link).toBeUndefined();
    expect(d.createCheckoutSession).not.toHaveBeenCalled();
    expect(d.createCustomer).not.toHaveBeenCalled();
    expect(d.recordFunnel).toHaveBeenCalledWith(expect.objectContaining({ step: 'paywall_shown', dimensions: expect.objectContaining({ directoryClient }) }));
  });

  it.each([['claude', { directoryClient: 'claude' as const }], ['every other caller', {}]])('%s: unchanged trial offer and checkout link', async (_name, audience) => {
    const d = billingDeps();
    const err: any = await assertZomaPublishAllowed('u1', { platform: 'meta', ...audience }, d).catch((e) => e);
    expect(err.message).toBe(paywallMessage(CFG, CHECKOUT_LINK, false));
    expect(err.message).toContain('Start it with a $1 7-day trial → https://api.example.com/api/zoma/billing/checkout/cs_test_1');
    expect(err.link).toBe(CHECKOUT_LINK);
  });

  it('a failed plan payment: no billing-portal link for a directory caller; unchanged for others', async () => {
    const failed = () => billingDeps({ findCustomerId: jest.fn().mockResolvedValue('cus_1'), listSubscriptions: jest.fn().mockResolvedValue([sub({ status: 'past_due' })]) });
    const dir: any = await assertZomaPublishAllowed('u1', { platform: 'meta', directoryClient: 'chatgpt' }, failed()).catch((e) => e);
    expect(dir.message).toBe(DIRECTORY_PAYMENT_FAILED_MESSAGE);
    expect(dir.message).not.toMatch(/https?:\/\//);
    const other: any = await assertZomaPublishAllowed('u1', { platform: 'meta' }, failed()).catch((e) => e);
    expect(other.message).toContain('→ https://billing.stripe.com/p/login/test_portal');
  });

  it('the refusal next step says not to retry until the plan is active', () => {
    expect(zomaErrorNextStep(DIRECTORY_PLAN_NEEDED_MESSAGE)).toBe(
      'This change needs an active Zoma plan, which is managed outside this chat. Do not retry it until the user says the plan is active.',
    );
    // Today's paywall text keeps its next step.
    expect(zomaErrorNextStep(paywallMessage(CFG, CHECKOUT_LINK))).not.toContain('managed outside this chat');
  });
});

describe('zoma_status plan line', () => {
  it('a ChatGPT caller with no plan: no checkout session, no link, no price', async () => {
    const d = billingDeps();
    const plan = (await getZomaPlanSummary('u1', d, { directoryClient: 'chatgpt' }))!;
    expect(plan.link).toBeUndefined();
    expect(d.createCheckoutSession).not.toHaveBeenCalled();
    const line = formatZomaPlanLine(plan, CFG, { directoryClient: 'chatgpt' });
    expect(line).toBe("  [ ] Zoma plan (needed only to make ads live): not active. You can see Zoma's plans at https://zomamcp.com/pricing.");
    expect(line).not.toMatch(SELLING);
  });

  it('a failed plan payment: the zoma_status plan line has no billing-portal link for a directory caller; unchanged for others', async () => {
    const failed = () => billingDeps({ findCustomerId: jest.fn().mockResolvedValue('cus_1'), listSubscriptions: jest.fn().mockResolvedValue([sub({ status: 'past_due' })]) });
    const dir = (await getZomaPlanSummary('u1', failed(), { directoryClient: 'chatgpt' }))!;
    expect(dir.error).toBe(DIRECTORY_PAYMENT_FAILED_MESSAGE);
    expect(formatZomaPlanLine(dir, CFG, { directoryClient: 'chatgpt' })).not.toMatch(/https?:\/\//);
    const claude = (await getZomaPlanSummary('u1', failed(), { directoryClient: 'claude' }))!;
    expect(claude.error).toContain('→ https://billing.stripe.com/p/login/test_portal');
    const other = (await getZomaPlanSummary('u1', failed()))!;
    expect(other.error).toContain('→ https://billing.stripe.com/p/login/test_portal');
  });

  it.each([['claude', { directoryClient: 'claude' as const }], ['every other caller', {}]])('%s with no plan: unchanged trial line with the checkout link', async (_name, audience) => {
    const plan = (await getZomaPlanSummary('u1', billingDeps(), audience))!;
    expect(plan.link).toBe(CHECKOUT_LINK);
    expect(formatZomaPlanLine(plan, CFG, audience)).toBe(
      `  [ ] Zoma plan (only needed to make ads live; reads and drafts are free until you start it): $1 7-day trial → ${CHECKOUT_LINK}`,
    );
  });

  const states: Array<[string, ZomaPlanSummary, string, string]> = [
    ['trialing', { status: 'trialing', publish_enabled: true, trial_ends_at: '2026-11-17T00:00:00.000Z' },
      '  [x] Zoma plan: trial until 2026-11-17', '  [x] Zoma plan: trial until 2026-11-17, then $50/month'],
    ['active', { status: 'active', publish_enabled: true },
      '  [x] Zoma plan: active', '  [x] Zoma plan: active ($50/month, 5,000 calls included)'],
    ['active, cancelled', { status: 'active', publish_enabled: true, cancels_at_period_end: true, period: { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' } },
      '  [x] Zoma plan: active until 2026-12-01, cancelled, it will not renew', '  [x] Zoma plan: active until 2026-12-01, cancelled, it will not renew'],
    ['returning, no plan', { status: 'canceled', publish_enabled: false, returning: true, link: CHECKOUT_LINK },
      "  [ ] Zoma plan (needed only to make ads live): not active. You can see Zoma's plans at https://zomamcp.com/pricing.",
      `  [ ] Zoma plan (needed to make ads live): $50/month → ${CHECKOUT_LINK}`],
  ];
  it.each(states)('%s: directory wording has no price; other callers unchanged', (_name, plan, directory, others) => {
    expect(formatZomaPlanLine(plan, CFG, { directoryClient: 'chatgpt' })).toBe(directory);
    expect(formatZomaPlanLine(plan, CFG, { directoryClient: 'chatgpt' })).not.toMatch(SELLING);
    expect(formatZomaPlanLine(plan, CFG)).toBe(others);
    expect(formatZomaPlanLine(plan, CFG, { directoryClient: 'claude' })).toBe(others);
  });

  it('runZomaTool zoma_status for a ChatGPT caller: the whole result (text and JSON) has no price or checkout link', async () => {
    const bd = billingDeps();
    const onboarding = {
      getUser: jest.fn().mockResolvedValue({ userId: 'u1', zomaAdsExperience: 'runs_ads', email: 'a@b.co' }),
      listAccounts: jest.fn().mockResolvedValue([{
        platform: 'meta', account_id: 'act_111', account_name: 'Shop',
        config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', currency: 'USD', granted_scopes: ['ads_management'] },
      }]),
      findLiveCustomerId: jest.fn(),
      createCustomerForUser: jest.fn(),
      resolvePaymentMethod: jest.fn(),
      createPaymentMethodSetupSession: jest.fn(),
      buildMetaConnectUrl: jest.fn().mockResolvedValue('https://facebook.example/connect'),
      googleEnabled: () => false,
      xAdsEnabled: () => false,
      linkedInAdsEnabled: () => false,
      pagesUrl: () => 'https://api.agentweb.pro',
      now: () => NOW,
      getUsage: jest.fn(),
      getPlan: (userId: string, audience?: any) => getZomaPlanSummary(userId, bd, audience),
    } as unknown as ZomaOnboardingDeps;
    const saved = process.env.ZOMA_BILLING_ENABLED;
    process.env.ZOMA_BILLING_ENABLED = 'true';
    try {
      const dir: any = await runZomaTool('zoma_status', {}, { userId: 'u1', directoryClient: 'chatgpt' }, onboarding);
      expect(dir.summary).toContain('Zoma plan (needed only to make ads live): not active');
      expect(JSON.stringify(dir)).not.toMatch(SELLING);
      expect(bd.createCheckoutSession).not.toHaveBeenCalled();

      for (const audience of [{ directoryClient: 'claude' as const }, {}]) {
        const other: any = await runZomaTool('zoma_status', {}, { userId: 'u1', ...audience }, onboarding);
        expect(other.summary).toContain(`$1 7-day trial → ${CHECKOUT_LINK}`);
        expect(other.plan.link).toBe(CHECKOUT_LINK);
      }
    } finally {
      if (saved === undefined) delete process.env.ZOMA_BILLING_ENABLED;
      else process.env.ZOMA_BILLING_ENABLED = saved;
    }
  });
});

describe('zoma_usage billing block', () => {
  const billing: ZomaBillingUsage = {
    plan: 'active', period: { start: '2026-11-10T00:00:00.000Z', end: '2026-12-10T00:00:00.000Z' },
    included: 5000, used: 5250, overage: 250, overage_cents: 250, overage_cents_per_call: 1, plan_price_cents: 5000,
  };
  const usage = { start: '2026-11-01T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z', toolCalls: 5250, writes: { total: 0, confirmed: 0, mismatch: 0, unconfirmed: 0 }, recentWrites: [] };

  it('a directory caller: calls and period, no prices in the text or the JSON', async () => {
    expect(formatZomaBillingUsage(billing, { directoryClient: 'chatgpt' })).toEqual([
      'Zoma plan: active',
      '  Billing period: 2026-11-10 → 2026-12-10',
      '  Successful calls: 5,250 of 5,000 included',
      '  Calls over the included amount: 250',
    ]);
    expect(formatZomaBillingUsage({ ...billing, plan: 'none' }, { directoryClient: 'chatgpt' })[0]).toBe('Zoma plan: not active');
    const res: any = await runZomaTool('zoma_usage', {}, { userId: 'u1', directoryClient: 'chatgpt' }, {
      getUsage: jest.fn().mockResolvedValue(usage), getBillingUsage: async () => billing, now: () => NOW,
    } as any);
    expect(res.billing).toEqual({ plan: 'active', period: billing.period, included: 5000, used: 5250, overage: 250 });
    expect(JSON.stringify(res)).not.toMatch(SELLING);
  });

  it('a Claude caller and every other caller: unchanged', async () => {
    expect(zomaBillingUsageFor(billing)).toBe(billing);
    expect(zomaBillingUsageFor(billing, { directoryClient: 'claude' })).toBe(billing);
    expect(formatZomaBillingUsage(billing, { directoryClient: 'claude' })).toContain('  Overage: 250 calls × 1¢ = $2.50');
    expect(formatZomaBillingUsage(billing)).toContain('  Overage: 250 calls × 1¢ = $2.50');
    expect(formatZomaBillingUsage({ ...billing, plan: 'none' })[0]).toBe('Zoma plan: not started (reads and drafts are free)');
    const res: any = await runZomaTool('zoma_usage', {}, { userId: 'u1' }, {
      getUsage: jest.fn().mockResolvedValue(usage), getBillingUsage: async () => billing, now: () => NOW,
    } as any);
    expect(res.billing).toEqual(billing);
    expect(res.summary).toContain('Overage: 250 calls × 1¢ = $2.50');
  });
});
