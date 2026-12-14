/**
 * ENG-3314 (ENG-2885.2): one resolver for Zoma promotional offer pricing.
 *
 * Display surfaces (zoma_status, paywall text) and the Checkout payload must quote the same
 * number. Both read `resolveZomaOfferPricing`, then project it with `zomaOfferDisplay` /
 * `zomaOfferCheckoutDiscount`, so they cannot drift. Pure: no Stripe, no DynamoDB, no env reads.
 * Not wired into live checkout yet (dark); the parent issue owns switching an offer on.
 *
 * Fail-closed rule: anything malformed, missing, expired, not yet started, wrong plan or wrong
 * currency resolves to standard list pricing with discount 0 and a reason — never a throw.
 */

export type ZomaOfferPlan = 'plan' | 'trial_fee';

export interface ZomaOfferConfig {
  id: string;
  /** Whole percent off, 1–100. Exactly one of percentOff / amountOffCents. */
  percentOff?: number;
  amountOffCents?: number;
  /** Lowercase ISO currency; the offer applies only to this currency. */
  currency: string;
  /** ISO timestamps; startsAt inclusive, endsAt exclusive. */
  startsAt: string;
  endsAt: string;
  plans: ZomaOfferPlan[];
}

export type ZomaOfferReason =
  | 'applied'
  | 'no_offer'
  | 'malformed'
  | 'not_started'
  | 'expired'
  | 'plan_ineligible'
  | 'currency_ineligible';

export interface ZomaOfferPricing {
  plan: ZomaOfferPlan;
  currency: string;
  listCents: number;
  discountCents: number;
  chargeCents: number;
  offerId: string | null;
  reason: ZomaOfferReason;
}

const PLANS: ZomaOfferPlan[] = ['plan', 'trial_fee'];
const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n);

/** Validate untrusted offer config. Returns null for anything not exactly well-formed. */
export function parseZomaOfferConfig(raw: unknown): ZomaOfferConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id.trim()) return null;
  const hasPct = r.percentOff !== undefined;
  const hasAmt = r.amountOffCents !== undefined;
  if (hasPct === hasAmt) return null;
  if (hasPct && !(isInt(r.percentOff) && r.percentOff >= 1 && r.percentOff <= 100)) return null;
  if (hasAmt && !(isInt(r.amountOffCents) && r.amountOffCents >= 1)) return null;
  if (typeof r.currency !== 'string' || !/^[a-z]{3}$/.test(r.currency)) return null;
  if (typeof r.startsAt !== 'string' || typeof r.endsAt !== 'string') return null;
  const start = Date.parse(r.startsAt);
  const end = Date.parse(r.endsAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  if (!Array.isArray(r.plans) || r.plans.length === 0 || !r.plans.every((p) => PLANS.includes(p as ZomaOfferPlan))) return null;
  return {
    id: r.id.trim(),
    ...(hasPct ? { percentOff: r.percentOff as number } : { amountOffCents: r.amountOffCents as number }),
    currency: r.currency,
    startsAt: r.startsAt,
    endsAt: r.endsAt,
    plans: [...new Set(r.plans as ZomaOfferPlan[])],
  };
}

export function resolveZomaOfferPricing(input: {
  plan: ZomaOfferPlan;
  listCents: number;
  currency: string;
  offer: unknown;
  now: number;
}): ZomaOfferPricing {
  const { plan, currency, now } = input;
  const listCents = isInt(input.listCents) && input.listCents >= 0 ? input.listCents : 0;
  const standard = (reason: ZomaOfferReason): ZomaOfferPricing =>
    ({ plan, currency, listCents, discountCents: 0, chargeCents: listCents, offerId: null, reason });
  if (input.offer === undefined || input.offer === null) return standard('no_offer');
  const offer = parseZomaOfferConfig(input.offer);
  if (!offer) return standard('malformed');
  if (!Number.isFinite(now) || now < Date.parse(offer.startsAt)) return standard('not_started');
  if (now >= Date.parse(offer.endsAt)) return standard('expired');
  if (!offer.plans.includes(plan)) return standard('plan_ineligible');
  if (offer.currency !== currency) return standard('currency_ineligible');
  const raw = offer.percentOff !== undefined
    ? Math.round((listCents * offer.percentOff) / 100)
    : offer.amountOffCents!;
  const discountCents = Math.min(listCents, raw);
  return { plan, currency, listCents, discountCents, chargeCents: listCents - discountCents, offerId: offer.id, reason: 'applied' };
}

/** Numbers a display surface quotes. */
export function zomaOfferDisplay(p: ZomaOfferPricing): { list_cents: number; price_cents: number; offer_id?: string } {
  return { list_cents: p.listCents, price_cents: p.chargeCents, ...(p.offerId ? { offer_id: p.offerId } : {}) };
}

/**
 * Checkout discount for a line item: a Stripe `amount_off` coupon spec, or none.
 * Always an absolute amount so Stripe's own rounding cannot diverge from the display.
 */
export function zomaOfferCheckoutDiscount(p: ZomaOfferPricing):
  { amount_off: number; currency: string; metadata: { offer_id: string; plan: ZomaOfferPlan } } | null {
  if (!p.offerId || p.discountCents <= 0) return null;
  return { amount_off: p.discountCents, currency: p.currency, metadata: { offer_id: p.offerId, plan: p.plan } };
}

/** What Checkout would charge for the line item, derived only from the checkout projection. */
export function zomaCheckoutChargeCents(listCents: number, discount: ReturnType<typeof zomaOfferCheckoutDiscount>): number {
  return Math.max(0, listCents - (discount?.amount_off ?? 0));
}
