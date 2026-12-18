/**
 * ENG-3458 (ENG-2912.bu) — contract tests for zomaOffer.ts and zomaToolDefinitions.ts.
 *
 * Pure: no network, no DynamoDB, no Stripe. Environment is passed in, never read from process.env,
 * except where a default argument reads it (restored after each test).
 *
 * Covers what eng3314.zomaOfferPricing.test.ts does not: window edges, the parser's normalisation,
 * list-price sanitisation, the checkout projection's guards, and the tool-definition schema shape.
 */
import {
  parseZomaOfferConfig, resolveZomaOfferPricing, zomaOfferDisplay, zomaOfferCheckoutDiscount, zomaCheckoutChargeCents,
} from '../zomaOffer';
import {
  zomaToolDefinitions, ZOMA_TOOL_NAMES, isZomaTool, isAudienceWriteRequest,
  AUDIENCE_TOOL_NAME, AUDIENCE_READ_ACTIONS, AUDIENCE_WRITE_ACTIONS,
  googleToolkitEnabled, xAdsToolkitEnabled, xAdsMediaEnabled, xAdsMediaEnabledForUser,
  linkedInAdsMode, linkedInAdsToolkitEnabled, linkedInAdsWritesEnabled, linkedInAdsHiddenFrom, linkedInAdsOfferedTo,
  youtubeAdsMode, youtubeAdsToolkitEnabled, youtubeAdsWritesEnabled,
} from '../zomaToolDefinitions';
import { annotateToolkitTools } from '../toolkitToolAnnotations';

interface Schema {
  type?: string;
  enum?: unknown[];
  description?: string;
  properties?: Record<string, Schema>;
  items?: Schema;
  required?: string[];
  additionalProperties?: boolean;
}
interface Def { name: string; description: string; inputSchema: Schema }
const defsFor = (google: boolean, xMedia: boolean): Def[] => zomaToolDefinitions(google, xMedia) as unknown as Def[];
const toolNamed = (defs: Def[], name: string): Def => {
  const found = defs.find((t) => t.name === name);
  if (!found) throw new Error(`tool ${name} is not defined`);
  return found;
};

const START = '2026-11-27T00:00:00Z';
const END = '2026-12-02T00:00:00Z';
const MID = Date.parse('2026-11-28T12:00:00Z');
const base = { id: 'bf2026', currency: 'usd', startsAt: START, endsAt: END, plans: ['plan', 'trial_fee'] };
const price = (offer: unknown, over: Partial<{ plan: 'plan' | 'trial_fee'; listCents: number; currency: string; now: number }> = {}) =>
  resolveZomaOfferPricing({ plan: 'plan', listCents: 5000, currency: 'usd', now: MID, offer, ...over });

describe('ENG-3458 zomaOffer: parser', () => {
  it('returns a normalised copy: trimmed id, de-duplicated plans, only the discount field that was given', () => {
    const raw = { ...base, id: '  bf2026 ', percentOff: 25, plans: ['plan', 'plan', 'trial_fee'], extra: 'dropped' };
    expect(parseZomaOfferConfig(raw)).toEqual({ id: 'bf2026', percentOff: 25, currency: 'usd', startsAt: START, endsAt: END, plans: ['plan', 'trial_fee'] });
    const amount = parseZomaOfferConfig({ ...base, amountOffCents: 700 });
    expect(amount).toEqual({ id: 'bf2026', amountOffCents: 700, currency: 'usd', startsAt: START, endsAt: END, plans: ['plan', 'trial_fee'] });
    expect(amount).not.toHaveProperty('percentOff');
  });

  it('accepts the edges of the percent range and the smallest amount', () => {
    expect(parseZomaOfferConfig({ ...base, percentOff: 1 })?.percentOff).toBe(1);
    expect(parseZomaOfferConfig({ ...base, percentOff: 100 })?.percentOff).toBe(100);
    expect(parseZomaOfferConfig({ ...base, amountOffCents: 1 })?.amountOffCents).toBe(1);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['number', 7],
    ['percent 0', { ...base, percentOff: 0 }],
    ['percent NaN', { ...base, percentOff: NaN }],
    ['percent Infinity', { ...base, percentOff: Infinity }],
    ['percent null beside an amount', { ...base, percentOff: null, amountOffCents: 100 }],
    ['amount 0', { ...base, amountOffCents: 0 }],
    ['amount fractional', { ...base, amountOffCents: 99.5 }],
    ['whitespace id', { ...base, id: '   ', percentOff: 10 }],
    ['numeric id', { ...base, id: 42, percentOff: 10 }],
    ['two-letter currency', { ...base, currency: 'us', percentOff: 10 }],
    ['currency with space', { ...base, currency: 'usd ', percentOff: 10 }],
    ['numeric startsAt', { ...base, startsAt: Date.parse(START), percentOff: 10 }],
    ['end before start', { ...base, startsAt: END, endsAt: START, percentOff: 10 }],
    ['plans not an array', { ...base, plans: 'plan', percentOff: 10 }],
    ['one unknown plan among known', { ...base, plans: ['plan', 'enterprise'], percentOff: 10 }],
  ])('rejects %s with null and no throw', (_label, raw) => {
    expect(parseZomaOfferConfig(raw)).toBeNull();
  });
});

