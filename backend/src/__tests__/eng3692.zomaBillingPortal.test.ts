/**
 * ENG-3692: "Manage Billing" for a Zoma plan opens the Stripe customer that holds the plan, and never another one.
 * The route and zomaBilling run for real; only the Stripe SDK and the stores are fake.
 */
import express from 'express';
import request from 'supertest';

const mockStripe = {
  customers: { create: jest.fn(), retrieve: jest.fn(), search: jest.fn(), list: jest.fn() },
  paymentMethods: { list: jest.fn() },
  setupIntents: { list: jest.fn() },
  subscriptions: { list: jest.fn() },
  billingPortal: { sessions: { create: jest.fn() } },
};
jest.mock('stripe', () => jest.fn().mockImplementation(() => mockStripe));

const mockUpdateUser = jest.fn();
jest.mock('../services/db', () => ({
  userDb: { getUserById: jest.fn().mockResolvedValue({ userId: 'u1', stripe_customer_id: 'cus_emma', subscription_status: 'active' }), updateUser: mockUpdateUser },
  orgDb: { getOrgById: jest.fn() },
}));
jest.mock('../services/waitlistDb', () => ({ waitlistDb: {} }));
jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'u1', isAdmin: false }; next(); },
  requireAdmin: (_req: any, _res: any, next: any) => next(),
}));
jest.mock('../controllers/stripeController', () => ({ handleWebhook: jest.fn(), listProducts: jest.fn(), reconcile: jest.fn(), getPaymentHistory: jest.fn() }));

process.env.STRIPE_SECRET_KEY = 'sk_test_fake';

import stripeRouter from '../routes/stripe';

const app = express().use(express.json()).use('/api/stripe', stripeRouter);
const open = (body: object) => request(app).post('/api/stripe/create-customer-portal-session').send(body);
const openedCustomers = () => mockStripe.billingPortal.sessions.create.mock.calls.map(([p]) => p.customer);
const zomaPlan = (status: string) =>
  mockStripe.subscriptions.list.mockResolvedValue({ data: [{ id: 'sub_1', created: 1, status, metadata: { product: 'zoma_plan' }, latest_invoice: { status: 'paid' }, items: { data: [{}] } }] });

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  process.env.ZOMA_BILLING_ENABLED = 'true';
  mockStripe.customers.search.mockImplementation(async ({ query }: any) => ({ data: query === "metadata['zomaBillingUserId']:'u1'" ? [{ id: 'cus_plan' }] : [] }));
  mockStripe.billingPortal.sessions.create.mockResolvedValue({ url: 'https://billing.stripe.com/p/session/x' });
  zomaPlan('active');
});
afterAll(() => { delete process.env.ZOMA_BILLING_ENABLED; });

it.each(['active', 'trialing', 'past_due', 'unpaid'])('a %s Zoma plan opens the customer that holds it and stores nothing', async (status) => {
  zomaPlan(status);
  const res = await open({ plan: 'zoma' });
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ url: 'https://billing.stripe.com/p/session/x' });
  expect(openedCustomers()).toEqual(['cus_plan']);
  expect(mockUpdateUser).not.toHaveBeenCalled();
});

it('takes the user from the login, not from the request', async () => {
  await open({ plan: 'zoma', userId: 'u2', customer: 'cus_other', customerId: 'cus_other' });
  expect(mockStripe.customers.search.mock.calls).toEqual([[expect.objectContaining({ query: "metadata['zomaBillingUserId']:'u1'" })]]);
  expect(openedCustomers()).toEqual(['cus_plan']);
});

it.each(['canceled', 'incomplete_expired'])('a %s plan: 404, and no other customer is opened', async (status) => {
  zomaPlan(status);
  expect((await open({ plan: 'zoma' })).status).toBe(404);
  expect(openedCustomers()).toEqual([]);
});

it("Stripe can't be read: 500, and no other customer is opened", async () => {
  mockStripe.subscriptions.list.mockRejectedValue(new Error('stripe down'));
  expect((await open({ plan: 'zoma' })).status).toBe(500);
  expect(openedCustomers()).toEqual([]);
});

it.each([[{}], [{ plan: 'pro' }]])('%j opens the Emma customer as before, without looking for a Zoma plan', async (body) => {
  expect((await open(body)).status).toBe(200);
  expect(openedCustomers()).toEqual(['cus_emma']);
  expect(mockStripe.customers.search).not.toHaveBeenCalled();
});
