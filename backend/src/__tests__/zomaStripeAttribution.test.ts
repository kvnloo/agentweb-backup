import Stripe from 'stripe';
import { handleWebhook } from '../controllers/stripeController';
import { monthlyCents, recordZomaStripeAttribution, zomaStripeAttributionLookups } from '../mcp/zomaBilling';
import { signupPaymentAttribution } from '../services/signupAttributionService';
import { stripeService } from '../services/stripeService';

jest.mock('../services/stripeService', () => ({ stripeService: { constructWebhookEvent: jest.fn() } }));
jest.mock('../services/serverSignalEmitter', () => ({ emitStripeSignals: jest.fn(), emitAccountSignal: jest.fn() }));
import { emitStripeSignals } from '../services/serverSignalEmitter';

const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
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
  ready: jest.fn(async () => true),
  paid: jest.fn(async () => {}), refunded: jest.fn(async () => {}), subscriptionEnded: jest.fn(async () => {}),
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
  jest.spyOn(zomaStripeAttributionLookups, 'retrieveCustomer').mockResolvedValue(await setup().retrieveCustomer() as never);
  jest.spyOn(signupPaymentAttribution, 'ready').mockResolvedValue(true);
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
    await settle();
    expect(paid).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[zoma-stripe-attribution]', 'TypeError');
    expect(valid.json).toHaveBeenCalledWith({ received: true });
    paid.mockResolvedValue({ ok: false });
    const replay = response();
    await handleWebhook(request(body), replay as never);
    await settle();
    expect(warn).toHaveBeenCalledWith('[zoma-stripe-attribution]', 'SignupPaymentAttributionRefused');
    expect(replay.json).toHaveBeenCalledWith({ received: true });
  } finally {
    jest.restoreAllMocks();
  }
});

it('does nothing, and makes no Stripe lookup, when nothing would be recorded (no connection key)', async () => {
  const deps = setup();
  deps.ready.mockResolvedValue(false);
  await recordZomaStripeAttribution(event('payment_intent.succeeded', payment), deps);
  await recordZomaStripeAttribution(event('refund.created', refund), deps);
  expect(deps.retrieveCustomer).not.toHaveBeenCalled();
  expect(deps.retrievePayment).not.toHaveBeenCalled();
  expect(deps.paid).not.toHaveBeenCalled();
});

it('reports a refund only from a live-mode event (the kit\'s refund row has no live flag), accepts a pyr_ refund id, and passes the time Stripe says it was paid', async () => {
  const deps = setup();
  await recordZomaStripeAttribution(event('refund.created', refund, false), deps);
  expect(deps.refunded).not.toHaveBeenCalled();
  await recordZomaStripeAttribution(event('refund.created', { ...refund, id: 'pyr_9' }), deps);
  expect(deps.refunded).toHaveBeenCalledWith(expect.objectContaining({ refundId: 'pyr_9' }));
  await recordZomaStripeAttribution({ ...event('payment_intent.succeeded', { ...payment, created: 1_000 }), created: 1_760_000_000 }, deps);
  expect(deps.paid).toHaveBeenCalledWith(expect.objectContaining({ paidAt: 1_760_000_000_000 })); // the event's time, not the PaymentIntent's own
  await recordZomaStripeAttribution({ ...event('payment_intent.succeeded', payment, true, 'evt_3'), created: 'soon' }, deps);
  expect((deps.paid.mock.calls[1] as unknown[])[0]).not.toHaveProperty('paidAt');
});

it('never delays the Stripe answer: a hung lookup still gets {received:true}; a payment or refund event never reaches the CRM mirror or the signal emitter', async () => {
  const stripe = new Stripe('sk_test_fixture');
  const key = 'local-signature-fixture';
  jest.mocked(stripeService.constructWebhookEvent).mockImplementation((body, signature) => stripe.webhooks.constructEvent(body, signature, key));
  jest.spyOn(signupPaymentAttribution, 'ready').mockResolvedValue(true);
  jest.spyOn(zomaStripeAttributionLookups, 'retrieveCustomer').mockImplementation(() => new Promise(() => {})); // Stripe never answers
  jest.spyOn(zomaStripeAttributionLookups, 'retrievePayment').mockImplementation(() => new Promise(() => {}));
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  const mirrorLines = () => [...warn.mock.calls, ...error.mock.calls].filter(([line]) => String(line).includes('[stripe->crm]')).length;
  const post = async (type: string, object: unknown) => {
    const body = JSON.stringify(event(type, object));
    const signature = stripe.webhooks.generateTestHeaderString({ payload: body, secret: key });
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await handleWebhook({ body: Buffer.from(body), headers: { 'stripe-signature': signature } } as never, res as never);
    return res;
  };
  try {
    for (const [type, object] of [['refund.created', refund], ['refund.updated', refund], ['charge.refund.updated', refund], ['payment_intent.succeeded', payment]] as const) {
      const res = await post(type, object);
      expect(res.json).toHaveBeenCalledWith({ received: true });
    }
    await settle();
    expect(emitStripeSignals).not.toHaveBeenCalled();
    expect(mirrorLines()).toBe(0); // the CRM mirror was never reached
  } finally {
    jest.restoreAllMocks();
  }
});

describe('ended subscriptions', () => {
  const item = (unit_amount: number | null, interval = 'month', extra = {}) => ({ quantity: 1, price: { unit_amount, recurring: { interval, interval_count: 1 } }, ...extra });
  const sub = { id: 'sub_1', object: 'subscription', currency: 'usd', metadata: { product: 'zoma_plan', userId: 'user_1' }, trial_end: 1_000_000, ended_at: 9_000_000,
    items: { data: [item(5000), item(null)] } }; // the plan and its metered overage

  it('reports a Zoma plan with its fixed monthly price and the same id on every delivery', async () => {
    const deps = setup();
    await recordZomaStripeAttribution(event('customer.subscription.deleted', sub), deps);
    await recordZomaStripeAttribution(event('customer.subscription.deleted', sub, true, 'evt_2'), deps);
    const payload = { accountId: 'user_1', subscriptionId: 'sub_1', monthlyAmount: 5000, currency: 'usd', livemode: true };
    expect(deps.subscriptionEnded.mock.calls).toEqual([[payload], [payload]]);
  });

  it.each([
    ['an Emma subscription', { ...sub, metadata: {} }],
    ['a trial that never converted', { ...sub, ended_at: 1_000_000 }],
    ['a subscription with no fixed price', { ...sub, items: { data: [item(null)] } }],
  ])('does not report %s', async (_what, object) => {
    const deps = setup();
    await recordZomaStripeAttribution(event('customer.subscription.deleted', object), deps);
    expect(deps.subscriptionEnded).not.toHaveBeenCalled();
  });

  it('turns any billing period into a month', () => {
    expect(monthlyCents([item(60000, 'year')])).toBe(5000);
    expect(monthlyCents([item(5000, 'month', { quantity: 3 })])).toBe(15000);
    expect(monthlyCents([{ price: { unit_amount: 15000, recurring: { interval: 'month', interval_count: 3 } } }])).toBe(5000);
    expect(monthlyCents(undefined)).toBeUndefined();
  });
});