describe('ENG-3458 zomaOffer: pricing', () => {
  it('window is start-inclusive and end-exclusive to the millisecond', () => {
    const offer = { ...base, percentOff: 50 };
    expect(price(offer, { now: Date.parse(START) - 1 }).reason).toBe('not_started');
    expect(price(offer, { now: Date.parse(START) }).reason).toBe('applied');
    expect(price(offer, { now: Date.parse(END) - 1 }).reason).toBe('applied');
    expect(price(offer, { now: Date.parse(END) }).reason).toBe('expired');
  });

  it.each([NaN, Infinity, -Infinity])('a clock value of %p never applies an offer', (now) => {
    const p = price({ ...base, percentOff: 50 }, { now });
    expect(p).toMatchObject({ discountCents: 0, chargeCents: 5000, offerId: null });
    expect(p.reason).not.toBe('applied');
  });

  it('null offer is no_offer, not malformed', () => {
    expect(price(null)).toEqual({ plan: 'plan', currency: 'usd', listCents: 5000, discountCents: 0, chargeCents: 5000, offerId: null, reason: 'no_offer' });
  });

  it('checks plan before currency, and the window before both', () => {
    const offer = { ...base, percentOff: 50, plans: ['trial_fee'] };
    expect(price(offer, { currency: 'eur' }).reason).toBe('plan_ineligible');
    expect(price(offer, { currency: 'eur', now: Date.parse(END) }).reason).toBe('expired');
  });

  it('rounds a percent discount to whole cents and keeps charge + discount equal to list', () => {
    expect(price({ ...base, percentOff: 33 }, { listCents: 4999 })).toMatchObject({ discountCents: 1650, chargeCents: 3349 });
    expect(price({ ...base, percentOff: 100 })).toMatchObject({ discountCents: 5000, chargeCents: 0, reason: 'applied' });
    for (const listCents of [0, 1, 99, 100, 4999, 5000, 123457]) {
      for (const percentOff of [1, 33, 50, 99, 100]) {
        const p = price({ ...base, percentOff }, { listCents });
        expect(Number.isInteger(p.discountCents)).toBe(true);
        expect(p.discountCents).toBeGreaterThanOrEqual(0);
        expect(p.chargeCents).toBeGreaterThanOrEqual(0);
        expect(p.chargeCents + p.discountCents).toBe(listCents);
      }
    }
  });

  it('caps an amount discount at the list price', () => {
    expect(price({ ...base, amountOffCents: 99999 }, { plan: 'trial_fee', listCents: 100 })).toMatchObject({ discountCents: 100, chargeCents: 0, offerId: 'bf2026' });
  });

  it.each([-1, 12.5, NaN, Infinity, '5000' as unknown as number, undefined as unknown as number])(
    'a list price of %p is treated as 0 and nothing is charged or discounted',
    (listCents) => {
      const p = price({ ...base, percentOff: 50 }, { listCents });
      expect(p).toMatchObject({ listCents: 0, discountCents: 0, chargeCents: 0 });
      expect(zomaOfferCheckoutDiscount(p)).toBeNull();
    },
  );

  it('reports the trimmed offer id on an applied offer', () => {
    expect(price({ ...base, id: ' bf2026 ', percentOff: 10 }).offerId).toBe('bf2026');
  });
});

