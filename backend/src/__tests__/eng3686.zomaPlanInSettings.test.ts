/**
 * ENG-3686: GET /api/stripe/billing-summary says which Zoma plan the caller holds, so
 * Settings > Subscription can stop showing "Free". The route, stripeService and zomaBilling
 * run for real; only the Stripe SDK and the stores are fake.
 */
import express from 'express';
import request from 'supertest';

const mockStripe = {
  customers: { create: jest.fn(), retrieve: jest.fn(), search: jest.fn(), list: jest.fn() },
  paymentMethods: { list: jest.fn() },
  setupIntents: { list: jest.fn() },
  subscriptions: { list: jest.fn() },
};
jest.mock('stripe', () => jest.fn().mockImplementation(() => mockStripe));

const mockGetUserById = jest.fn();
const mockUpdateUser = jest.fn();
jest.mock('../services/db', () => ({
  userDb: { getUserById: mockGetUserById, updateUser: mockUpdateUser },
  orgDb: { getOrgById: jest.fn().mockResolvedValue({ orgId: 'org1', ownerUserId: 'owner1' }) },
}));
jest.mock('../services/waitlistDb', () => ({ waitlistDb: {} }));
jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'u1', email: 'z@acme.co', isAdmin: false };
    next();
  },
  requireAdmin: (_req: any, _res: any, next: any) => next(),
}));
jest.mock('../controllers/stripeController', () => ({ handleWebhook: jest.fn(), listProducts: jest.fn(), reconcile: jest.fn(), getPaymentHistory: jest.fn() }));

process.env.STRIPE_SECRET_KEY = 'sk_test_fake';

import stripeRouter from '../routes/stripe';

const app = express();
app.use('/api/stripe', stripeRouter);

const TRIAL_END = Date.UTC(2026, 11, 30) / 1000;
const PERIOD_END = Date.UTC(2027, 0, 24) / 1000;
const NO_PLAN = { hasPaymentMethod: false, isZoma: false, card: null };

/** The plan's own customer is found by zomaBillingUserId only, as in production. */
function zomaSubscriptions(...subs: any[]) {
  mockStripe.customers.search.mockImplementation(async ({ query }: any) => ({
    data: query === "metadata['zomaBillingUserId']:'u1'" ? [{ id: 'cus_plan' }] : [],
  }));
  mockStripe.subscriptions.list.mockResolvedValue({
    data: subs.map((s, i) => ({
      id: `sub_${i}`, created: 100 + i, metadata: { product: 'zoma_plan' }, cancel_at_period_end: false,
      latest_invoice: { status: 'paid' }, items: { data: [{ current_period_end: PERIOD_END }] }, ...s,
    })),
  });
}
const summary = () => request(app).get('/api/stripe/billing-summary');

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  process.env.ZOMA_BILLING_ENABLED = 'true';
  mockStripe.customers.list.mockResolvedValue({ data: [] });
  mockGetUserById.mockResolvedValue({ userId: 'u1', subscriptionType: 'Free' });
});
afterAll(() => { delete process.env.ZOMA_BILLING_ENABLED; });

describe('billing-summary with a Zoma plan', () => {
  it.each([
    ['active', { status: 'active' }, { status: 'active', periodEnd: '2027-01-24T00:00:00.000Z', cancelsAtPeriodEnd: false }],
    ['trialing', { status: 'trialing', trial_end: TRIAL_END }, { status: 'trialing', periodEnd: '2026-12-30T00:00:00.000Z', cancelsAtPeriodEnd: false }],
    ['active but cancelled', { status: 'active', cancel_at_period_end: true }, { status: 'active', periodEnd: '2027-01-24T00:00:00.000Z', cancelsAtPeriodEnd: true }],
    ['past due', { status: 'past_due' }, { status: 'past_due', periodEnd: '2027-01-24T00:00:00.000Z', cancelsAtPeriodEnd: false }],
  ])('%s: reports the plan, no Stripe id, and writes nothing', async (_name, sub, plan) => {
    zomaSubscriptions(sub);
    const res = await summary();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ...NO_PLAN, zomaPlan: { priceCents: 5000, ...plan } });
    expect(JSON.stringify(res.body)).not.toMatch(/cus_|sub_/);
    expect(mockUpdateUser).not.toHaveBeenCalled();
  });

  it.each([
    ['a plan that has ended', [{ status: 'canceled' }]],
    ['a checkout that never finished', [{ status: 'incomplete_expired' }]],
    ['a subscription that is not the Zoma plan', [{ status: 'active', metadata: {} }]],
  ])('%s: the answer is the same as before', async (_name, subs) => {
    zomaSubscriptions(...subs);
    expect((await summary()).body).toEqual(NO_PLAN);
  });

  it('billing switched off: the plan is not looked up', async () => {
    delete process.env.ZOMA_BILLING_ENABLED;
    zomaSubscriptions({ status: 'active' });
    expect((await summary()).body).toEqual(NO_PLAN);
    expect(mockStripe.subscriptions.list).not.toHaveBeenCalled();
  });

  // ENG-3954: the owner pays for the Emma plan, but a member's own Zoma plan is the member's.
  it.each([
    ['with a plan', [{ status: 'active' }], { zomaPlan: { status: 'active', priceCents: 5000, periodEnd: '2027-01-24T00:00:00.000Z', cancelsAtPeriodEnd: false } }],
    ['without a plan', [], {}],
  ])('organization member %s: only their own plan, never a card', async (_name, subs, extra) => {
    mockGetUserById.mockResolvedValue({ userId: 'u1', orgId: 'org1', stripe_customer_id: 'cus_row' });
    zomaSubscriptions(...subs);
    const res = await summary();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ...NO_PLAN, ...extra });
    expect(mockStripe.paymentMethods.list).not.toHaveBeenCalled();
    expect(mockStripe.customers.search.mock.calls.every(([{ query }]: any) => query.includes("'u1'"))).toBe(true);
  });

  it('Stripe cannot read the plan: 503, never an answer without a plan', async () => {
    zomaSubscriptions({ status: 'active' });
    mockStripe.subscriptions.list.mockRejectedValue(new Error('stripe down'));
    const res = await summary();
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: expect.any(String) });
  });
});
