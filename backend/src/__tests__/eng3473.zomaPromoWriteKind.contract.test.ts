/**
 * ENG-3473 — contract tests for zomaPromoOfferEligibility.ts (time-boxed promo eligibility) and
 * zomaWriteKind.ts (classification of an executed Zoma toolkit write). Pure: no I/O, no mocks.
 *
 * Contract note: zomaWriteKind is metering/scoreboard classification of writes that already
 * executed, with four kinds (create | edit | pause | approve). It has no read or destructive kind.
 * "Fails closed" there means an unknown or missing action is still counted as a write ('edit'),
 * never dropped and never promoted to the go-live 'approve' kind.
 */
import { evaluatePromoOfferEligibility } from '../services/zomaPromoOfferEligibility';
import { classifyZomaWrite, zomaWriteKindFor, ZOMA_WRITE_KINDS } from '../services/zomaWriteKind';

const START = '2026-11-27T08:00:00Z';
const END = '2026-12-01T08:00:00Z';
const startMs = Date.parse(START);
const endMs = Date.parse(END);
const newUser = { isExistingSubscriber: false, hasRedeemedOffer: false };
const win = { startsAt: START, endsAt: END };

describe('evaluatePromoOfferEligibility', () => {
  it('window is [start, end): start inclusive, end exclusive', () => {
    expect(evaluatePromoOfferEligibility(newUser, win, startMs - 1)).toEqual({ eligible: false, verdict: 'not_yet_active' });
    expect(evaluatePromoOfferEligibility(newUser, win, startMs)).toEqual({ eligible: true, verdict: 'eligible' });
    expect(evaluatePromoOfferEligibility(newUser, win, endMs - 1)).toEqual({ eligible: true, verdict: 'eligible' });
    expect(evaluatePromoOfferEligibility(newUser, win, endMs)).toEqual({ eligible: false, verdict: 'expired' });
  });

  it('accepts epoch-ms windows and explicit non-Z offsets', () => {
    expect(evaluatePromoOfferEligibility(newUser, { startsAt: startMs, endsAt: endMs }, startMs).verdict).toBe('eligible');
    expect(evaluatePromoOfferEligibility(newUser, { startsAt: '2026-11-27T00:00:00-08:00', endsAt: END }, startMs).verdict).toBe('eligible');
  });

  it.each([
    ['date-only start', { startsAt: '2026-11-27', endsAt: END }],
    ['local (offsetless) end', { startsAt: START, endsAt: '2026-12-01T08:00:00' }],
    ['garbage', { startsAt: 'soon', endsAt: END }],
    ['NaN epoch', { startsAt: NaN, endsAt: endMs }],
    ['Infinity epoch', { startsAt: startMs, endsAt: Infinity }],
    ['inverted', { startsAt: END, endsAt: START }],
    ['zero-length', { startsAt: START, endsAt: START }],
  ])('invalid window (%s) is never eligible', (_label, w) => {
    expect(evaluatePromoOfferEligibility(newUser, w as any, startMs)).toEqual({ eligible: false, verdict: 'invalid_window' });
  });

  it('a non-finite clock is an invalid evaluation', () => {
    expect(evaluatePromoOfferEligibility(newUser, win, NaN).verdict).toBe('invalid_window');
  });

  it('ineligible-account reasons win over window state, redeemed before existing', () => {
    const both = { isExistingSubscriber: true, hasRedeemedOffer: true };
    expect(evaluatePromoOfferEligibility(both, win, startMs).verdict).toBe('ineligible_already_redeemed');
    expect(evaluatePromoOfferEligibility({ ...newUser, isExistingSubscriber: true }, win, startMs - 1).verdict).toBe('ineligible_existing_user');
    expect(evaluatePromoOfferEligibility({ ...newUser, hasRedeemedOffer: true }, win, endMs).verdict).toBe('ineligible_already_redeemed');
  });

  it('fails closed on missing user state flags', () => {
    expect(evaluatePromoOfferEligibility({} as any, win, startMs).verdict).toBe('ineligible_already_redeemed');
    expect(evaluatePromoOfferEligibility({ hasRedeemedOffer: false } as any, win, startMs).verdict).toBe('ineligible_existing_user');
    expect(evaluatePromoOfferEligibility(undefined as any, win, startMs).eligible).toBe(false);
  });

  it('is deterministic for identical inputs', () => {
    const a = evaluatePromoOfferEligibility(newUser, win, startMs + 1000);
    const b = evaluatePromoOfferEligibility(newUser, win, startMs + 1000);
    expect(a).toEqual(b);
  });
});

describe('classifyZomaWrite', () => {
  it('exposes exactly the four write kinds', () => {
    expect([...ZOMA_WRITE_KINDS]).toEqual(['create', 'edit', 'pause', 'approve']);
  });

  it('an explicit valid writeKind wins over the action', () => {
    expect(classifyZomaWrite({ action: 'CREATE', writeKind: 'approve' })).toBe('approve');
    expect(classifyZomaWrite({ action: 'UPDATE', writeKind: 'pause' })).toBe('pause');
  });

  it.each(['CREATE', 'bulk_create', 'Upload_Image', 'UPLOAD_VIDEO', 'copy'])('create-family action %p is create (case-insensitive)', (action) => {
    expect(classifyZomaWrite({ action })).toBe('create');
  });

  it.each([
    ['unknown action', { action: 'FROBNICATE' }],
    ['missing action', {}],
    ['DELETE', { action: 'DELETE' }],
    ['invalid explicit writeKind', { action: 'UPDATE', writeKind: 'destroy' }],
    ['inherited-key writeKind', { action: 'UPDATE', writeKind: 'constructor' }],
  ])('%s falls back to a counted edit, never approve', (_l, event) => {
    expect(classifyZomaWrite(event as any)).toBe('edit');
  });
});

describe('zomaWriteKindFor', () => {
  it('UPDATE to the live status is the go-live approval (Meta ACTIVE default, Google ENABLED)', () => {
    expect(zomaWriteKindFor('update', { status: 'ACTIVE' })).toBe('approve');
    expect(zomaWriteKindFor('UPDATE', { status: 'ENABLED' }, 'ENABLED')).toBe('approve');
  });

  it('the other platform\'s live word is not an approval', () => {
    expect(zomaWriteKindFor('UPDATE', { status: 'ENABLED' })).toBe('edit');
    expect(zomaWriteKindFor('UPDATE', { status: 'ACTIVE' }, 'ENABLED')).toBe('edit');
  });

  it('UPDATE to PAUSED is pause; status is case-sensitive', () => {
    expect(zomaWriteKindFor('UPDATE', { status: 'PAUSED' })).toBe('pause');
    expect(zomaWriteKindFor('UPDATE', { status: 'active' })).toBe('edit');
  });

  it('a live status on a non-UPDATE action is classified by the action', () => {
    expect(zomaWriteKindFor('CREATE', { status: 'ACTIVE' })).toBe('create');
  });

  it.each([null, undefined, 'ACTIVE', 42, []])('non-object params %p never yield approve', (params) => {
    expect(zomaWriteKindFor('UPDATE', params)).toBe('edit');
  });

  it('unknown or non-string actions fail closed to edit', () => {
    expect(zomaWriteKindFor(undefined, { status: 'ACTIVE' })).toBe('edit');
    expect(zomaWriteKindFor({}, {})).toBe('edit');
  });
});