describe('ENG-3458 zomaOffer: display and checkout projections', () => {
  it('display omits offer_id when no offer applied and carries it when one did', () => {
    expect(zomaOfferDisplay(price(undefined))).toEqual({ list_cents: 5000, price_cents: 5000 });
    expect(zomaOfferDisplay(price({ ...base, percentOff: 50 }))).toEqual({ list_cents: 5000, price_cents: 2500, offer_id: 'bf2026' });
  });

  it('checkout discount is an absolute amount with the offer and plan in metadata, and nothing else', () => {
    expect(zomaOfferCheckoutDiscount(price({ ...base, percentOff: 50 }, { plan: 'trial_fee', listCents: 100 })))
      .toEqual({ amount_off: 50, currency: 'usd', metadata: { offer_id: 'bf2026', plan: 'trial_fee' } });
  });

  it('checkout discount is null when the applied discount is zero or there is no offer id', () => {
    const zero = price({ ...base, percentOff: 1 }, { listCents: 10 });
    expect(zero).toMatchObject({ reason: 'applied', discountCents: 0 });
    expect(zomaOfferCheckoutDiscount(zero)).toBeNull();
    expect(zomaOfferCheckoutDiscount({ ...price({ ...base, percentOff: 50 }), offerId: null })).toBeNull();
  });

  it('checkout charge never goes below zero and equals list when there is no discount', () => {
    expect(zomaCheckoutChargeCents(5000, null)).toBe(5000);
    expect(zomaCheckoutChargeCents(100, { amount_off: 500, currency: 'usd', metadata: { offer_id: 'x', plan: 'plan' } })).toBe(0);
  });
});

describe('ENG-3458 zomaToolDefinitions: feature switches', () => {
  it.each([
    ['google', googleToolkitEnabled, 'ZOMA_GOOGLE_ENABLED'],
    ['x ads', xAdsToolkitEnabled, 'ZOMA_X_ADS_ENABLED'],
    ['x ads media', xAdsMediaEnabled, 'ZOMA_X_ADS_MEDIA_ENABLED'],
  ] as const)('%s is on only for the exact value "true"', (_label, fn, name) => {
    expect(fn({ [name]: 'true' })).toBe(true);
    for (const v of ['TRUE', 'True', '1', 'yes', ' true', 'true ', '']) expect(fn({ [name]: v })).toBe(false);
    expect(fn({})).toBe(false);
  });

  it('X media allowlist admits a listed user only, with comma or whitespace separators', () => {
    const env = { ZOMA_X_ADS_MEDIA_USER_IDS: 'u-1, u-2\nu-3' };
    for (const id of ['u-1', 'u-2', 'u-3', ' u-2 ']) expect(xAdsMediaEnabledForUser(id, env)).toBe(true);
    for (const id of ['u-4', 'u-', '', '   ', undefined]) expect(xAdsMediaEnabledForUser(id, env)).toBe(false);
    expect(xAdsMediaEnabledForUser('u-1', {})).toBe(false);
    expect(xAdsMediaEnabledForUser(undefined, { ZOMA_X_ADS_MEDIA_ENABLED: 'true' })).toBe(true);
  });

  it('LinkedIn has three states and writes need the full one', () => {
    const mode = (v?: string) => linkedInAdsMode(v === undefined ? {} : { ZOMA_LINKEDIN_ADS_ENABLED: v });
    expect([mode(), mode('false'), mode('READ'), mode('True'), mode('read'), mode('true')]).toEqual(['off', 'off', 'off', 'off', 'read', 'full']);
    expect(linkedInAdsToolkitEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: 'read' })).toBe(true);
    expect(linkedInAdsWritesEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: 'read' })).toBe(false);
    expect(linkedInAdsWritesEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: 'true' })).toBe(true);
    expect(linkedInAdsToolkitEnabled({})).toBe(false);
  });

  it('LinkedIn is withheld from the two directory clients and from everyone while the switch is off', () => {
    const on = { ZOMA_LINKEDIN_ADS_ENABLED: 'true' };
    expect(linkedInAdsHiddenFrom('claude')).toBe(true);
    expect(linkedInAdsHiddenFrom('chatgpt')).toBe(true);
    expect(linkedInAdsHiddenFrom(undefined)).toBe(false);
    expect(linkedInAdsOfferedTo({ directoryClient: 'claude' }, on)).toBe(false);
    expect(linkedInAdsOfferedTo({ directoryClient: 'chatgpt' }, on)).toBe(false);
    for (const caller of [{}, null, undefined]) {
      expect(linkedInAdsOfferedTo(caller, on)).toBe(true);
      expect(linkedInAdsOfferedTo(caller, {})).toBe(false);
    }
  });

  it('YouTube is off without Google whatever its own switch says', () => {
    expect(youtubeAdsMode({ ZOMA_YOUTUBE_ADS_ENABLED: 'true' })).toBe('off');
    expect(youtubeAdsMode({ ZOMA_GOOGLE_ENABLED: 'TRUE', ZOMA_YOUTUBE_ADS_ENABLED: 'true' })).toBe('off');
    expect(youtubeAdsMode({ ZOMA_GOOGLE_ENABLED: 'true' })).toBe('off');
    expect(youtubeAdsMode({ ZOMA_GOOGLE_ENABLED: 'true', ZOMA_YOUTUBE_ADS_ENABLED: 'read' })).toBe('read');
    expect(youtubeAdsMode({ ZOMA_GOOGLE_ENABLED: 'true', ZOMA_YOUTUBE_ADS_ENABLED: 'true' })).toBe('full');
    expect(youtubeAdsToolkitEnabled({ ZOMA_GOOGLE_ENABLED: 'true', ZOMA_YOUTUBE_ADS_ENABLED: 'read' })).toBe(true);
    expect(youtubeAdsWritesEnabled({ ZOMA_GOOGLE_ENABLED: 'true', ZOMA_YOUTUBE_ADS_ENABLED: 'read' })).toBe(false);
    expect(youtubeAdsWritesEnabled({ ZOMA_GOOGLE_ENABLED: 'true', ZOMA_YOUTUBE_ADS_ENABLED: 'true' })).toBe(true);
    expect(youtubeAdsWritesEnabled({ ZOMA_YOUTUBE_ADS_ENABLED: 'true' })).toBe(false);
  });
});

