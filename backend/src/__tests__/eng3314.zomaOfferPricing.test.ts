import {
  resolveZomaOfferPricing, zomaOfferDisplay, zomaOfferCheckoutDiscount, zomaCheckoutChargeCents,
  ZomaOfferPlan,
} from '../mcp/zomaOffer';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const base = { id: 'bf2026', currency: 'usd', startsAt: '2026-11-27T00:00:00Z', endsAt: '2026-12-02T00:00:00Z', plans: ['plan', 'trial_fee'] };

const FIXTURES: Array<{ plan: ZomaOfferPlan; listCents: number; currency: string }> = [
  { plan: 'plan', listCents: 5000, currency: 'usd' },
  { plan: 'plan', listCents: 4999, currency: 'usd' },
  { plan: 'trial_fee', listCents: 100, currency: 'usd' },
  { plan: 'plan', listCents: 5000, currency: 'eur' },
];
const OFFERS = [
  { ...base, percentOff: 50 },
  { ...base, percentOff: 33 },
  { ...base, amountOffCents: 1000 },
  { ...base, amountOffCents: 99999 },
];

function bothSides(plan: ZomaOfferPlan, listCents: number, currency: string, offer: unknown, now = NOW) {
  const p = resolveZomaOfferPricing({ plan, listCents, currency, offer, now });
  const display = zomaOfferDisplay(p);
  const discount = zomaOfferCheckoutDiscount(p);
  return { p, display, discount, checkout: zomaCheckoutChargeCents(listCents, discount) };
}

describe('ENG-3314 zoma offer display/checkout consistency', () => {
  it.each(FIXTURES.flatMap((f) => OFFERS.map((o) => [f, o] as const)))('display == checkout for %j / %j', (f, o) => {
    const { p, display, discount, checkout } = bothSides(f.plan, f.listCents, f.currency, o);
    expect(display.price_cents).toBe(checkout);
    expect(checkout).toBeGreaterThanOrEqual(0);
    expect(display.price_cents).toBeLessThanOrEqual(f.listCents);
    if (f.currency === 'usd') {
      expect(p.reason).toBe('applied');
      expect(discount?.currency).toBe('usd');
      expect(display.offer_id).toBe('bf2026');
    } else {
      expect(p.reason).toBe('currency_ineligible');
      expect(discount).toBeNull();
    }
  });

  it('computes concrete amounts', () => {
    expect(bothSides('plan', 5000, 'usd', { ...base, percentOff: 50 }).checkout).toBe(2500);
    expect(bothSides('plan', 5000, 'usd', { ...base, amountOffCents: 99999 }).checkout).toBe(0);
  });

  it.each([
    ['expired', { ...base, percentOff: 50 }, Date.parse('2026-12-02T00:00:00Z')],
    ['not_started', { ...base, percentOff: 50 }, Date.parse('2026-11-26T23:59:59Z')],
    ['plan_ineligible', { ...base, percentOff: 50, plans: ['trial_fee'] }, NOW],
    ['no_offer', undefined, NOW],
  ])('%s falls back identically to list price', (reason, offer, now) => {
    const { p, display, discount, checkout } = bothSides('plan', 5000, 'usd', offer, now as number);
    expect(p.reason).toBe(reason);
    expect(discount).toBeNull();
    expect(display).toEqual({ list_cents: 5000, price_cents: 5000 });
    expect(checkout).toBe(5000);
  });

  it.each([
    ['null-ish fields', { id: '', percentOff: 50, currency: 'usd', startsAt: base.startsAt, endsAt: base.endsAt, plans: ['plan'] }],
    ['both discounts', { ...base, percentOff: 10, amountOffCents: 100 }],
    ['no discount', { ...base }],
    ['pct > 100', { ...base, percentOff: 150 }],
    ['fractional pct', { ...base, percentOff: 12.5 }],
    ['negative amount', { ...base, amountOffCents: -5 }],
    ['string amount', { ...base, amountOffCents: '500' }],
    ['bad dates', { ...base, percentOff: 50, endsAt: 'soon' }],
    ['end before start', { ...base, percentOff: 50, endsAt: base.startsAt }],
    ['unknown plan', { ...base, percentOff: 50, plans: ['enterprise'] }],
    ['empty plans', { ...base, percentOff: 50, plans: [] }],
    ['uppercase currency', { ...base, percentOff: 50, currency: 'USD' }],
    ['array', [1, 2]],
    ['string', 'bf2026'],
  ])('malformed (%s) fails closed without throwing', (_label, offer) => {
    let r: ReturnType<typeof bothSides> | undefined;
    expect(() => { r = bothSides('plan', 5000, 'usd', offer); }).not.toThrow();
    expect(r!.p.reason).toBe('malformed');
    expect(r!.discount).toBeNull();
    expect(r!.display.price_cents).toBe(5000);
    expect(r!.checkout).toBe(5000);
  });
});
