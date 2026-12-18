/**
 * ENG-3453 — zomaBilling.ts boundary and failure contract.
 *
 * eng3130.zomaBilling.test.ts covers the plan's main paths. This file covers the edges: malformed
 * config and requests, the included-calls boundary, a missing subscription record, and what each
 * operation does when a Stripe or billing dependency fails. Every dependency is a jest mock; nothing
 * here opens a Stripe client, a database client or a socket.
 *
 * "Billing state" below means the writes this module can make: a Stripe customer, a Checkout
 * session, subscription metadata, a meter event and a funnel row.
 */
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn(), getUsersByIds: jest.fn() } }));

import type Stripe from 'stripe';
import type { ZomaReferralWebhookHandler } from '../services/zomaReferralWebhook';
import { ZomaNotReadyError } from '../mcp/zomaErrors';
import {
  assertZomaPublishAllowed,
  calendarMonth,
  computeZomaUsageBill,
  createZomaTrialCheckoutLink,
  DIRECTORY_PAYMENT_FAILED_MESSAGE,
  DIRECTORY_PLAN_NEEDED_MESSAGE,
  dollars,
  getZomaBillingConfig,
  getZomaBillingUsage,
  getZomaPlanState,
  handleZomaBillingWebhookEvent,
  isBillableResult,
  isZomaPlanObject,
  isZomaPublishWrite,
  missingZomaBillingConfig,
  openZomaCheckout,
  PAYMENT_PENDING_MESSAGE,
  planAllowsPublish,
  planPaymentFailed,
  planPaymentPending,
  planStateFromSubscriptions,
  recordZomaCheckoutCanceled,
  reportZomaBillableCall,
  resetZomaBillingCacheForTests,
  trialReminderDue,
  TRIAL_REMINDER_METADATA_KEY,
  usagePeriod,
  zomaBillingUsageFor,
  zomaCheckoutCancelUrl,
  ZomaPaywallError,
  type ZomaBillingDeps,
  type ZomaBillingUsage,
  type ZomaPlanState,
} from '../mcp/zomaBilling';

// After the open tester window and the early-signup free period, so neither can open the paywall.
const NOW = Date.parse('2027-02-10T12:00:00Z');
const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const SECRET = 'test-secret';

const ENABLED_ENV = {
  ZOMA_BILLING_ENABLED: 'true',
  ZOMA_STRIPE_PLAN_PRICE_ID: 'price_plan',
  ZOMA_STRIPE_OVERAGE_PRICE_ID: 'price_overage',
  ZOMA_STRIPE_TRIAL_FEE_PRICE_ID: 'price_fee',
} as NodeJS.ProcessEnv;

function sub(over: Record<string, any> = {}): Stripe.Subscription {
  return {
    id: 'sub_1', status: 'active', created: sec('2027-02-01T00:00:00Z'),
    trial_start: null, trial_end: null,
    latest_invoice: { id: 'in_1', status: 'paid' },
    cancel_at_period_end: false, metadata: { product: 'zoma_plan', userId: 'u1' },
    items: { data: [{ current_period_start: sec('2027-02-01T00:00:00Z'), current_period_end: sec('2027-03-01T00:00:00Z') }] },
    ...over,
  } as any;
}

const usage = (toolCalls: number) => ({ start: '', end: '', toolCalls, writes: { total: 0, confirmed: 0, mismatch: 0, unconfirmed: 0 }, recentWrites: [] });

