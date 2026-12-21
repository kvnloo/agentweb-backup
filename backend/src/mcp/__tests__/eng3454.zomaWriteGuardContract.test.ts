/**
 * ENG-3454: contract for the provider-neutral Zoma write guard (zomaWriteGuard.ts).
 *
 * Every Zoma write on every ad platform goes preview -> preview_token -> confirm. These tests pin
 * the guard itself, with no toolkit in between: a token confirms only the same user, the same
 * arguments and the same preview, only until it expires, and only once.
 *
 * Pure: no network, no database, no timers. Time is passed in.
 */
import {
  InMemoryConsumedTokenStore,
  PREVIEW_TOKEN_TTL_MS,
  consumePreviewToken,
  consumeToken,
  previewFingerprint,
  previewResponse,
  previewTokenMatches,
  signPreviewToken,
  stableStringify,
} from '../zomaWriteGuard';

const NOW = 1_800_000_000_000;
const SECRET = 'test-secret-not-a-real-key';
const USER = 'user-1';
const EXP = NOW + PREVIEW_TOKEN_TTL_MS;

const write = () => ({
  tool: 'ads_update_campaign',
  args: { campaign_id: '120001', daily_budget: 5000, status: 'PAUSED', targeting: { countries: ['US', 'CA'], age_min: 25 } },
  shown: { name: 'Spring sale', current_budget: 2500 },
});

/** The same payload, typed loosely so a test can change, add or remove any field. */
type Draft = {
  tool: string;
  args: Record<string, unknown> & { targeting: { countries: string[]; age_min: number } };
  shown: Record<string, unknown>;
};
const draft = (): Draft => write();

describe('ENG-3454 stableStringify', () => {
  it('ignores key order at every depth', () => {
    const a = { b: 1, a: { y: [{ q: 1, p: 2 }], x: 'v' } };
    const b = { a: { x: 'v', y: [{ p: 2, q: 1 }] }, b: 1 };
    expect(stableStringify(a)).toBe(stableStringify(b));
    expect(stableStringify(a)).toBe('{"a":{"x":"v","y":[{"p":2,"q":1}]},"b":1}');
  });

  it('keeps array order, because order in a list is part of the write', () => {
    expect(stableStringify({ ids: ['1', '2'] })).not.toBe(stableStringify({ ids: ['2', '1'] }));
  });

  it('drops undefined members but keeps null, zero, false and empty string as values', () => {
    expect(stableStringify({ a: 1, b: undefined })).toBe(stableStringify({ a: 1 }));
    const distinct = [{ a: 1 }, { a: 1, b: null }, { a: 1, b: 0 }, { a: 1, b: false }, { a: 1, b: '' }].map(stableStringify);
    expect(new Set(distinct).size).toBe(distinct.length);
  });

  it('does not confuse a number with the same digits as a string', () => {
    expect(stableStringify({ budget: 5000 })).not.toBe(stableStringify({ budget: '5000' }));
  });

  it('serializes a missing top-level value instead of throwing', () => {
    expect(stableStringify(undefined)).toBe('null');
    expect(stableStringify(null)).toBe('null');
  });
});

describe('ENG-3454 previewFingerprint', () => {
  it('is a sha256 hex digest that does not depend on key order', () => {
    const w = write();
    const reordered = { shown: { current_budget: 2500, name: 'Spring sale' }, args: { ...w.args }, tool: w.tool };
    expect(previewFingerprint(w)).toMatch(/^[0-9a-f]{64}$/);
    expect(previewFingerprint(reordered)).toBe(previewFingerprint(w));
  });

  it.each([
    ['a changed argument value', (w: Draft) => { w.args.daily_budget = 50000; }],
    ['a changed argument type', (w: Draft) => { w.args.daily_budget = '5000'; }],
    ['an added argument', (w: Draft) => { w.args.bid_strategy = 'LOWEST_COST'; }],
    ['a removed argument', (w: Draft) => { delete w.args.status; }],
    ['a different target object', (w: Draft) => { w.args.campaign_id = '120002'; }],
    ['a nested change', (w: Draft) => { w.args.targeting.age_min = 18; }],
    ['a reordered list', (w: Draft) => { w.args.targeting.countries.reverse(); }],
    ['a different tool', (w: Draft) => { w.tool = 'ads_delete_campaign'; }],
    ['a different preview shown to the user', (w: Draft) => { w.shown.current_budget = 9999; }],
  ])('changes with %s', (_label, mutate) => {
    const changed = draft();
    mutate(changed);
    expect(previewFingerprint(changed)).not.toBe(previewFingerprint(write()));
  });
});

