/**
 * ENG-3313 (child of ENG-2885): pure eligibility evaluator for a time-boxed Zoma promotional
 * offer (e.g. the Black Friday offer). No I/O, no Stripe, no persistence — callers supply the
 * user state, the offer window, and the clock.
 *
 * Window semantics: [startsAt, endsAt) — `now === startsAt` is active, `now === endsAt` is expired.
 * Fails closed: existing subscribers, prior redeemers, and unparseable/inverted windows never get
 * the discount.
 */
export type PromoOfferVerdict =
  | 'eligible'
  | 'ineligible_existing_user'
  | 'ineligible_already_redeemed'
  | 'expired'
  | 'not_yet_active'
  | 'invalid_window';

export interface PromoOfferWindow {
  /** ISO-8601 with explicit offset, or epoch ms. Inclusive. */
  startsAt: string | number;
  /** ISO-8601 with explicit offset, or epoch ms. Exclusive. */
  endsAt: string | number;
}

export interface PromoOfferUserState {
  /** True when the user has (or had) a paid subscription. */
  isExistingSubscriber: boolean;
  /** True when the user already redeemed this offer. */
  hasRedeemedOffer: boolean;
}

export interface PromoOfferEvaluation {
  eligible: boolean;
  verdict: PromoOfferVerdict;
}

const OFFSET_ISO = /T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function toEpochMs(value: string | number): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  // An explicit offset is required: a local or date-only value would shift the window by hours.
  if (typeof value !== 'string' || !OFFSET_ISO.test(value)) return NaN;
  return Date.parse(value);
}

const result = (verdict: PromoOfferVerdict): PromoOfferEvaluation => ({
  eligible: verdict === 'eligible',
  verdict,
});

export function evaluatePromoOfferEligibility(
  user: PromoOfferUserState,
  window: PromoOfferWindow,
  now: number = Date.now(),
): PromoOfferEvaluation {
  const start = toEpochMs(window.startsAt);
  const end = toEpochMs(window.endsAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !Number.isFinite(now)) {
    return result('invalid_window');
  }
  // User-state checks come first: they are permanent, the window state is transient.
  // Strict `!== false` so a missing/undefined flag fails closed.
  if (user?.hasRedeemedOffer !== false) return result('ineligible_already_redeemed');
  if (user?.isExistingSubscriber !== false) return result('ineligible_existing_user');
  if (now < start) return result('not_yet_active');
  if (now >= end) return result('expired');
  return result('eligible');
}
