import { evaluatePromoOfferEligibility } from '../services/zomaPromoOfferEligibility';

const window = { startsAt: '2026-11-27T08:00:00Z', endsAt: '2026-12-01T08:00:00Z' };
const start = Date.parse(window.startsAt);
const end = Date.parse(window.endsAt);
const newUser = { isExistingSubscriber: false, hasRedeemedOffer: false };

describe('ENG-3313 Zoma promo offer eligibility', () => {
  it('AC1: new user inside the window is eligible', () => {
    expect(evaluatePromoOfferEligibility(newUser, window, start + 1000)).toEqual({ eligible: true, verdict: 'eligible' });
  });

  it('AC1: before start is not_yet_active, after end is expired', () => {
    expect(evaluatePromoOfferEligibility(newUser, window, start - 1).verdict).toBe('not_yet_active');
    expect(evaluatePromoOfferEligibility(newUser, window, end + 1).verdict).toBe('expired');
  });

  it('AC2: startsAt is inclusive, endsAt is exclusive', () => {
    expect(evaluatePromoOfferEligibility(newUser, window, start).verdict).toBe('eligible');
    expect(evaluatePromoOfferEligibility(newUser, window, end - 1).verdict).toBe('eligible');
    expect(evaluatePromoOfferEligibility(newUser, window, end)).toEqual({ eligible: false, verdict: 'expired' });
  });

  it('AC2: epoch-ms windows behave identically to ISO windows', () => {
    expect(evaluatePromoOfferEligibility(newUser, { startsAt: start, endsAt: end }, start).verdict).toBe('eligible');
    expect(evaluatePromoOfferEligibility(newUser, { startsAt: start, endsAt: end }, end).verdict).toBe('expired');
  });

  it('AC3: existing subscriber fails closed with a reason code even inside the window', () => {
    expect(
      evaluatePromoOfferEligibility({ isExistingSubscriber: true, hasRedeemedOffer: false }, window, start),
    ).toEqual({ eligible: false, verdict: 'ineligible_existing_user' });
  });

  it('AC3: prior redemption fails closed and takes precedence', () => {
    expect(
      evaluatePromoOfferEligibility({ isExistingSubscriber: true, hasRedeemedOffer: true }, window, start),
    ).toEqual({ eligible: false, verdict: 'ineligible_already_redeemed' });
    expect(evaluatePromoOfferEligibility({ isExistingSubscriber: false, hasRedeemedOffer: true }, window, start).eligible).toBe(false);
  });

  it('AC3: missing user flags fail closed', () => {
    expect(evaluatePromoOfferEligibility({} as any, window, start).eligible).toBe(false);
    expect(evaluatePromoOfferEligibility({ hasRedeemedOffer: false } as any, window, start).verdict).toBe('ineligible_existing_user');
  });

  it('fails closed on invalid windows', () => {
    for (const w of [
      { startsAt: '2026-11-27', endsAt: window.endsAt },
      { startsAt: '2026-11-27T08:00:00', endsAt: window.endsAt },
      { startsAt: 'garbage', endsAt: window.endsAt },
      { startsAt: window.endsAt, endsAt: window.startsAt },
      { startsAt: window.startsAt, endsAt: window.startsAt },
      { startsAt: NaN, endsAt: end },
    ]) {
      expect(evaluatePromoOfferEligibility(newUser, w as any, start + 1)).toEqual({ eligible: false, verdict: 'invalid_window' });
    }
  });

  it('is deterministic for a fixed clock', () => {
    const a = evaluatePromoOfferEligibility(newUser, window, start + 5);
    const b = evaluatePromoOfferEligibility(newUser, window, start + 5);
    expect(a).toEqual(b);
  });
});