describe('ENG-3458 zomaToolDefinitions: names and write classification', () => {
  it('isZomaTool matches the listed names exactly', () => {
    for (const name of ZOMA_TOOL_NAMES) expect(isZomaTool(name)).toBe(true);
    for (const name of ['', 'ZOMA_STATUS', 'zoma_status ', 'zoma', 'meta_ads_write', 'toString']) expect(isZomaTool(name)).toBe(false);
    expect(new Set(ZOMA_TOOL_NAMES).size).toBe(ZOMA_TOOL_NAMES.length);
  });

  it('audience reads are exactly LIST, GET and LIST_AD_SETS; everything else is a write', () => {
    for (const action of AUDIENCE_READ_ACTIONS) expect(isAudienceWriteRequest({ action })).toBe(false);
    for (const action of AUDIENCE_WRITE_ACTIONS) expect(isAudienceWriteRequest({ action })).toBe(true);
    for (const args of [undefined, null, {}, { action: 'list' }, { action: ' LIST' }, { action: 'PURGE' }, { action: 7 }, { action: null }]) {
      expect(isAudienceWriteRequest(args)).toBe(true);
    }
    expect(AUDIENCE_READ_ACTIONS.filter((a) => (AUDIENCE_WRITE_ACTIONS as readonly string[]).includes(a))).toEqual([]);
  });

  it('the audience tool schema offers exactly the read and write actions', () => {
    const tool = toolNamed(defsFor(false, false), AUDIENCE_TOOL_NAME);
    expect([...(tool.inputSchema.properties?.action.enum ?? [])].sort()).toEqual([...AUDIENCE_READ_ACTIONS, ...AUDIENCE_WRITE_ACTIONS].sort());
    expect(tool.inputSchema.required).toEqual(['action']);
  });
});

