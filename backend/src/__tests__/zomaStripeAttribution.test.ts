import Stripe from 'stripe';
import { handleWebhook } from '../controllers/stripeController';
import { recordZomaStripeAttribution, zomaStripeAttributionLookups } from '../mcp/zomaBilling';
import { signupPaymentAttribution } from '../services/signupAttributionService';
import { stripeService } from '../services/stripeService';

jest.mock('../services/stripeService', () => ({ stripeService: { constructWebhookEvent: jest.fn() } }));

let previousEnabled: string | undefined;
beforeEach(() => {
  previousEnabled = process.env.SIGNUP_ATTRIBUTION_ENABLED;
  process.env.SIGNUP_ATTRIBUTION_ENABLED = 'true';
});
afterEach(() => {
  if (previousEnabled === undefined) delete process.env.SIGNUP_ATTRIBUTION_ENABLED;
  else process.env.SIGNUP_ATTRIBUTION_ENABLED = previousEnabled;
});

const payment = { id: 'pi_1', object: 'payment_intent', status: 'succeeded', amount_received: 123, currency: 'USD', customer: 'cus_1' };
const refund = { id: 're_1', object: 'refund', status: 'succeeded', amount: 25, payment_intent: 'pi_1' };
const event = (type: string, object: unknown, livemode: unknown = true, id = 'evt_1') => ({ id, type, livemode, data: { object } });
const setup = () => ({
  paid: jest.fn(async () => {}), refunded: jest.fn(async () => {}),
  retrievePayment: jest.fn(async () => payment),
  retrieveCustomer: jest.fn(async () => ({ id: 'cus_1', metadata: { product: 'zoma_plan', zomaBillingUserId: 'user_1' } })),
});

it('relays actual captured cents with stable payment identity across Stripe events', async () => {
  const deps = setup();
  await recordZomaStripeAttribution(event('payment_intent.succeeded', payment), deps);
  await recordZomaStripeAttribution(event('payment_intent.succeeded', payment, true, 'evt_2'), deps);
  const payload = { accountId: 'user_1', paymentId: 'pi_1', amount: 123, currency: 'usd', livemode: true };
  expect(deps.paid.mock.calls).toEqual([[payload], [payload]]);
});

it('derives livemode strictly from the signed envelope', async () => {
  const deps = setup();
  await recordZomaStripeAttribution(event('payment_intent.succeeded', { ...payment, livemode: true }, 'true'), deps);
  expect(deps.paid).toHaveBeenCalledWith(expect.objectContaining({ livemode: false }));
});

it.each([
  ['invoice.paid', { id: 'in_1', amount_paid: 500 }],
  ['checkout.session.completed', { id: 'cs_1', amount_total: 0 }],
  ['credit_note.created', { id: 'cn_1', amount: 50 }],
  ['payment_intent.succeeded', { ...payment, amount_received: 0 }],
  ['payment_intent.succeeded', { ...payment, amount_received: 1.5 }],
  ['payment_intent.succeeded', { ...payment, status: 'processing' }],
  ['payment_intent.succeeded', { ...payment, id: 'in_1' }],
  ['charge.refunded', { id: 'ch_1', amount_refunded: 100 }],
  ['refund.created', { ...refund, status: 'pending' }],
  ['refund.updated', { ...refund, id: 'ch_1' }],
])('ignores ineligible %s objects without Stripe lookups', async (type, object) => {
  const deps = setup();
  await recordZomaStripeAttribution(event(type, object), deps);
  expect(deps.paid).not.toHaveBeenCalled();
  expect(deps.refunded).not.toHaveBeenCalled();
  expect(deps.retrievePayment).not.toHaveBeenCalled();
  expect(deps.retrieveCustomer).not.toHaveBeenCalled();
});

it('resolves refunds through the original payment and preserves individual refund IDs and cents', async () => {
  const deps = setup();
  await recordZomaStripeAttribution(event('refund.created', { ...refund, metadata: { userId: 'wrong' } }), deps);
  await recordZomaStripeAttribution(event('refund.updated', { ...refund, payment_intent: payment }), deps);
  await recordZomaStripeAttribution(event('refund.updated', { ...refund, id: 're_2' }), deps);
  const payload = { accountId: 'user_1', paymentId: 'pi_1', refundId: 're_1', amount: 25 };
  expect(deps.retrievePayment).toHaveBeenCalledWith('pi_1');
  expect(deps.refunded.mock.calls).toEqual([[payload], [payload], [{ ...payload, refundId: 're_2' }]]);
});

it('does not attribute an Emma payment or its refund', async () => {
  const deps = setup();
  deps.retrieveCustomer.mockResolvedValue({ id: 'cus_1', metadata: { product: 'emma', zomaBillingUserId: 'user_1' } });
  await recordZomaStripeAttribution(event('payment_intent.succeeded', payment), deps);
  await recordZomaStripeAttribution(event('refund.updated', refund), deps);
  expect(deps.paid).not.toHaveBeenCalled();
  expect(deps.refunded).not.toHaveBeenCalled();
});

it('rejects invalid signatures and ACKs signed payments even when attribution throws', async () => {
  const stripe = new Stripe('sk_test_fixture');
  const key = 'local-signature-fixture';
  jest.mocked(stripeService.constructWebhookEvent).mockImplementation((body, signature) => stripe.webhooks.constructEvent(body, signature, key));
  jest.spyOn(zomaStripeAttributionLookups, 'retrieveCustomer').mockResolvedValue(await setup().retrieveCustomer() as Stripe.Customer);
  const paid = jest.spyOn(signupPaymentAttribution, 'paid').mockRejectedValue(new TypeError('not for logs'));
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const body = JSON.stringify(event('payment_intent.succeeded', payment));
  const signature = stripe.webhooks.generateTestHeaderString({ payload: body, secret: key });
  const response = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });
  const request = (raw: string) => ({ body: Buffer.from(raw), headers: { 'stripe-signature': signature } }) as never;
  try {
    const invalid = response();
    await handleWebhook(request(`${body} `), invalid as never);
    expect(invalid.status).toHaveBeenCalledWith(400);
    expect(paid).not.toHaveBeenCalled();
    const valid = response();
    await handleWebhook(request(body), valid as never);
    expect(paid).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[zoma-stripe-attribution]', 'TypeError');
    expect(valid.json).toHaveBeenCalledWith({ received: true });
    paid.mockResolvedValue({ ok: false });
    const replay = response();
    await handleWebhook(request(body), replay as never);
    expect(warn).toHaveBeenCalledWith('[zoma-stripe-attribution]', 'SignupPaymentAttributionRefused');
    expect(replay.json).toHaveBeenCalledWith({ received: true });
  } finally {
    jest.restoreAllMocks();
  }
});
