/**
 * ENG-3803: zoma_usage said "not started" to a paying customer when Stripe couldn't be read, showed an overage charge
 * without a plan or during the trial, and kept showing the last billing period of a plan that had ended.
 */
import type Stripe from 'stripe';
import { formatZomaBillingUsage, getZomaBillingConfig, getZomaBillingUsage, zomaBillingUsageFor, type ZomaBillingDeps, type ZomaBillingUsage } from '../mcp/zomaBilling';

const NOW = Date.parse('2026-12-26T12:00:00Z');
const sec = (iso: string) => Date.parse(iso) / 1000;
const THIS_MONTH = { start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z' };
const PLAN_PERIOD = { start: '2026-12-03T00:00:00.000Z', end: '2026-12-10T00:00:00.000Z' };

const sub = (status: string) => ({
  id: 'sub_1', status, created: sec(PLAN_PERIOD.start), trial_start: null, trial_end: null, latest_invoice: { id: 'in_1', status: 'paid' },
  cancel_at_period_end: false, metadata: { product: 'zoma_plan', userId: 'u1' },
  items: { data: [{ current_period_start: sec(PLAN_PERIOD.start), current_period_end: sec(PLAN_PERIOD.end) }] },
}) as unknown as Stripe.Subscription;

const read = async (listSubscriptions: () => Promise<Stripe.Subscription[]>, toolCalls = 6000) => {
  const getUsage = jest.fn().mockResolvedValue({ toolCalls });
  const deps = {
    config: () => getZomaBillingConfig({ ZOMA_BILLING_ENABLED: 'true' }),
    findCustomerId: async () => 'cus_1', listSubscriptions, getUsage, now: () => NOW,
  } as unknown as ZomaBillingDeps;
  const block = (await getZomaBillingUsage('u1', deps)) as ZomaBillingUsage;
  return { block, getUsage, text: formatZomaBillingUsage(block).join('\n'), chatgpt: formatZomaBillingUsage(block, { directoryClient: 'chatgpt' }).join('\n') };
};
const stripeDown = async () => { throw new Error('stripe down'); };

beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => jest.restoreAllMocks());

describe('ENG-3803 zoma_usage tells the truth about the plan', () => {
  it('says the plan could not be checked when Stripe cannot be read, and still counts the calls', async () => {
    const { block, text, chatgpt } = await read(stripeDown);
    expect(block).toMatchObject({ check_failed: true, used: 6000, overage_cents: 0 });
    for (const t of [text, chatgpt]) {
      expect(t).toContain('Zoma plan: Could not check the Zoma plan right now. Try zoma_status again shortly.');
      expect(t).toContain('6,000 of 5,000');
      expect(t).not.toMatch(/not started|not active|\$/);
    }
    const forChatgpt = zomaBillingUsageFor(block, { directoryClient: 'chatgpt' });
    expect(forChatgpt).toMatchObject({ check_failed: true });
    expect(JSON.stringify(forChatgpt)).not.toMatch(/cents/);
  });

  it('shows no overage charge without a plan', async () => {
    const { block, text } = await read(async () => []);
    expect(block).toMatchObject({ plan: 'none', period: THIS_MONTH, overage: 1000, overage_cents: 0 });
    expect(block).not.toHaveProperty('check_failed');
    expect(text).toContain('Zoma plan: not started (reads and drafts are free)');
    expect(text).not.toContain('Overage');
  });

  it.each(['canceled', 'incomplete_expired'])('counts this month, with no charge, once the plan is %s', async (status) => {
    const { block, getUsage, text } = await read(async () => [sub(status)]);
    expect(block).toMatchObject({ plan: status, period: THIS_MONTH, overage_cents: 0 });
    expect(getUsage).toHaveBeenCalledWith('u1', THIS_MONTH);
    expect(text).not.toContain('Overage');
  });

  it('counts the trial period, with no charge: Stripe does not bill usage recorded during a trial', async () => {
    const { block, text } = await read(async () => [sub('trialing')]);
    expect(block).toMatchObject({ plan: 'trialing', period: PLAN_PERIOD, used: 6000, overage: 1000, overage_cents: 0 });
    expect(text).toContain('Zoma plan: trialing');
    expect(text).not.toContain('Overage');
  });

  it.each(['active', 'past_due', 'unpaid'])('is unchanged for a plan that is %s', async (status) => {
    const { block, text } = await read(async () => [sub(status)]);
    expect(block).toEqual({
      plan: status, period: PLAN_PERIOD, included: 5000, used: 6000, overage: 1000, overage_cents: 1000, overage_cents_per_call: 1, plan_price_cents: 5000,
    });
    expect(text).toContain('  Overage: 1,000 calls × 1¢ = $10');
  });
});