describe('ENG-3458 zomaToolDefinitions: schema shape', () => {
  const savedXAds = process.env.ZOMA_X_ADS_ENABLED;
  afterEach(() => {
    if (savedXAds === undefined) delete process.env.ZOMA_X_ADS_ENABLED;
    else process.env.ZOMA_X_ADS_ENABLED = savedXAds;
  });

  const VARIANTS: Array<[string, boolean, boolean]> = [
    ['meta only', false, false],
    ['google on', true, false],
    ['x media on', false, true],
    ['google and x media on', true, true],
  ];
  const JSON_TYPES = ['object', 'string', 'number', 'boolean', 'array', 'integer'];

  /** Every nested property schema, with its path, so one bad leaf names itself. */
  function walk(schema: Schema, path: string, out: Array<[string, Schema]> = []): Array<[string, Schema]> {
    out.push([path, schema]);
    for (const [k, v] of Object.entries(schema.properties ?? {})) walk(v, `${path}.${k}`, out);
    if (schema.items) walk(schema.items, `${path}[]`, out);
    return out;
  }

  it.each(VARIANTS)('%s: unique non-empty names, real descriptions, closed object schemas', (_label, google, xMedia) => {
    const defs = defsFor(google, xMedia);
    const names = defs.map((d) => d.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual([...ZOMA_TOOL_NAMES, 'zoma_industry_benchmark']);
    for (const def of defs) {
      expect(def.name).toMatch(/^zoma_[a-z_]+$/);
      expect(typeof def.description).toBe('string');
      expect(def.description.trim().length).toBeGreaterThan(40);
      expect(def.description).not.toMatch(/undefined|\[object Object\]|\$\{/);
      expect(def.inputSchema.type).toBe('object');
      expect(def.inputSchema.additionalProperties).toBe(false);
      expect(typeof def.inputSchema.properties).toBe('object');
      for (const req of def.inputSchema.required ?? []) expect(Object.keys(def.inputSchema.properties ?? {})).toContain(req);
      for (const [path, node] of walk(def.inputSchema, def.name)) {
        expect([path, JSON_TYPES.includes(String(node.type))]).toEqual([path, true]);
        if (node.enum) {
          expect([path, node.enum.length > 0 && new Set(node.enum).size === node.enum.length]).toEqual([path, true]);
          expect([path, node.enum.every((v: unknown) => typeof v === 'string' && v.length > 0)]).toEqual([path, true]);
        }
        if (node.type === 'array') expect([path, typeof node.items?.type]).toEqual([path, 'string']);
        if (node.description !== undefined) expect([path, String(node.description).trim().length > 0]).toEqual([path, true]);
      }
      expect(() => JSON.stringify(def)).not.toThrow();
    }
  });

  it('every top-level input of every tool is described', () => {
    for (const def of defsFor(true, true)) {
      for (const [key, node] of Object.entries(def.inputSchema.properties ?? {})) {
        expect([`${def.name}.${key}`, typeof node.description]).toEqual([`${def.name}.${key}`, 'string']);
      }
    }
  });

  it('with Google off no tool text mentions Google; with it on the status and upload tools do', () => {
    process.env.ZOMA_X_ADS_ENABLED = 'true';
    expect(JSON.stringify(zomaToolDefinitions(false, false))).not.toMatch(/google/i);
    const on = defsFor(true, false);
    expect(JSON.stringify(toolNamed(on, 'zoma_status'))).toMatch(/Meta or Google/);
    expect(toolNamed(on, 'zoma_prepare_upload').description).toMatch(/google_ads_write/);
  });

  it('the upload tool names X only when X Ads and X media are both on', () => {
    const upload = (xMedia: boolean) => toolNamed(defsFor(false, xMedia), 'zoma_prepare_upload').description;
    process.env.ZOMA_X_ADS_ENABLED = 'true';
    expect(upload(true)).toMatch(/x_ads_write/);
    expect(upload(false)).not.toMatch(/x_ads_write/);
    delete process.env.ZOMA_X_ADS_ENABLED;
    expect(upload(true)).not.toMatch(/x_ads_write/);
  });

  it('the switches change wording only, never the tool list or any input schema', () => {
    const shape = (g: boolean, x: boolean) => defsFor(g, x).map((d) => [d.name, walk(d.inputSchema, d.name).map(([p, n]) => [p, n.type, n.enum])]);
    process.env.ZOMA_X_ADS_ENABLED = 'true';
    expect(shape(true, true)).toEqual(shape(false, false));
  });

  it('returns fresh objects on each call so a caller cannot alter the next listing', () => {
    const first = defsFor(false, false);
    first[0].name = 'tampered';
    first[0].inputSchema.properties?.ads_experience.enum?.push('extra');
    const second = defsFor(false, false);
    expect(second[0].name).toBe('zoma_status');
    expect(second[0].inputSchema.properties?.ads_experience.enum).toEqual(['runs_ads', 'new_to_ads', 'not_interested']);
  });

  it('every tool gets a title and a full annotation set when advertised, and the read tools are not marked destructive', () => {
    const annotated = annotateToolkitTools(zomaToolDefinitions(false, false) as Array<{ name: string }>);
    for (const tool of annotated) {
      expect([tool.name, typeof tool.title === 'string' && tool.title.trim().length > 0]).toEqual([tool.name, true]);
      expect(tool.annotations.title).toBe(tool.title);
      for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
        expect([tool.name, hint, typeof tool.annotations[hint]]).toEqual([tool.name, hint, 'boolean']);
      }
      if (tool.annotations.readOnlyHint) expect([tool.name, tool.annotations.destructiveHint]).toEqual([tool.name, false]);
    }
    const byName = Object.fromEntries(annotated.map((t) => [t.name, t.annotations]));
    expect(byName.zoma_usage.readOnlyHint).toBe(true);
    expect(byName.zoma_industry_benchmark.readOnlyHint).toBe(true);
    expect(byName.zoma_custom_audiences.readOnlyHint).toBe(false);
  });
});