describe('ENG-3454 preview token signing and verification', () => {
  const fp = previewFingerprint(write());
  const token = signPreviewToken(SECRET, USER, EXP, fp);

  it('signs deterministically as v1.<expiry>.<mac>', () => {
    expect(signPreviewToken(SECRET, USER, EXP, fp)).toBe(token);
    const parts = token.split('.');
    expect(parts).toHaveLength(3);
    expect(parts[0]).toBe('v1');
    expect(parts[1]).toBe(String(EXP));
    expect(parts[2]).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('accepts the token for the same user, secret and payload before it expires', () => {
    expect(previewTokenMatches(token, SECRET, USER, fp, NOW)).toBe(true);
    expect(previewTokenMatches(token, SECRET, USER, previewFingerprint(write()), EXP - 1)).toBe(true);
  });

  it('rejects the token at and after its expiry', () => {
    expect(previewTokenMatches(token, SECRET, USER, fp, EXP)).toBe(false);
    expect(previewTokenMatches(token, SECRET, USER, fp, EXP + 1)).toBe(false);
  });

  it('rejects the token for another user, another secret or another payload', () => {
    expect(previewTokenMatches(token, SECRET, 'user-2', fp, NOW)).toBe(false);
    expect(previewTokenMatches(token, 'other-secret', USER, fp, NOW)).toBe(false);
    const changed = write();
    changed.args.daily_budget = 50000;
    expect(previewTokenMatches(token, SECRET, USER, previewFingerprint(changed), NOW)).toBe(false);
  });

  it('rejects a token whose expiry was pushed out while keeping the signature', () => {
    const [v, , mac] = token.split('.');
    expect(previewTokenMatches(`${v}.${EXP + PREVIEW_TOKEN_TTL_MS}.${mac}`, SECRET, USER, fp, NOW)).toBe(false);
    // An expired token cannot be revived the same way.
    expect(previewTokenMatches(`${v}.${EXP + PREVIEW_TOKEN_TTL_MS}.${mac}`, SECRET, USER, fp, EXP + 1)).toBe(false);
  });

  it('rejects a token with an altered, truncated or extended signature', () => {
    const [v, exp, mac] = token.split('.');
    const flipped = (mac[0] === 'A' ? 'B' : 'A') + mac.slice(1);
    expect(previewTokenMatches(`${v}.${exp}.${flipped}`, SECRET, USER, fp, NOW)).toBe(false);
    expect(previewTokenMatches(`${v}.${exp}.${mac.slice(0, -1)}`, SECRET, USER, fp, NOW)).toBe(false);
    expect(previewTokenMatches(`${v}.${exp}.${mac}x`, SECRET, USER, fp, NOW)).toBe(false);
    expect(previewTokenMatches(`${token}.extra`, SECRET, USER, fp, NOW)).toBe(false);
    expect(previewTokenMatches(`${v}.${exp}.`, SECRET, USER, fp, NOW)).toBe(false);
    expect(previewTokenMatches(`${v}.${exp}`, SECRET, USER, fp, NOW)).toBe(false);
  });

  it('rejects another version and any other spelling of the same expiry', () => {
    const [, exp, mac] = token.split('.');
    expect(previewTokenMatches(`v2.${exp}.${mac}`, SECRET, USER, fp, NOW)).toBe(false);
    expect(previewTokenMatches(`V1.${exp}.${mac}`, SECRET, USER, fp, NOW)).toBe(false);
    for (const spelled of [`0${exp}`, `+${exp}`, ` ${exp}`, `${exp} `, `0x${EXP.toString(16)}`, `${EXP / 1000}e3`]) {
      expect(Number(spelled)).toBe(EXP); // same number, different text
      expect(previewTokenMatches(`v1.${spelled}.${mac}`, SECRET, USER, fp, NOW)).toBe(false);
    }
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a number', EXP],
    ['an object', { token: 'v1' }],
    ['an array holding the token', ['placeholder']],
    ['an empty string', ''],
    ['dots only', '..'],
    ['a non-numeric expiry', 'v1.soon.abc'],
    ['an infinite expiry', 'v1.Infinity.abc'],
    ['an unsafe integer expiry', 'v1.9007199254740993.abc'],
    ['a negative expiry', 'v1.-1.abc'],
  ])('fails closed without throwing for %s', (_label, bad) => {
    expect(() => previewTokenMatches(bad, SECRET, USER, fp, NOW)).not.toThrow();
    expect(previewTokenMatches(bad, SECRET, USER, fp, NOW)).toBe(false);
  });

  it('a token signed for one payload does not confirm any single-field change to it', () => {
    const mutations: Array<(w: Draft) => void> = [
      (w) => { w.args.campaign_id = '120002'; },
      (w) => { w.args.daily_budget = 5001; },
      (w) => { w.args.status = 'ACTIVE'; },
      (w) => { w.args.targeting.countries.push('GB'); },
      (w) => { w.tool = 'ads_delete_campaign'; },
      (w) => { w.shown.name = 'Other campaign'; },
    ];
    for (const mutate of mutations) {
      const changed = draft();
      mutate(changed);
      expect(previewTokenMatches(token, SECRET, USER, previewFingerprint(changed), NOW)).toBe(false);
    }
  });
});

describe('ENG-3454 previewResponse', () => {
  it('returns an unsent PREVIEW whose token lasts exactly PREVIEW_TOKEN_TTL_MS', () => {
    const fp = previewFingerprint(write());
    const res = previewResponse({ secret: SECRET, userId: USER, now: NOW, fingerprint: fp, preview: 'Set budget to $50/day' });
    expect(PREVIEW_TOKEN_TTL_MS).toBe(15 * 60 * 1000);
    expect(res.next_step).toContain('15 minutes');
    expect(res.status).toBe('PREVIEW');
    expect(res.success).toBe(false);
    expect(res.preview).toBe('Set budget to $50/day');
    expect(res.expires_at).toBe(new Date(NOW + PREVIEW_TOKEN_TTL_MS).toISOString());
    expect(previewTokenMatches(res.preview_token, SECRET, USER, fp, NOW + PREVIEW_TOKEN_TTL_MS - 1)).toBe(true);
    expect(previewTokenMatches(res.preview_token, SECRET, USER, fp, NOW + PREVIEW_TOKEN_TTL_MS)).toBe(false);
    expect(previewTokenMatches(res.preview_token, SECRET, 'user-2', fp, NOW)).toBe(false);
  });
});

describe('ENG-3454 single-use consumption', () => {
  const fp = previewFingerprint(write());
  const token = signPreviewToken(SECRET, USER, EXP, fp);
  const other = signPreviewToken(SECRET, 'user-2', EXP, fp);

  it('InMemoryConsumedTokenStore: the first consume succeeds and every later one fails', async () => {
    const store = new InMemoryConsumedTokenStore();
    expect(await store.consume(token, EXP, NOW)).toBe(true);
    expect(await store.consume(token, EXP, NOW)).toBe(false);
    expect(await store.consume(token, EXP, EXP - 1)).toBe(false);
    // a different token is not affected
    expect(await store.consume(other, EXP, NOW)).toBe(true);
  });

  it('InMemoryConsumedTokenStore: refuses a token that is already expired, even on first use', async () => {
    const store = new InMemoryConsumedTokenStore();
    expect(await store.consume(token, EXP, EXP)).toBe(false);
    expect(await store.consume(token, EXP, EXP + 1)).toBe(false);
  });

  it('consumePreviewToken (Map): single use, and expired claims are pruned', () => {
    const consumed = new Map<string, number>();
    expect(consumePreviewToken(consumed, token, NOW)).toBe(true);
    expect(consumePreviewToken(consumed, token, NOW + 1)).toBe(false);
    expect(consumed.get(token)).toBe(EXP);
    const later = signPreviewToken(SECRET, USER, EXP + 60_000, fp);
    expect(consumePreviewToken(consumed, later, EXP)).toBe(true);
    expect(consumed.has(token)).toBe(false);
    expect(consumed.size).toBe(1);
  });

  it('verification alone does not stop a replay: only consumption does', async () => {
    const store = new InMemoryConsumedTokenStore();
    const res = previewResponse({ secret: SECRET, userId: USER, now: NOW, fingerprint: fp, preview: 'p' });
    const confirmAt = NOW + 1000;
    expect(previewTokenMatches(res.preview_token, SECRET, USER, fp, confirmAt)).toBe(true);
    expect(await consumeToken(store, res.preview_token, confirmAt)).toBe(true);
    // The replayed confirm still carries a valid signature, and is refused by the store.
    expect(previewTokenMatches(res.preview_token, SECRET, USER, fp, confirmAt + 1)).toBe(true);
    expect(await consumeToken(store, res.preview_token, confirmAt + 1)).toBe(false);
  });

  it('consumeToken reads the expiry from the token for both store kinds', async () => {
    const store = new InMemoryConsumedTokenStore();
    const map = new Map<string, number>();
    expect(await consumeToken(store, token, EXP)).toBe(false); // expired: the store reads EXP out of the token
    expect(await consumeToken(map, token, NOW)).toBe(true);
    expect(await consumeToken(map, token, NOW)).toBe(false);
  });
});
