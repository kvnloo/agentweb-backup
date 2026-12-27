/**
 * ENG-3364 — contract tests for the Zoma Meta audience-source builders and catalog reads.
 * Pure: no network, DB or ad-account calls. Catalog reads use an injected readGraph mock.
 */
import crypto from 'crypto';
import {
  AUDIENCE_SOURCES,
  AUDIENCE_SOURCE_TYPES,
  MAX_IDENTIFIERS_PER_CALL,
  batches,
  buildAudienceSpec,
  hashIdentifiers,
  identifiersDigest,
  normalizeEmail,
  normalizePhone,
} from '../mcp/metaToolkitAudienceSources';
import {
  CATALOG_PATH_RE,
  META_CATALOG_TOOL_DEFINITIONS,
  META_CATALOG_TOOL_NAMES,
  isMetaCatalogTool,
  runMetaCatalogTool,
} from '../mcp/metaToolkitCatalogs';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';

const sha = (v: string) => crypto.createHash('sha256').update(v).digest('hex');

describe('ENG-3364 audience sources: parameter validation', () => {
  it('registers every declared source type, with external_provider unavailable', () => {
    expect(Object.keys(AUDIENCE_SOURCES).sort()).toEqual([...AUDIENCE_SOURCE_TYPES].sort());
    expect(AUDIENCE_SOURCES.external_provider.available).toBe(false);
    expect(() => buildAudienceSpec({ type: 'external_provider' })).toThrow(/not available yet/);
  });

  it.each([undefined, null, [], 'website', {}, { type: 'bogus' }])('refuses malformed source %p', (src) => {
    expect(() => buildAudienceSpec(src)).toThrow(MetaToolkitRefusal);
    expect(() => buildAudienceSpec(src)).toThrow(/source\.type must be one of/);
  });

  it.each(['', 'abc', '12a', '-1', ' ', '1.5'])('website refuses non-numeric pixel_id %p', (pixel_id) => {
    expect(() => buildAudienceSpec({ type: 'website', pixel_id })).toThrow(/pixel_id must be a numeric/);
  });

  it.each([0, 181, 1.5, 'x'])('website refuses retention_days %p', (retention_days) => {
    expect(() => buildAudienceSpec({ type: 'website', pixel_id: '1', retention_days })).toThrow(/1 to 180/);
  });

  it('website rejects empty/oversized url_contains', () => {
    expect(() => buildAudienceSpec({ type: 'website', pixel_id: '1', url_contains: '  ' })).toThrow(/url_contains/);
    expect(() => buildAudienceSpec({ type: 'website', pixel_id: '1', url_contains: 'a'.repeat(501) })).toThrow(/url_contains/);
  });

  // ENG-3912: Meta allows any text as the name of a pixel's own event; "bad event" used to be refused here.
  it.each([
    ['Purchase', 'event Purchase'],
    ['Schedule Demo', 'event "Schedule Demo"'],
    ['book-demo.v2', 'event "book-demo.v2"'],
    ['Démo réservée', 'event "Démo réservée"'],
    ['می\u200cخواهم', 'event "می\u200cخواهم"'],
    ['A", last 1 days', 'event "A\\", last 1 days"'],
  ])('website sends event name %p as given', (event_name, shown) => {
    const spec = buildAudienceSpec({ type: 'website', pixel_id: '1', event_name });
    expect(JSON.parse(spec.createParams.rule).inclusions.rules[0].filter.filters).toEqual([{ field: 'event', operator: 'eq', value: event_name }]);
    expect(spec.describe).toBe(`Website visitors from pixel 1: ${shown}, last 30 days.`);
  });

  it.each([[''], ['  '], ['a'.repeat(101)], ['a\nb'], ['a\u2028b'], ['a\u202eb'], [{}], [['Purchase']], [null], [7]])('website refuses event_name %j', (event_name) => {
    expect(() => buildAudienceSpec({ type: 'website', pixel_id: '1', event_name })).toThrow(/source\.event_name must be a pixel event name/);
  });

  it('website normalizes into a Graph rule with defaults and no raw PII in describe', () => {
    const spec = buildAudienceSpec({ type: 'website', pixel_id: ' 123 ' });
    const rule = JSON.parse(spec.createParams.rule);
    expect(spec.createParams.prefill).toBe(true);
    expect(rule.inclusions.rules[0].event_sources).toEqual([{ id: '123', type: 'pixel' }]);
    expect(rule.inclusions.rules[0].retention_seconds).toBe(30 * 86_400);
    expect(spec.describe).toBe('Website visitors from pixel 123: any page visit, last 30 days.');

    const filtered = buildAudienceSpec({ type: 'website', pixel_id: '9', url_contains: '/cart', event_name: 'Purchase', retention_days: 180 });
    expect(JSON.parse(filtered.createParams.rule).inclusions.rules[0].filter.filters).toEqual([
      { field: 'url', operator: 'i_contains', value: '/cart' },
      { field: 'event', operator: 'eq', value: 'Purchase' },
    ]);
  });

  it('engagement validates source_type/source_id/event and caps retention at 365', () => {
    expect(() => buildAudienceSpec({ type: 'engagement', source_type: 'video', source_id: '1' })).toThrow(/source_type/);
    expect(() => buildAudienceSpec({ type: 'engagement', source_type: 'page', source_id: 'x' })).toThrow(/source_id/);
    expect(() => buildAudienceSpec({ type: 'engagement', source_type: 'page', source_id: '1', event: 'Bad-Event' })).toThrow(/source\.event/);
    expect(() => buildAudienceSpec({ type: 'engagement', source_type: 'page', source_id: '1', retention_days: 366 })).toThrow(/1 to 365/);
    const ig = buildAudienceSpec({ type: 'engagement', source_type: 'ig_business', source_id: '42' });
    const rule = JSON.parse(ig.createParams.rule).inclusions.rules[0];
    expect(rule.event_sources).toEqual([{ id: '42', type: 'ig_business' }]);
    expect(rule.filter.filters[0].value).toBe('ig_business_profile_all');
    expect(ig.describe).toContain('Instagram account 42');
  });

  it('lookalike validates origin, country and ratio and exposes originAudienceId for ownership checks', () => {
    expect(() => buildAudienceSpec({ type: 'lookalike', origin_audience_id: 'a', country: 'US', ratio_percent: 1 })).toThrow(/origin_audience_id/);
    expect(() => buildAudienceSpec({ type: 'lookalike', origin_audience_id: '1', country: 'USA', ratio_percent: 1 })).toThrow(/country/);
    for (const ratio_percent of [0, 11, 2.5, undefined]) {
      expect(() => buildAudienceSpec({ type: 'lookalike', origin_audience_id: '1', country: 'US', ratio_percent })).toThrow(/ratio_percent/);
    }
    const spec = buildAudienceSpec({ type: 'lookalike', origin_audience_id: '77', country: 'gb', ratio_percent: 3 });
    expect(spec.originAudienceId).toBe('77');
    expect(spec.createParams.subtype).toBe('LOOKALIKE');
    expect(JSON.parse(spec.createParams.lookalike_spec)).toEqual({ type: 'similarity', ratio: 0.03, country: 'GB' });
  });
});