function billingDeps(over: Partial<ZomaBillingDeps> = {}, env: NodeJS.ProcessEnv = ENABLED_ENV): ZomaBillingDeps {
  return {
    config: () => getZomaBillingConfig(env),
    getUser: jest.fn().mockResolvedValue({ userId: 'u1', email: 'u1@example.com' }),
    findCustomerId: jest.fn().mockResolvedValue(null),
    createCustomer: jest.fn().mockResolvedValue('cus_new'),
    listSubscriptions: jest.fn().mockResolvedValue([]),
    createCheckoutSession: jest.fn().mockResolvedValue({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' }),
    retrieveCheckoutSession: jest.fn().mockResolvedValue(null),
    findOpenCheckoutSession: jest.fn().mockResolvedValue(null),
    sendMeterEvent: jest.fn().mockResolvedValue(undefined),
    searchTrialingSubscriptions: jest.fn().mockResolvedValue([]),
    setSubscriptionMetadata: jest.fn().mockResolvedValue(undefined),
    sendEmail: jest.fn().mockResolvedValue('sent'),
    getUsage: jest.fn().mockResolvedValue(usage(0)),
    getAdsSummary: jest.fn().mockResolvedValue(undefined),
    recordFunnel: jest.fn().mockResolvedValue(true),
    backendUrl: () => 'https://api.example.com',
    now: () => NOW,
    ...over,
  };
}

/** A user with one Zoma subscription in the given state. */
const withPlan = (over: Record<string, any>, more: Partial<ZomaBillingDeps> = {}) =>
  billingDeps({ findCustomerId: jest.fn().mockResolvedValue('cus_1'), listSubscriptions: jest.fn().mockResolvedValue([sub(over)]), ...more });

/** The Stripe writes a refusal must not make. */
function expectNoStripeWrites(d: ZomaBillingDeps) {
  expect(d.createCustomer).not.toHaveBeenCalled();
  expect(d.createCheckoutSession).not.toHaveBeenCalled();
  expect(d.setSubscriptionMetadata).not.toHaveBeenCalled();
  expect(d.sendMeterEvent).not.toHaveBeenCalled();
}

const referralFake = (): jest.Mocked<ZomaReferralWebhookHandler> => ({
  onInvoicePaid: jest.fn().mockResolvedValue(undefined),
  onCreditNoteCreated: jest.fn().mockResolvedValue(undefined),
  onCreditNoteVoided: jest.fn().mockResolvedValue(undefined),
});

let errorLog: jest.SpyInstance;
beforeEach(() => {
  resetZomaBillingCacheForTests();
  errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => errorLog.mockRestore());

// ---------------------------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------------------------

describe('config: malformed env falls back to the plan defaults', () => {
  it.each(['TRUE', 'True', '1', 'yes', ' true', 'true ', ''])('ZOMA_BILLING_ENABLED=%p leaves billing off', (value) => {
    expect(getZomaBillingConfig({ ZOMA_BILLING_ENABLED: value }).enabled).toBe(false);
  });

  it.each(['-1', 'abc', '', '   ', 'NaN', 'Infinity', '1e999'])('a plan number of %p is ignored', (raw) => {
    const cfg = getZomaBillingConfig({
      ZOMA_PLAN_INCLUDED_CALLS: raw, ZOMA_PLAN_OVERAGE_CENTS_PER_CALL: raw, ZOMA_PLAN_PRICE_CENTS: raw,
      ZOMA_TRIAL_FEE_CENTS: raw, ZOMA_TRIAL_DAYS: raw, ZOMA_TRIAL_REMINDER_DAY: raw,
    });
    expect(cfg).toMatchObject({ includedCalls: 5000, overageCentsPerCall: 1, planCents: 5000, trialFeeCents: 100, trialDays: 7, reminderDay: 3 });
  });

  it('zero is a valid plan number, except trial days, which never go below one', () => {
    const cfg = getZomaBillingConfig({ ZOMA_PLAN_INCLUDED_CALLS: '0', ZOMA_PLAN_OVERAGE_CENTS_PER_CALL: '0', ZOMA_TRIAL_DAYS: '0' });
    expect(cfg).toMatchObject({ includedCalls: 0, overageCentsPerCall: 0, trialDays: 1 });
  });

  it('ids and urls are trimmed, and a blank one counts as unset', () => {
    const cfg = getZomaBillingConfig({
      ZOMA_STRIPE_PLAN_PRICE_ID: '  price_plan  ', ZOMA_STRIPE_OVERAGE_PRICE_ID: '   ', ZOMA_STRIPE_TRIAL_FEE_PRICE_ID: '',
      ZOMA_STRIPE_METER_EVENT_NAME: '  ', ZOMA_BILLING_PORTAL_URL: ' ',
    });
    expect(cfg.planPriceId).toBe('price_plan');
    expect(cfg.overagePriceId).toBeUndefined();
    expect(cfg.trialFeePriceId).toBeUndefined();
    expect(cfg.meterEventName).toBe('zoma_tool_call');
    expect(cfg.billingPortalUrl).toBeUndefined();
    expect(missingZomaBillingConfig(cfg)).toEqual(['ZOMA_STRIPE_OVERAGE_PRICE_ID', 'ZOMA_STRIPE_TRIAL_FEE_PRICE_ID']);
  });

  it('a complete config has nothing missing; an empty env is missing all three price ids', () => {
    expect(missingZomaBillingConfig(getZomaBillingConfig(ENABLED_ENV))).toEqual([]);
    expect(missingZomaBillingConfig(getZomaBillingConfig({}))).toEqual([
      'ZOMA_STRIPE_PLAN_PRICE_ID', 'ZOMA_STRIPE_OVERAGE_PRICE_ID', 'ZOMA_STRIPE_TRIAL_FEE_PRICE_ID',
    ]);
  });

  it.each([[0, '$0'], [100, '$1'], [5000, '$50'], [1, '$0.01'], [150, '$1.50'], [5099, '$50.99']])('dollars(%p) is %p', (cents, text) => {
    expect(dollars(cents)).toBe(text);
  });
});

// ---------------------------------------------------------------------------------------------
// Included-calls boundary
// ---------------------------------------------------------------------------------------------

describe('usage bill: the included-calls boundary', () => {
  const cfg = { includedCalls: 5000, overageCentsPerCall: 1 };

  it.each([
    [0, 0, 0, 0],
    [4999, 4999, 0, 0],
    [5000, 5000, 0, 0], // at the limit: nothing owed
    [5001, 5001, 1, 1], // first call over the limit
    [7500, 7500, 2500, 2500],
    [5000.9, 5000, 0, 0], // a fractional count never rounds up into overage
    [-3, 0, 0, 0],
  ])('%p calls → used %p, overage %p, %p cents', (calls, used, overage, overageCents) => {
    expect(computeZomaUsageBill(calls, cfg)).toEqual({ included: 5000, used, overage, overageCents });
  });

  it('prices overage at the configured rate, and a plan with nothing included bills every call', () => {
    expect(computeZomaUsageBill(5003, { includedCalls: 5000, overageCentsPerCall: 4 }).overageCents).toBe(12);
    expect(computeZomaUsageBill(3, { includedCalls: 0, overageCentsPerCall: 2 })).toEqual({ included: 0, used: 3, overage: 3, overageCents: 6 });
  });
});

describe('zoma_usage billing block', () => {
  const read = (calls: number, over: Partial<ZomaBillingDeps> = {}) =>
    getZomaBillingUsage('u1', withPlan({}, { getUsage: jest.fn().mockResolvedValue(usage(calls)), ...over }));

  it('at the limit there is no overage; one call over is one call of overage', async () => {
    expect(await read(5000)).toMatchObject({ plan: 'active', included: 5000, used: 5000, overage: 0, overage_cents: 0 });
    expect(await read(5001)).toMatchObject({ plan: 'active', included: 5000, used: 5001, overage: 1, overage_cents: 1 });
  });

  it('counts calls inside the subscription period', async () => {
    const d = withPlan({});
    const block = await getZomaBillingUsage('u1', d);
    expect(block?.period).toEqual({ start: '2027-02-01T00:00:00.000Z', end: '2027-03-01T00:00:00.000Z' });
    expect(d.getUsage).toHaveBeenCalledWith('u1', block?.period);
  });

  it('with no subscription record it reports plan none over the UTC month, and writes nothing', async () => {
    const d = billingDeps({ getUsage: jest.fn().mockResolvedValue(usage(12)) });
    expect(await getZomaBillingUsage('u1', d)).toEqual({
      plan: 'none', period: { start: '2027-02-01T00:00:00.000Z', end: '2027-03-01T00:00:00.000Z' },
      included: 5000, used: 12, overage: 0, overage_cents: 0, overage_cents_per_call: 1, plan_price_cents: 5000,
    });
    expect(d.listSubscriptions).not.toHaveBeenCalled();
    expectNoStripeWrites(d);
    expect(d.recordFunnel).not.toHaveBeenCalled();
  });

  it('when Stripe cannot be read it still reports usage, as plan none, and writes nothing', async () => {
    const d = billingDeps({
      findCustomerId: jest.fn().mockResolvedValue('cus_1'),
      listSubscriptions: jest.fn().mockRejectedValue(new Error('stripe down')),
      getUsage: jest.fn().mockResolvedValue(usage(5001)),
    });
    expect(await getZomaBillingUsage('u1', d)).toMatchObject({ plan: 'none', used: 5001, overage: 1 });
    expectNoStripeWrites(d);
  });

  it('a usage read that fails is not reported as zero calls', async () => {
    await expect(read(0, { getUsage: jest.fn().mockRejectedValue(new Error('usage store down')) })).rejects.toThrow('usage store down');
  });

  it('a ChatGPT directory caller gets the counts with no price field', () => {
    const block: ZomaBillingUsage = {
      plan: 'active', period: { start: 'a', end: 'b' }, included: 5000, used: 5001, overage: 1,
      overage_cents: 1, overage_cents_per_call: 1, plan_price_cents: 5000,
    };
    expect(zomaBillingUsageFor(block, { directoryClient: 'chatgpt' })).toEqual({ plan: 'active', period: { start: 'a', end: 'b' }, included: 5000, used: 5001, overage: 1 });
    expect(zomaBillingUsageFor(block)).toBe(block);
  });
});

describe('usage period', () => {
  it('the UTC month rolls over the year end', () => {
    expect(calendarMonth(Date.parse('2026-12-31T23:59:59.999Z'))).toEqual({ start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z' });
    expect(calendarMonth(Date.parse('2027-01-01T00:00:00.000Z'))).toEqual({ start: '2027-01-01T00:00:00.000Z', end: '2027-02-01T00:00:00.000Z' });
  });

  it('a plan with only half a period falls back to the UTC month', () => {
    const month = { start: '2027-02-01T00:00:00.000Z', end: '2027-03-01T00:00:00.000Z' };
    expect(usagePeriod({ status: 'active', periodStart: '2027-02-05T00:00:00.000Z' }, NOW)).toEqual(month);
    expect(usagePeriod({ status: 'active', periodEnd: '2027-03-05T00:00:00.000Z' }, NOW)).toEqual(month);
    expect(usagePeriod({ status: 'none' }, NOW)).toEqual(month);
  });
});

// ---------------------------------------------------------------------------------------------
// Plan state and entitlement
// ---------------------------------------------------------------------------------------------

describe('plan state from the subscription list', () => {
  it('no subscription record is plan none', () => {
    expect(planStateFromSubscriptions(null, [])).toEqual({ status: 'none' });
    expect(planStateFromSubscriptions('cus_1', [])).toEqual({ status: 'none', customerId: 'cus_1' });
  });

  it('a subscription with no metadata, or another product, is not a Zoma plan', () => {
    const others = [sub({ metadata: null }), sub({ metadata: undefined }), sub({ metadata: { product: 'emma_plan' } })];
    expect(planStateFromSubscriptions('cus_1', others)).toEqual({ status: 'none', customerId: 'cus_1' });
  });

  it('a customer who never opened checkout is plan none, and Stripe subscriptions are not listed', async () => {
    const d = billingDeps();
    expect(await getZomaPlanState('u1', d)).toEqual({ status: 'none' });
    expect(d.listSubscriptions).not.toHaveBeenCalled();
  });

  it('a subscription with no period or trial dates reports none of them', () => {
    const state = planStateFromSubscriptions('cus_1', [sub({ items: undefined, trial_start: 0, trial_end: null })]);
    expect(state).toMatchObject({ status: 'active', subscriptionId: 'sub_1' });
    expect(state.periodStart).toBeUndefined();
    expect(state.periodEnd).toBeUndefined();
    expect(state.trialStart).toBeUndefined();
    expect(state.trialEnd).toBeUndefined();
  });

  it('reads the period from the subscription when its items carry none', () => {
    const state = planStateFromSubscriptions('cus_1', [sub({ items: { data: [] }, current_period_start: sec('2027-02-03T00:00:00Z'), current_period_end: sec('2027-03-03T00:00:00Z') })]);
    expect(state).toMatchObject({ periodStart: '2027-02-03T00:00:00.000Z', periodEnd: '2027-03-03T00:00:00.000Z' });
  });

  it('a past_due plan is reported over an older cancelled one, and counts as a plan already held', () => {
    const state = planStateFromSubscriptions('cus_1', [
      sub({ id: 'sub_old', status: 'canceled', created: sec('2026-12-01T00:00:00Z') }),
      sub({ id: 'sub_new', status: 'past_due', created: sec('2027-02-01T00:00:00Z') }),
    ]);
    expect(state).toMatchObject({ status: 'past_due', subscriptionId: 'sub_new', hadPlan: true });
  });

  it('an invoice given as an id only is not proof of payment', () => {
    expect(planStateFromSubscriptions('cus_1', [sub({ status: 'trialing', latest_invoice: 'in_1' })]).latestInvoicePaid).toBe(false);
    expect(planStateFromSubscriptions('cus_1', [sub({ status: 'trialing', latest_invoice: null })]).latestInvoicePaid).toBe(false);
    expect(planStateFromSubscriptions('cus_1', [sub({ status: 'trialing', latest_invoice: { status: 'open' } })]).latestInvoicePaid).toBe(false);
  });

  it('does not reorder or change the list it is given', () => {
    const subs = [sub({ id: 'a', created: 1 }), sub({ id: 'b', created: 3 }), sub({ id: 'c', created: 2 })];
    const before = JSON.stringify(subs);
    planStateFromSubscriptions('cus_1', subs);
    expect(JSON.stringify(subs)).toBe(before);
  });
});

describe('entitlement: which plan states may make ads live', () => {
  const state = (status: ZomaPlanState['status'], latestInvoicePaid?: boolean): ZomaPlanState => ({ status, latestInvoicePaid });

  it.each([
    ['active', true, true, false, false],
    ['active', false, true, false, false], // active is paid by definition
    ['trialing', true, true, false, false],
    ['trialing', false, false, true, false],
    ['trialing', undefined, false, true, false],
    ['past_due', true, false, false, true],
    ['unpaid', true, false, false, true],
    ['canceled', true, false, false, false],
    ['incomplete', true, false, false, false],
    ['incomplete_expired', true, false, false, false],
    ['paused', true, false, false, false],
    ['none', undefined, false, false, false],
  ] as const)('%s (invoice paid: %p) → publish %p, pending %p, failed %p', (status, paid, allows, pending, failed) => {
    const s = state(status, paid);
    expect(planAllowsPublish(s)).toBe(allows);
    expect(planPaymentPending(s)).toBe(pending);
    expect(planPaymentFailed(s)).toBe(failed);
  });
});

describe('paywall: refusals', () => {
  const refuse = async (d: ZomaBillingDeps, context: Parameters<typeof assertZomaPublishAllowed>[1] = { platform: 'meta', toolName: 't' }) => {
    const err: any = await assertZomaPublishAllowed('u1', context, d).then(() => undefined, (e) => e);
    return err as ZomaPaywallError | undefined;
  };

  it('a refusal is a ZomaPaywallError, which the toolkits read as a ZomaNotReadyError', async () => {
    const err = await refuse(billingDeps());
    expect(err).toBeInstanceOf(ZomaPaywallError);
    expect(err).toBeInstanceOf(ZomaNotReadyError);
    expect(err?.name).toBe('ZomaPaywallError');
    expect(typeof err?.message).toBe('string');
  });

  it.each(['incomplete', 'paused'])('a %s plan may not publish', async (status) => {
    expect(await refuse(withPlan({ status }))).toBeInstanceOf(ZomaPaywallError);
  });

  it('a trial whose $1 has not settled is told to wait: no link, no second checkout, no funnel row', async () => {
    const d = withPlan({ status: 'trialing', latest_invoice: { status: 'open' } });
    const err = await refuse(d);
    expect(err?.message).toBe(PAYMENT_PENDING_MESSAGE);
    expect(err?.link).toBeUndefined();
    expectNoStripeWrites(d);
    expect(d.recordFunnel).not.toHaveBeenCalled();
  });

  it('a failed payment names the billing portal when one is configured', async () => {
    const d = withPlan({ status: 'past_due' }, { config: () => getZomaBillingConfig({ ...ENABLED_ENV, ZOMA_BILLING_PORTAL_URL: 'https://billing.example.com/p/login' }) });
    const err = await refuse(d);
    expect(err?.message).toContain('→ https://billing.example.com/p/login');
    expect(err?.link).toBeUndefined();
    expectNoStripeWrites(d);
  });

  it.each([
    ['the customer lookup', { findCustomerId: jest.fn().mockRejectedValue(new Error('stripe down: sk_live_secret')) }],
    ['the subscription list', { findCustomerId: jest.fn().mockResolvedValue('cus_1'), listSubscriptions: jest.fn().mockRejectedValue(new Error('stripe down: sk_live_secret')) }],
  ])('when %s fails it refuses, with no link, no Stripe write and none of the Stripe error text', async (_what, over) => {
    const d = billingDeps(over);
    const err = await refuse(d);
    expect(err).toBeInstanceOf(ZomaPaywallError);
    expect(err?.message).toBe('Could not check the Zoma plan right now, so nothing went live. Try again shortly.');
    expect(err?.link).toBeUndefined();
    expectNoStripeWrites(d);
    expect(d.recordFunnel).not.toHaveBeenCalled();
  });

  it('when the pay link cannot be created it still refuses, with no link and none of the Stripe error text', async () => {
    const d = billingDeps({ createCheckoutSession: jest.fn().mockRejectedValue(new Error('stripe 500: sk_live_secret')) });
    const err = await refuse(d);
    expect(err).toBeInstanceOf(ZomaPaywallError);
    expect(err?.message).toBe('Going live needs the Zoma plan, but the payment link could not be created right now. Nothing was changed. Try again shortly.');
    expect(err?.link).toBeUndefined();
  });

  it('when billing is on but a price id is missing it still refuses, and asks Stripe for nothing', async () => {
    const d = billingDeps({}, { ZOMA_BILLING_ENABLED: 'true' });
    const err = await refuse(d);
    expect(err).toBeInstanceOf(ZomaPaywallError);
    expect(err?.link).toBeUndefined();
    expectNoStripeWrites(d);
  });

  it('a funnel write that fails does not change the refusal', async () => {
    const d = billingDeps({ recordFunnel: jest.fn().mockRejectedValue(new Error('usage store down')) });
    const err = await refuse(d);
    expect(err).toBeInstanceOf(ZomaPaywallError);
    expect(err?.link).toBe('https://api.example.com/api/zoma/billing/checkout/cs_test_1');
    await new Promise((resolve) => setImmediate(resolve)); // let the detached funnel write settle
  });

  describe('ChatGPT directory caller', () => {
    const chatgpt = { platform: 'meta', toolName: 't', directoryClient: 'chatgpt' as const };

    it('with no plan: no price, no link, no checkout session and no Stripe customer', async () => {
      const d = billingDeps();
      const err = await refuse(d, chatgpt);
      expect(err?.message).toBe(DIRECTORY_PLAN_NEEDED_MESSAGE);
      expect(err?.message).not.toMatch(/\$\d|checkout|trial/i);
      expect(err?.link).toBeUndefined();
      expectNoStripeWrites(d);
      expect(d.recordFunnel).toHaveBeenCalledWith(expect.objectContaining({ step: 'paywall_shown', dimensions: expect.objectContaining({ directoryClient: 'chatgpt', planStatus: 'none' }) }));
    });

    it('with a failed payment: the directory wording, with no portal link', async () => {
      const d = withPlan({ status: 'unpaid' }, { config: () => getZomaBillingConfig({ ...ENABLED_ENV, ZOMA_BILLING_PORTAL_URL: 'https://billing.example.com/p/login' }) });
      const err = await refuse(d, chatgpt);
      expect(err?.message).toBe(DIRECTORY_PAYMENT_FAILED_MESSAGE);
      expect(err?.message).not.toContain('billing.example.com');
    });

    it('with an active plan it publishes like any other caller', async () => {
      expect(await refuse(withPlan({}), chatgpt)).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Checkout guards
// ---------------------------------------------------------------------------------------------

describe('trial checkout link: refusals', () => {
  it('a missing price id is named, and Stripe is not asked for anything', async () => {
    const d = billingDeps({}, { ZOMA_BILLING_ENABLED: 'true', ZOMA_STRIPE_PLAN_PRICE_ID: 'price_plan' });
    await expect(createZomaTrialCheckoutLink('u1', d)).rejects.toThrow('Zoma billing is enabled but not configured: ZOMA_STRIPE_OVERAGE_PRICE_ID, ZOMA_STRIPE_TRIAL_FEE_PRICE_ID');
    expect(d.getUser).not.toHaveBeenCalled();
    expect(d.findCustomerId).not.toHaveBeenCalled();
    expectNoStripeWrites(d);
  });

  it('an unknown user gets a ZomaNotReadyError and no Stripe customer', async () => {
    const d = billingDeps({ getUser: jest.fn().mockResolvedValue(null) });
    await expect(createZomaTrialCheckoutLink('ghost', d)).rejects.toBeInstanceOf(ZomaNotReadyError);
    expect(d.findCustomerId).not.toHaveBeenCalled();
    expectNoStripeWrites(d);
  });

  it('a Checkout session that comes back with no url is an error, not a link', async () => {
    const d = billingDeps({ createCheckoutSession: jest.fn().mockResolvedValue({ id: 'cs_test_1', url: null }) });
    await expect(createZomaTrialCheckoutLink('u1', d)).rejects.toThrow('Stripe did not return a Checkout URL.');
  });

  it('a failed customer creation mints no session', async () => {
    const d = billingDeps({ createCustomer: jest.fn().mockRejectedValue(new Error('stripe down')) });
    await expect(createZomaTrialCheckoutLink('u1', d)).rejects.toThrow('stripe down');
    expect(d.createCheckoutSession).not.toHaveBeenCalled();
  });

  it('an existing Stripe customer is reused, never duplicated', async () => {
    const d = billingDeps({ findCustomerId: jest.fn().mockResolvedValue('cus_1') });
    await createZomaTrialCheckoutLink('u1', d);
    expect(d.createCustomer).not.toHaveBeenCalled();
    expect(d.createCheckoutSession).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_1', client_reference_id: 'u1' }));
  });
});

describe('opening a pay link: guards', () => {
  const open = { id: 'cs_test_1', status: 'open', url: 'https://checkout.stripe.com/c/pay/cs_test_1', created: sec('2027-02-10T11:00:00Z'), metadata: { product: 'zoma_plan', userId: 'u1' } };
  const withSession = (session: unknown, more: Partial<ZomaBillingDeps> = {}) => billingDeps({ retrieveCheckoutSession: jest.fn().mockResolvedValue(session), ...more });

  it.each(['', 'cs_', 'sub_123', 'cs_test/1', 'cs_test_1?x=1', '../cs_test_1', 'cs_test 1', 'CS_test_1', 'cs_test-1'])(
    'a malformed session id %p is not found, and Stripe is not asked',
    async (id) => {
      const d = withSession(open);
      expect(await openZomaCheckout(id, d)).toEqual({ kind: 'not_found' });
      expect(d.retrieveCheckoutSession).not.toHaveBeenCalled();
      expect(d.recordFunnel).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['a session Stripe does not have', null],
    ['a session with no metadata', { ...open, metadata: null }],
    ['a session for another product', { ...open, metadata: { product: 'emma_plan', userId: 'u1' } }],
  ])('%s is not found', async (_what, session) => {
    const d = withSession(session);
    expect(await openZomaCheckout('cs_test_1', d)).toEqual({ kind: 'not_found' });
    expect(d.recordFunnel).not.toHaveBeenCalled();
  });

  it.each([
    ['complete', { ...open, status: 'complete' }],
    ['expired', { ...open, status: 'expired' }],
    ['open but without a url', { ...open, url: null }],
  ])('a session that is %s is gone', async (_what, session) => {
    const d = withSession(session);
    expect(await openZomaCheckout('cs_test_1', d)).toEqual({ kind: 'gone' });
    expect(d.recordFunnel).not.toHaveBeenCalled();
  });

  it.each(['past_due', 'canceled'])('a user whose plan is %s may still open the link', async (status) => {
    const d = withSession(open, { findCustomerId: jest.fn().mockResolvedValue('cus_1'), listSubscriptions: jest.fn().mockResolvedValue([sub({ status })]) });
    expect(await openZomaCheckout('cs_test_1', d)).toEqual({ kind: 'redirect', url: open.url });
  });

  it('a funnel write that fails does not stop the redirect', async () => {
    const d = withSession(open, { recordFunnel: jest.fn().mockRejectedValue(new Error('usage store down')) });
    expect(await openZomaCheckout('cs_test_1', d)).toEqual({ kind: 'redirect', url: open.url });
  });

  it('a session with no user id redirects and records nothing', async () => {
    const d = withSession({ ...open, metadata: { product: 'zoma_plan' } });
    expect(await openZomaCheckout('cs_test_1', d)).toEqual({ kind: 'redirect', url: open.url });
    expect(d.recordFunnel).not.toHaveBeenCalled();
    expect(d.findCustomerId).not.toHaveBeenCalled();
  });

  it('when the plan cannot be read the link does not open', async () => {
    const d = withSession(open, { findCustomerId: jest.fn().mockRejectedValue(new Error('stripe down')) });
    await expect(openZomaCheckout('cs_test_1', d)).rejects.toThrow('stripe down');
    expect(d.recordFunnel).not.toHaveBeenCalled();
  });
});

describe('cancel redirect: only a correctly signed one is recorded', () => {
  const signed = (userId: string, secret = SECRET) => {
    const q = new URL(zomaCheckoutCancelUrl('https://api.example.com/api/zoma/billing/done', userId, secret)).searchParams;
    return { u: q.get('u')!, s: q.get('s')! };
  };
  const record = (query: { u?: unknown; s?: unknown }, d = billingDeps()) =>
    recordZomaCheckoutCanceled(query, d, NOW, SECRET).then((recorded) => ({ recorded, d }));

  it('a valid signature is recorded once per user per hour', async () => {
    const { recorded, d } = await record(signed('u1'));
    expect(recorded).toBe(true);
    expect(d.recordFunnel).toHaveBeenCalledWith({ userId: 'u1', step: 'checkout_canceled', dedupeKey: 'u1#2027-02-10T12', dimensions: { surface: 'cancel_redirect' } });
  });

  it('the signature is 32 hex characters and differs per user', () => {
    expect(signed('u1').s).toMatch(/^[0-9a-f]{32}$/);
    expect(signed('u1').s).not.toBe(signed('u2').s);
  });

  it.each([
    ['no parameters', {}],
    ['no signature', { u: 'u1' }],
    ['no user', { s: signed('u1').s }],
    ['an empty user', { u: '', s: signed('u1').s }],
    ['an empty signature', { u: 'u1', s: '' }],
    ['another user\'s signature', { u: 'u1', s: signed('u2').s }],
    ['a signature made with another secret', { u: 'u1', s: signed('u1', 'other-secret').s }],
    ['a truncated signature', { u: 'u1', s: signed('u1').s.slice(0, 31) }],
    ['a signature with extra characters', { u: 'u1', s: `${signed('u1').s}0` }],
    ['a signature in upper case', { u: 'u1', s: signed('u1').s.toUpperCase() }],
    ['a repeated user parameter', { u: ['u1', 'u1'], s: signed('u1').s }],
    ['a repeated signature parameter', { u: 'u1', s: [signed('u1').s] }],
    ['object parameters', { u: { $ne: '' }, s: { length: 32 } }],
    ['a multi-byte signature of the same character count', { u: 'u1', s: 'é'.repeat(32) }],
  ])('%s is refused without throwing, and nothing is recorded', async (_what, query) => {
    const { recorded, d } = await record(query);
    expect(recorded).toBe(false);
    expect(d.recordFunnel).not.toHaveBeenCalled();
  });

  it('a deduped repeat reports false', async () => {
    const { recorded } = await record(signed('u1'), billingDeps({ recordFunnel: jest.fn().mockResolvedValue(false) }));
    expect(recorded).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Metering
// ---------------------------------------------------------------------------------------------

describe('what counts as a billable result', () => {
  it.each([
    [undefined, true], [null, true], ['ok', true], [0, true], [[], true],
    [{}, true],
    [{ success: true }, true],
    [{ success: 'false' }, true], // only the boolean false marks a failure
    [{ success: 0 }, true],
    [{ success: false }, false],
    [{ success: false, error: 'x' }, false],
    [{ success: false, status: 'PREVIEW' }, true],
    [{ success: false, status: 'preview' }, false],
    [{ success: false, verification: 'UNCONFIRMED' }, true],
    [{ success: false, verification: null }, false],
    [{ success: false, verification: { verdict: 'x' } }, false],
  ])('%p → billable %p', (result, billable) => {
    expect(isBillableResult(result)).toBe(billable);
  });
});

describe('meter reporting', () => {
  const FIVE_MIN = 5 * 60 * 1000;

  it('a user with no billing customer is not metered, and the miss is rechecked only after five minutes', async () => {
    let now = NOW;
    const d = billingDeps({ now: () => now });
    expect(await reportZomaBillableCall('u1', 'call-1', d)).toBe(false);
    now = NOW + FIVE_MIN; // exactly five minutes: still cached
    expect(await reportZomaBillableCall('u1', 'call-2', d)).toBe(false);
    expect(d.findCustomerId).toHaveBeenCalledTimes(1);
    now = NOW + FIVE_MIN + 1;
    (d.findCustomerId as jest.Mock).mockResolvedValue('cus_1');
    expect(await reportZomaBillableCall('u1', 'call-3', d)).toBe(true);
    expect(d.findCustomerId).toHaveBeenCalledTimes(2);
    expect(d.sendMeterEvent).toHaveBeenCalledTimes(1);
    expect(d.sendMeterEvent).toHaveBeenCalledWith({ eventName: 'zoma_tool_call', customerId: 'cus_1', value: 1, identifier: 'call-3', timestamp: Math.floor(now / 1000) });
  });

  it('a found customer is looked up once, and each call is one event with its own identifier', async () => {
    const d = billingDeps({ findCustomerId: jest.fn().mockResolvedValue('cus_1') });
    await reportZomaBillableCall('u1', 'call-1', d);
    await reportZomaBillableCall('u1', 'call-2', d);
    expect(d.findCustomerId).toHaveBeenCalledTimes(1);
    expect((d.sendMeterEvent as jest.Mock).mock.calls.map(([e]) => [e.identifier, e.value])).toEqual([['call-1', 1], ['call-2', 1]]);
  });

  it('one user\'s customer is never used for another user', async () => {
    const d = billingDeps({ findCustomerId: jest.fn(async (userId: string) => (userId === 'u1' ? 'cus_1' : null)) });
    expect(await reportZomaBillableCall('u1', 'a', d)).toBe(true);
    expect(await reportZomaBillableCall('u2', 'b', d)).toBe(false);
    expect(d.sendMeterEvent).toHaveBeenCalledTimes(1);
    expect(d.sendMeterEvent).toHaveBeenCalledWith(expect.objectContaining({ customerId: 'cus_1', identifier: 'a' }));
  });

  it('a failed customer lookup sends no event and is not remembered as "no customer"', async () => {
    const findCustomerId = jest.fn().mockRejectedValueOnce(new Error('stripe down')).mockResolvedValue('cus_1');
    const d = billingDeps({ findCustomerId });
    await expect(reportZomaBillableCall('u1', 'call-1', d)).rejects.toThrow('stripe down');
    expect(d.sendMeterEvent).not.toHaveBeenCalled();
    expect(await reportZomaBillableCall('u1', 'call-2', d)).toBe(true);
  });

  it('a failed meter event rejects, so the caller can tell it was not reported', async () => {
    const d = billingDeps({ findCustomerId: jest.fn().mockResolvedValue('cus_1'), sendMeterEvent: jest.fn().mockRejectedValue(new Error('meter down')) });
    await expect(reportZomaBillableCall('u1', 'call-1', d)).rejects.toThrow('meter down');
  });

  it('uses the configured meter event name', async () => {
    const d = billingDeps({ findCustomerId: jest.fn().mockResolvedValue('cus_1') }, { ...ENABLED_ENV, ZOMA_STRIPE_METER_EVENT_NAME: 'zoma_call_v2' });
    await reportZomaBillableCall('u1', 'call-1', d);
    expect(d.sendMeterEvent).toHaveBeenCalledWith(expect.objectContaining({ eventName: 'zoma_call_v2' }));
  });
});

// ---------------------------------------------------------------------------------------------
// Publish classification: malformed arguments
// ---------------------------------------------------------------------------------------------

describe('publish classification: malformed arguments', () => {
  it.each(['meta', 'google_ads', 'x_ads', 'linkedin_ads'] as const)('%s: missing arguments are not a publish write, and do not throw', (platform) => {
    for (const args of [undefined, null, {}, 'ACTIVATE', 7, []]) expect(isZomaPublishWrite(platform, args)).toBe(false);
  });

  it('meta: the action is matched in any case, the status exactly', () => {
    expect(isZomaPublishWrite('meta', { action: 'update', params: { status: 'ACTIVE' } })).toBe(true);
    expect(isZomaPublishWrite('meta', { action: 'UPDATE', params: { status: 'active' } })).toBe(false);
    expect(isZomaPublishWrite('meta', { action: 'UPDATE', status: 'ACTIVE' })).toBe(false);
    expect(isZomaPublishWrite('meta', { action: 'UPDATE', params: null })).toBe(false);
  });

  it('google_ads, x_ads and linkedin_ads match their value exactly', () => {
    expect(isZomaPublishWrite('google_ads', { status: 'enabled' })).toBe(false);
    expect(isZomaPublishWrite('google_ads', { status: ['ENABLED'] })).toBe(false);
    expect(isZomaPublishWrite('x_ads', { action: 'activate' })).toBe(false);
    expect(isZomaPublishWrite('linkedin_ads', { action: 'ACTIVATE' })).toBe(true);
    expect(isZomaPublishWrite('linkedin_ads', { action: ['ACTIVATE'] })).toBe(true);
    expect(isZomaPublishWrite('linkedin_ads', { action: 'activate' })).toBe(false);
  });

  it('linkedin_ads: an action that cannot be turned into text is not a publish write, and does not throw', () => {
    expect(isZomaPublishWrite('linkedin_ads', { action: { toString: 1 } })).toBe(false);
  });

  it('meta and x_ads: an action that cannot be turned into text is not a publish write, and does not throw (ENG-3463)', () => {
    expect(isZomaPublishWrite('meta', { action: { toString: 1 } })).toBe(false);
    expect(isZomaPublishWrite('meta', { action: { toString: 1 }, params: { status: 'ACTIVE' } })).toBe(false);
    expect(isZomaPublishWrite('x_ads', { action: { toString: 1 } })).toBe(false);
  });

  it('meta and x_ads: string and array actions that were publish writes still are (ENG-3463)', () => {
    expect(isZomaPublishWrite('x_ads', { action: 'ACTIVATE' })).toBe(true);
    expect(isZomaPublishWrite('x_ads', { action: ['ACTIVATE'] })).toBe(true);
    expect(isZomaPublishWrite('meta', { action: 'update', params: { status: 'ACTIVE' } })).toBe(true);
    expect(isZomaPublishWrite('meta', { action: 'UPDATE', params: { status: 'ACTIVE' } })).toBe(true);
    expect(isZomaPublishWrite('meta', { action: 'update', params: { status: 'PAUSED' } })).toBe(false);
    expect(isZomaPublishWrite('meta', {})).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------------------------

describe('webhook: malformed and boundary events', () => {
  const event = (type: string, object: any, more: Record<string, any> = {}) =>
    ({ id: 'evt_1', type, created: sec('2027-02-10T12:00:00Z'), data: { object, ...more } }) as any;
  const zoma = (over: Record<string, any> = {}) => ({ id: 'obj_1', metadata: { product: 'zoma_plan', userId: 'u1' }, ...over });
  const handle = async (e: any, d = billingDeps(), referral = referralFake()) => ({ claimed: await handleZomaBillingWebhookEvent(e, d, referral), d, referral });

  it.each([
    ['null', null], ['undefined', undefined], ['a string', 'sub_1'], ['an empty object', {}],
    ['null metadata', { metadata: null }], ['another product', { metadata: { product: 'emma_plan', userId: 'u1' } }],
  ])('an event whose object is %s is not claimed, and records nothing', async (_what, object) => {
    const { claimed, d, referral } = await handle(event('customer.subscription.deleted', object));
    expect(claimed).toBe(false);
    expect(d.recordFunnel).not.toHaveBeenCalled();
    expect(referral.onInvoicePaid).not.toHaveBeenCalled();
  });

  it('a Zoma plan object with no user id is claimed, so the Emma handlers never see it, and records nothing', async () => {
    const { claimed, d, referral } = await handle(event('invoice.paid', { metadata: { product: 'zoma_plan' } }));
    expect(claimed).toBe(true);
    expect(d.recordFunnel).not.toHaveBeenCalled();
    expect(referral.onInvoicePaid).not.toHaveBeenCalled();
  });

  it('an invoice is recognised by its subscription metadata, in either shape Stripe sends', () => {
    expect(isZomaPlanObject({ parent: { subscription_details: { metadata: { product: 'zoma_plan' } } } })).toBe(true);
    expect(isZomaPlanObject({ subscription_details: { metadata: { product: 'zoma_plan' } } })).toBe(true);
    expect(isZomaPlanObject({ parent: { subscription_details: { metadata: { product: 'emma_plan' } } } })).toBe(false);
    expect(isZomaPlanObject({ parent: null })).toBe(false);
  });

  it('a plan invoice whose user id is only on the subscription is handed to the referral handler', async () => {
    const invoice = { id: 'in_1', parent: { subscription_details: { metadata: { product: 'zoma_plan', userId: 'u1' } } } };
    const { claimed, referral, d } = await handle(event('invoice.paid', invoice));
    expect(claimed).toBe(true);
    expect(referral.onInvoicePaid).toHaveBeenCalledWith(invoice);
    expect(d.recordFunnel).not.toHaveBeenCalled();
  });

  it.each([
    ['at the trial end', 0, 'trial_canceled'],
    ['exactly one hour after the trial end', 3600, 'trial_canceled'],
    ['one second past that hour', 3601, 'subscription_canceled'],
  ])('a subscription that ended %s is recorded as %s', async (_what, offset, step) => {
    const trialEnd = sec('2027-02-08T00:00:00Z');
    const { d } = await handle(event('customer.subscription.deleted', zoma({ id: 'sub_1', trial_end: trialEnd, ended_at: trialEnd + offset })));
    expect(d.recordFunnel).toHaveBeenCalledTimes(1);
    expect(d.recordFunnel).toHaveBeenCalledWith({ userId: 'u1', step, dedupeKey: 'evt_1', now: new Date('2027-02-10T12:00:00Z'), dimensions: { subscriptionId: 'sub_1' } });
  });

  it.each([
    ['no trial', { trial_end: null, ended_at: sec('2027-02-08T00:00:00Z') }],
    ['no end time', { trial_end: sec('2027-02-08T00:00:00Z') }],
    ['dates sent as text', { trial_end: '1800000000', ended_at: '1800000000' }],
  ])('a deleted subscription with %s is a subscription cancel, not a trial cancel', async (_what, fields) => {
    const { d } = await handle(event('customer.subscription.deleted', zoma(fields)));
    expect(d.recordFunnel).toHaveBeenCalledWith(expect.objectContaining({ step: 'subscription_canceled' }));
  });

  it.each([
    ['trialing', 'past_due'], ['past_due', 'active'], [undefined, 'active'], ['trialing', 'canceled'],
  ])('a status change from %p to %p is not a trial conversion', async (from, to) => {
    const { claimed, d } = await handle(event('customer.subscription.updated', zoma({ status: to }), { previous_attributes: from ? { status: from } : undefined }));
    expect(claimed).toBe(true);
    expect(d.recordFunnel).not.toHaveBeenCalled();
  });

  it('a completed checkout with no customer is still recorded as paid', async () => {
    const { d } = await handle(event('checkout.session.completed', zoma({ id: 'cs_test_1', amount_total: 100 })));
    expect(d.recordFunnel).toHaveBeenCalledWith(expect.objectContaining({ step: 'paid', dedupeKey: 'evt_1', dimensions: { sessionId: 'cs_test_1', amountTotal: 100 } }));
  });

  it('a completed checkout makes the customer known to metering, whether Stripe sends an id or an object', async () => {
    for (const [userId, customer] of [['u1', 'cus_1'], ['u2', { id: 'cus_2' }]] as const) {
      await handle(event('checkout.session.completed', zoma({ customer, metadata: { product: 'zoma_plan', userId } })));
    }
    const d = billingDeps();
    expect(await reportZomaBillableCall('u1', 'a', d)).toBe(true);
    expect(await reportZomaBillableCall('u2', 'b', d)).toBe(true);
    expect(d.findCustomerId).not.toHaveBeenCalled();
    expect((d.sendMeterEvent as jest.Mock).mock.calls.map(([e]) => e.customerId)).toEqual(['cus_1', 'cus_2']);
  });

  it.each([
    ['credit_note.created', 'onCreditNoteCreated'],
    ['credit_note.voided', 'onCreditNoteVoided'],
  ] as const)('%s goes to the referral handler and is left for the existing handlers', async (type, method) => {
    const note = { id: 'cn_1', invoice: 'in_1' };
    const { claimed, d, referral } = await handle(event(type, note));
    expect(claimed).toBe(false);
    expect(referral[method]).toHaveBeenCalledWith(note);
    expect(d.recordFunnel).not.toHaveBeenCalled();
  });

  it('a funnel write that fails rejects, so Stripe delivers the event again', async () => {
    const d = billingDeps({ recordFunnel: jest.fn().mockRejectedValue(new Error('usage store down')) });
    await expect(handleZomaBillingWebhookEvent(event('checkout.session.expired', zoma()), d, referralFake())).rejects.toThrow('usage store down');
  });

  it('a referral handler that fails rejects, so Stripe delivers the event again', async () => {
    const referral = referralFake();
    referral.onInvoicePaid.mockRejectedValue(new Error('accrual store down'));
    await expect(handleZomaBillingWebhookEvent(event('invoice.paid', zoma()), billingDeps(), referral)).rejects.toThrow('accrual store down');
  });

  it('an event type it does not mirror is claimed and records nothing', async () => {
    const { claimed, d } = await handle(event('customer.subscription.created', zoma()));
    expect(claimed).toBe(true);
    expect(d.recordFunnel).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
// Trial reminder window
// ---------------------------------------------------------------------------------------------

describe('trial reminder: the window edges', () => {
  const start = Date.parse('2027-02-01T00:00:00Z');
  const end = Date.parse('2027-02-08T00:00:00Z');
  const DAY = 24 * 60 * 60 * 1000;
  const trial = (over: Record<string, any> = {}) => ({ status: 'trialing', trial_start: start / 1000, trial_end: end / 1000, metadata: {}, cancel_at_period_end: false, ...over }) as any;

  it('is due from exactly day 3 until, but not at, the trial end', () => {
    expect(trialReminderDue(trial(), start + 3 * DAY - 1, 3)).toBe(false);
    expect(trialReminderDue(trial(), start + 3 * DAY, 3)).toBe(true);
    expect(trialReminderDue(trial(), end - 1, 3)).toBe(true);
    expect(trialReminderDue(trial(), end, 3)).toBe(false);
  });

  it.each([
    ['is not trialing', { status: 'active' }],
    ['has no trial start', { trial_start: null }],
    ['has no trial end', { trial_end: null }],
    ['was already reminded', { metadata: { [TRIAL_REMINDER_METADATA_KEY]: '2027-02-04T00:00:00Z' } }],
    ['is set to cancel', { cancel_at_period_end: true }],
  ])('a subscription that %s is never due', (_what, over) => {
    expect(trialReminderDue(trial(over), start + 4 * DAY, 3)).toBe(false);
  });

  it('a subscription with no metadata at all can still be due', () => {
    expect(trialReminderDue(trial({ metadata: null }), start + 4 * DAY, 3)).toBe(true);
  });
});