describe('ENG-3364 audience identifiers: normalization and hashing', () => {
  it('normalizes emails and phones per Meta rules', () => {
    expect(normalizeEmail('  Foo@Example.COM ')).toBe('foo@example.com');
    expect(normalizeEmail('nope')).toBeNull();
    expect(normalizeEmail(`${'a'.repeat(250)}@x.co`)).toBeNull();
    expect(normalizePhone('+1 (415) 555-0100')).toBe('14155550100');
    expect(normalizePhone('00447700900123')).toBe('447700900123');
    expect(normalizePhone('12345')).toBeNull();
    expect(normalizePhone('1'.repeat(16))).toBeNull();
  });

  it('hashes, dedupes, counts invalid and never returns raw values', () => {
    const preHashed = sha('bar@example.com').toUpperCase();
    const out = hashIdentifiers(['Foo@example.com', 'foo@example.com ', 'bad', preHashed], ['+1 415 555 0100', '1']);
    expect(out.EMAIL).toEqual([sha('foo@example.com'), preHashed.toLowerCase()]);
    expect(out.PHONE).toEqual([sha('14155550100')]);
    expect(out.invalid).toBe(2);
    expect(out.duplicates).toBe(1);
    expect(JSON.stringify(out)).not.toMatch(/example\.com|4155550100(?![0-9a-f])/);
  });

  it('refuses non-array inputs and lists over the per-call cap', () => {
    expect(() => hashIdentifiers('a@b.co', undefined)).toThrow(/params\.emails must be an array/);
    expect(() => hashIdentifiers(undefined, { x: 1 })).toThrow(/params\.phones must be an array/);
    const many = Array.from({ length: MAX_IDENTIFIERS_PER_CALL + 1 }, (_, i) => sha(String(i)));
    expect(() => hashIdentifiers(many, null)).toThrow(/At most 100000 identifiers/);
  });

  it('batches and digests deterministically', () => {
    expect(batches([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(batches([], 2)).toEqual([]);
    const a = { EMAIL: ['b', 'a'], PHONE: ['z'], invalid: 0, duplicates: 0 };
    const b = { EMAIL: ['a', 'b'], PHONE: ['z'], invalid: 3, duplicates: 1 };
    expect(identifiersDigest(a)).toBe(identifiersDigest(b));
    expect(identifiersDigest(a)).not.toBe(identifiersDigest({ ...a, PHONE: [] }));
  });
});

describe('ENG-3364 catalog reads: validation, pagination, read-only scope', () => {
  const ACCOUNT = '111';
  const BUSINESS = '222';
  const makeDeps = (overrides: Record<string, any> = {}) => {
    const calls: Array<{ path: string; params: Record<string, string> }> = [];
    const fixtures: Record<string, any> = {
      [`act_${ACCOUNT}`]: { business: { id: BUSINESS } },
      [`${BUSINESS}/owned_product_catalogs`]: { data: [{ id: '500', name: 'Main', product_count: 3 }] },
      [`${BUSINESS}/client_product_catalogs`]: { data: [{ id: '500', name: 'dup' }, { id: '600', name: 'Shared', product_count: 0 }] },
      ...overrides,
    };
    const readGraph = jest.fn(async (_u: string, _a: string, path: string, params: Record<string, string>) => {
      calls.push({ path, params });
      const v = fixtures[path];
      if (v instanceof Error) throw v;
      return v ?? { data: [] };
    });
    return { deps: { readGraph }, calls };
  };

  it('exposes only read-only tool names and strict schemas', () => {
    expect(META_CATALOG_TOOL_DEFINITIONS.map((d) => d.name)).toEqual([...META_CATALOG_TOOL_NAMES]);
    for (const d of META_CATALOG_TOOL_DEFINITIONS) {
      expect(d.description).toMatch(/^Read-only/);
      expect(d.inputSchema.additionalProperties).toBe(false);
    }
    expect(isMetaCatalogTool('meta_list_products')).toBe(true);
    expect(isMetaCatalogTool('meta_create_product')).toBe(false);
  });

  it('path allow-list admits only account nodes and catalog read edges', () => {
    expect(CATALOG_PATH_RE.test('act_1')).toBe(true);
    expect(CATALOG_PATH_RE.test('5/products')).toBe(true);
    for (const bad of ['5/batch', 'act_1/ads', 'x/products', '5/products/extra', '../5/products', '5/customaudiences']) {
      expect(CATALOG_PATH_RE.test(bad)).toBe(false);
    }
  });

  it('dedupes owned+shared catalogs, owned access winning', async () => {
    const { deps } = makeDeps();
    const res: any = await runMetaCatalogTool('meta_list_catalogs', 'u', ACCOUNT, {}, deps);
    expect(res.business_id).toBe(BUSINESS);
    expect(res.catalogs.map((c: any) => [c.catalog_id, c.access])).toEqual([['500', 'owned'], ['600', 'shared']]);
  });

  it('returns an empty dataset with a note when the account has no business', async () => {
    const { deps } = makeDeps({ [`act_${ACCOUNT}`]: {} });
    const res: any = await runMetaCatalogTool('meta_list_catalogs', 'u', ACCOUNT, {}, deps);
    expect(res.catalogs).toEqual([]);
    expect(res.note).toMatch(/not in a Meta Business portfolio/);
    await expect(runMetaCatalogTool('meta_list_products', 'u', ACCOUNT, { catalog_id: '500' }, deps)).rejects.toThrow(MetaToolkitRefusal);
  });

  it.each([undefined, '', 'abc', '500; DROP', '5/products'])('refuses invalid catalog_id %p before any edge read', async (catalog_id) => {
    const { deps, calls } = makeDeps();
    await expect(runMetaCatalogTool('meta_list_products', 'u', ACCOUNT, { catalog_id }, deps)).rejects.toThrow(/catalog_id must be a numeric/);
    expect(calls.some((c) => c.path.endsWith('/products'))).toBe(false);
  });

  it('refuses a foreign catalog id outside the business set', async () => {
    const { deps, calls } = makeDeps();
    await expect(runMetaCatalogTool('meta_get_catalog_diagnostics', 'u', ACCOUNT, { catalog_id: '999' }, deps)).rejects.toThrow(/not available to this ad account/);
    expect(calls.some((c) => c.path.startsWith('999/'))).toBe(false);
  });

  it.each([0, 101, 2.5, 'ten'])('refuses limit %p', async (limit) => {
    const { deps } = makeDeps();
    await expect(runMetaCatalogTool('meta_list_product_sets', 'u', ACCOUNT, { catalog_id: '500', limit }, deps)).rejects.toThrow(/limit must be an integer/);
  });

  it('flags truncation when Meta reports another page, and handles empty edges cleanly', async () => {
    const { deps, calls } = makeDeps({ '500/products': { data: [{ id: 'p1' }], paging: { next: 'https://graph/next' } } });
    const res: any = await runMetaCatalogTool('meta_list_products', 'u', ACCOUNT, { catalog_id: '500', limit: 1 }, deps);
    expect(res.products).toEqual([{ id: 'p1' }]);
    expect(res.truncated).toBe(true);
    expect(calls.find((c) => c.path === '500/products')!.params.limit).toBe('1');

    const empty: any = await runMetaCatalogTool('meta_list_product_feeds', 'u', ACCOUNT, { catalog_id: '500' }, makeDeps({ '500/product_feeds': null }).deps);
    expect(empty.product_feeds).toEqual([]);
    expect(empty.truncated).toBeUndefined();
  });

  it('wraps Graph API errors into a structured refusal', async () => {
    const err: any = new Error('raw');
    err.metaError = { message: 'Invalid OAuth access token' };
    const { deps } = makeDeps({ '500/products': err });
    await expect(runMetaCatalogTool('meta_list_products', 'u', ACCOUNT, { catalog_id: '500' }, deps))
      .rejects.toThrow('Could not read catalogs from Meta: Invalid OAuth access token.');
  });

  it('every Graph call stays inside the allow-list across all tools', async () => {
    const { deps, calls } = makeDeps();
    for (const name of META_CATALOG_TOOL_NAMES) {
      await runMetaCatalogTool(name, 'u', ACCOUNT, { catalog_id: '500' }, deps);
    }
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(CATALOG_PATH_RE.test(c.path)).toBe(true);
  });
});
