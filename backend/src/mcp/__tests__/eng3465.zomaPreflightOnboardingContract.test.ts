/**
 * ENG-3465 (child of ENG-2912): contract tests for the Zoma connection
 * preflight and the onboarding prerequisites built on it.
 *
 * Pure: both modules take plain rows and a clock value. No network, no DB,
 * no mocks needed. These cover the input shapes eng3326 and eng3329 leave out:
 * expiry formats, scope formats, ad-account sources, which failure is reported
 * when several rows fail, and the Page rule.
 */
import {
  preflightAdPlatformConnection,
  REQUIRED_ADS_SCOPES,
  type AdPlatform,
} from '../zomaPlatformConnectionPreflight';
import { evaluateZomaOnboarding } from '../zomaOnboardingPrerequisites';

const NOW = Date.parse('2026-12-18T12:00:00Z');
const PAST = NOW - 60_000;
const FUTURE = NOW + 60_000;
const PLATFORMS: AdPlatform[] = ['meta', 'google', 'x'];
const LABEL: Record<AdPlatform, string> = { meta: 'Meta', google: 'Google Ads', x: 'X Ads' };

function good(platform: AdPlatform, config: Record<string, unknown> = {}, rowExtra: Record<string, unknown> = {}) {
  return {
    platform,
    account_id: 'login-1',
    config: {
      access_token: 'tok',
      granted_scopes: [...REQUIRED_ADS_SCOPES[platform]],
      ad_account_id: 'act_1',
      ...config,
    },
    ...rowExtra,
  };
}

function without(row: ReturnType<typeof good>, ...keys: string[]) {
  const config: Record<string, unknown> = { ...row.config };
  for (const k of keys) delete config[k];
  return { ...row, config };
}

describe('ENG-3465 required scopes', () => {
  it('names exactly one ads scope per platform', () => {
    expect(REQUIRED_ADS_SCOPES).toEqual({
      meta: ['ads_management'],
      google: ['https://www.googleapis.com/auth/adwords'],
      x: ['ads:write'],
    });
  });
});

describe.each(PLATFORMS)('ENG-3465 connection preflight: %s', (platform) => {
  const run = (rows: unknown, now = NOW) => preflightAdPlatformConnection(platform, rows, now);

  it('a ready row returns only ok, platform and the ad account', () => {
    expect(run([good(platform)])).toEqual({ ok: true, platform, adAccountId: 'act_1' });
  });

  it('gives the same answer twice and leaves the rows untouched', () => {
    const rows = [good(platform, { token_expires_at: PAST }), good(platform)];
    const before = JSON.stringify(rows);
    expect(run(rows)).toEqual(run(rows));
    expect(JSON.stringify(rows)).toBe(before);
  });

  describe('token', () => {
    it('a refresh token alone is enough', () => {
      const row = without(good(platform, { refresh_token: 'r' }), 'access_token');
      expect(run([row])).toMatchObject({ ok: true });
    });

    it.each([[undefined], [''], ['   '], [42], [null]])('access token %p with no refresh token is revoked', (token) => {
      expect(run([good(platform, { access_token: token })])).toMatchObject({ ok: false, reason: 'token_revoked' });
    });

    it.each([['revoked'], ['REVOKED'], ['Revoked']])('status %p is revoked', (status) => {
      expect(run([good(platform, { status })])).toMatchObject({ ok: false, reason: 'token_revoked' });
    });

    it('revoked: true is revoked, a truthy non-boolean is not', () => {
      expect(run([good(platform, { revoked: true })])).toMatchObject({ ok: false, reason: 'token_revoked' });
      expect(run([good(platform, { revoked: 'true' })])).toMatchObject({ ok: true });
    });

    it('revoked is reported ahead of expired on the same row', () => {
      expect(run([good(platform, { status: 'revoked', token_expires_at: PAST })])).toMatchObject({
        reason: 'token_revoked',
      });
    });
  });

  describe('expiry', () => {
    it.each([
      ['epoch milliseconds', PAST],
      ['epoch seconds', Math.floor(PAST / 1000)],
      ['numeric string in seconds', String(Math.floor(PAST / 1000))],
      ['numeric string in milliseconds', String(PAST)],
      ['ISO date string', new Date(PAST).toISOString()],
    ])('reads a past expiry given as %s', (_name, value) => {
      expect(run([good(platform, { token_expires_at: value })])).toMatchObject({ ok: false, reason: 'token_expired' });
    });

    it.each([
      ['epoch milliseconds', FUTURE],
      ['epoch seconds', Math.ceil(FUTURE / 1000)],
      ['numeric string in seconds', String(Math.ceil(FUTURE / 1000))],
      ['ISO date string', new Date(FUTURE).toISOString()],
    ])('a future expiry given as %s is not expired', (_name, value) => {
      expect(run([good(platform, { token_expires_at: value })])).toMatchObject({ ok: true });
    });

    it('expiry exactly at the clock value counts as expired', () => {
      expect(run([good(platform, { token_expires_at: NOW })])).toMatchObject({ reason: 'token_expired' });
      expect(run([good(platform, { token_expires_at: NOW + 1 })])).toMatchObject({ ok: true });
    });

    it('falls back to expires_at when token_expires_at is absent', () => {
      expect(run([good(platform, { expires_at: PAST })])).toMatchObject({ reason: 'token_expired' });
    });

    it('token_expires_at wins over expires_at', () => {
      expect(run([good(platform, { token_expires_at: FUTURE, expires_at: PAST })])).toMatchObject({ ok: true });
    });

    it.each([['not a date'], [''], [null], [{}], [Number.NaN]])('an unreadable expiry %p is treated as no expiry', (value) => {
      expect(run([good(platform, { token_expires_at: value })])).toMatchObject({ ok: true });
    });

    it('status expired fails even with a refresh token and a future expiry', () => {
      expect(run([good(platform, { status: 'Expired', refresh_token: 'r', token_expires_at: FUTURE })])).toMatchObject({
        reason: 'token_expired',
      });
    });

    it('a refresh token rescues a past expiry', () => {
      expect(run([good(platform, { token_expires_at: PAST, refresh_token: 'r' })])).toMatchObject({ ok: true });
    });

    it('a blank refresh token does not rescue a past expiry', () => {
      expect(run([good(platform, { token_expires_at: PAST, refresh_token: '  ' })])).toMatchObject({
        reason: 'token_expired',
      });
    });
  });

  describe('scopes', () => {
    const required = REQUIRED_ADS_SCOPES[platform][0];

    it.each([
      ['space separated string', `other ${required}`],
      ['comma separated string', `other,${required}`],
      ['comma and space', `other, ${required}`],
    ])('accepts scopes as a %s', (_name, value) => {
      expect(run([good(platform, { granted_scopes: value })])).toMatchObject({ ok: true });
    });

    it('reads scopes, then scope, when granted_scopes is absent', () => {
      expect(run([without(good(platform, { scopes: [required] }), 'granted_scopes')])).toMatchObject({ ok: true });
      expect(run([without(good(platform, { scope: required }), 'granted_scopes')])).toMatchObject({ ok: true });
    });

    it('granted_scopes wins over scopes even when it is empty', () => {
      expect(run([good(platform, { granted_scopes: [], scopes: [required] })])).toMatchObject({
        ok: false,
        reason: 'missing_ads_scope',
        missingScopes: [required],
      });
    });

    it('ignores non-string entries and does not match on a prefix', () => {
      expect(run([good(platform, { granted_scopes: [1, null, { s: required }, `${required}_extra`] })])).toMatchObject({
        reason: 'missing_ads_scope',
        missingScopes: [required],
      });
    });

    it('a scope value of the wrong type is read as no scopes', () => {
      expect(run([good(platform, { granted_scopes: 7 })])).toMatchObject({ reason: 'missing_ads_scope' });
    });

    it('the remediation names the missing scope', () => {
      const r = run([good(platform, { granted_scopes: [] })]);
      expect(r).toMatchObject({ ok: false });
      if (!r.ok) expect(r.remediation).toBe(`Reconnect ${LABEL[platform]} and grant the ads permissions (${required}).`);
    });
  });

  describe('ad account', () => {
    it.each([['ad_account_id'], ['customer_id'], ['ads_account_id']])('reads the ad account from %s and trims it', (key) => {
      const row = without(good(platform, { [key]: '  acct-9  ' }), ...(key === 'ad_account_id' ? [] : ['ad_account_id']));
      expect(run([row])).toEqual({ ok: true, platform, adAccountId: 'acct-9' });
    });

    it('ad_account_id wins over customer_id, which wins over ads_account_id', () => {
      expect(run([good(platform, { ad_account_id: 'a', customer_id: 'b', ads_account_id: 'c' })])).toMatchObject({
        adAccountId: 'a',
      });
      expect(run([without(good(platform, { customer_id: 'b', ads_account_id: 'c' }), 'ad_account_id')])).toMatchObject({
        adAccountId: 'b',
      });
    });

    it('uses the row account_id only when the row is typed as an ad account', () => {
      const typed = without(good(platform, { account_type: 'ad_account' }, { account_id: ' row-7 ' }), 'ad_account_id');
      expect(run([typed])).toEqual({ ok: true, platform, adAccountId: 'row-7' });
      const untyped = without(good(platform, {}, { account_id: 'row-7' }), 'ad_account_id');
      expect(run([untyped])).toMatchObject({ ok: false, reason: 'no_ad_account' });
      const blank = without(good(platform, { account_type: 'ad_account' }, { account_id: '  ' }), 'ad_account_id');
      expect(run([blank])).toMatchObject({ ok: false, reason: 'no_ad_account' });
    });

    it.each([[''], ['   '], [123], [null]])('an ad account value of %p does not count', (value) => {
      expect(run([good(platform, { ad_account_id: value })])).toMatchObject({ ok: false, reason: 'no_ad_account' });
    });
  });

  describe('several rows', () => {
    const noAccount = () => without(good(platform), 'ad_account_id');
    const noScope = () => good(platform, { granted_scopes: [] });
    const expired = () => good(platform, { token_expires_at: PAST });
    const revoked = () => good(platform, { revoked: true });
    const broken = () => ({ platform, config: null });

    it.each([
      ['no_ad_account', [broken(), revoked(), expired(), noScope(), noAccount()]],
      ['missing_ads_scope', [broken(), revoked(), expired(), noScope()]],
      ['token_expired', [broken(), revoked(), expired()]],
      ['token_revoked', [broken(), revoked()]],
      ['invalid_input', [broken()]],
    ])('reports %s as the nearest-to-ready failure, whatever the row order', (reason, rows) => {
      expect(run(rows)).toMatchObject({ ok: false, reason });
      expect(run([...rows].reverse())).toMatchObject({ ok: false, reason });
    });

    it('a ready row wins wherever it sits', () => {
      expect(run([noAccount(), revoked(), good(platform, { ad_account_id: 'win' }), expired()])).toMatchObject({
        ok: true,
        adAccountId: 'win',
      });
    });

    it('the first ready row supplies the ad account', () => {
      expect(run([good(platform, { ad_account_id: 'first' }), good(platform, { ad_account_id: 'second' })])).toMatchObject({
        adAccountId: 'first',
      });
    });

    it('rows for other platforms and non-object entries are ignored', () => {
      const other = PLATFORMS.find((p) => p !== platform) as AdPlatform;
      expect(run([null, 5, 'x', good(other), { platform: platform.toUpperCase(), config: {} }])).toMatchObject({
        ok: false,
        reason: 'missing_connection',
      });
    });
  });

  describe('failure shape', () => {
    it.each([
      ['missing_connection', [], `Connect your ${LABEL[platform]} account, then retry.`],
      [
        'token_expired',
        [good(platform, { token_expires_at: PAST })],
        `Your ${LABEL[platform]} connection has expired. Reconnect ${LABEL[platform]} to refresh access, then retry.`,
      ],
      [
        'token_revoked',
        [good(platform, { revoked: true })],
        `Access to ${LABEL[platform]} was revoked. Reconnect ${LABEL[platform]} and approve the requested permissions.`,
      ],
      [
        'no_ad_account',
        [good(platform, { ad_account_id: '' })],
        `Your ${LABEL[platform]} login is connected but no ad account is linked. Select or create an ad account, then retry.`,
      ],
      [
        'invalid_input',
        [{ platform, config: 'nope' }],
        `Could not verify your ${LABEL[platform]} connection. Reconnect ${LABEL[platform]}, then retry.`,
      ],
    ])('%s carries its remediation and no missingScopes key', (reason, rows, remediation) => {
      const r = run(rows);
      expect(r).toEqual({ ok: false, platform, reason, remediation });
      expect(r).not.toHaveProperty('missingScopes');
    });

    it.each([[undefined], [null], ['rows'], [{ length: 1 }], [0]])('accounts given as %p is invalid_input', (accounts) => {
      expect(run(accounts)).toMatchObject({ ok: false, reason: 'invalid_input' });
    });

    it('a row that throws when read is invalid_input, not an exception', () => {
      const hostile = {
        get platform(): string {
          throw new Error('boom');
        },
      };
      expect(() => run([hostile])).not.toThrow();
      expect(run([hostile])).toMatchObject({ ok: false, reason: 'invalid_input' });
    });

    it('never puts a token in the result', () => {
      const secret = 'SECRET-TOKEN-VALUE';
      const rows = [
        good(platform, { access_token: secret, refresh_token: secret, granted_scopes: [] }),
        good(platform, { access_token: secret, token_expires_at: PAST }),
        good(platform, { access_token: secret, ad_account_id: '' }),
        good(platform, { access_token: secret }),
      ];
      for (const row of rows) expect(JSON.stringify(run([row]))).not.toContain(secret);
    });
  });
});

describe('ENG-3465 onboarding prerequisites', () => {
  const meta = (config: Record<string, unknown> = {}) => good('meta', { page_id: 'pg_1', ...config });
  const all = () => [meta(), good('google'), good('x')];

  it('onboardingComplete is true for every input', () => {
    for (const input of [undefined, null, [], 'x', all(), [meta({ revoked: true })]]) {
      expect(evaluateZomaOnboarding(input, NOW).onboardingComplete).toBe(true);
    }
  });

  it('lists prerequisites in meta, google, x order whatever the row order', () => {
    const r = evaluateZomaOnboarding([good('x', { revoked: true }), good('google', { granted_scopes: [] })], NOW);
    expect(r.prerequisites.map((p) => [p.platform, p.reason])).toEqual([
      ['meta', 'missing_connection'],
      ['google', 'missing_ads_scope'],
      ['x', 'token_revoked'],
    ]);
    expect(r).toMatchObject({ canLaunchAds: false, readyPlatforms: [] });
  });

  it('lists ready platforms in meta, google, x order', () => {
    expect(evaluateZomaOnboarding(all().reverse(), NOW)).toEqual({
      onboardingComplete: true,
      canLaunchAds: true,
      readyPlatforms: ['meta', 'google', 'x'],
      prerequisites: [],
    });
  });

  it('every platform is either ready or listed once, never both', () => {
    const inputs = [[], all(), [meta()], [good('google'), good('x', { ad_account_id: '' })], [good('meta')]];
    for (const input of inputs) {
      const r = evaluateZomaOnboarding(input, NOW);
      const seen = [...r.readyPlatforms, ...r.prerequisites.map((p) => p.platform)].sort();
      expect(seen).toEqual(['google', 'meta', 'x']);
      expect(r.canLaunchAds).toBe(r.readyPlatforms.length > 0);
    }
  });

  describe('Meta Page rule', () => {
    it.each([['page_id'], ['facebook_page_id']])('%s counts as a selected Page', (key) => {
      const row = good('meta', { [key]: 'pg_9' });
      expect(evaluateZomaOnboarding([row], NOW).readyPlatforms).toEqual(['meta']);
    });

    it.each([
      ['blank page_id', { page_id: '   ' }],
      ['numeric page_id', { page_id: 12345 }],
      ['empty pages array', { pages: [] }],
      ['pages that is not an array', { pages: 'pg_1' }],
      ['no Page field at all', {}],
    ])('%s is missing_page', (_name, config) => {
      const r = evaluateZomaOnboarding([good('meta', config)], NOW);
      expect(r.readyPlatforms).toEqual([]);
      expect(r.prerequisites[0]).toEqual({
        platform: 'meta',
        reason: 'missing_page',
        remediation: 'Your Meta ad account is connected but no Facebook Page is selected. Select a Page, then retry.',
      });
    });

    it('a Page on a second Meta row counts for the ready row', () => {
      const pageOnly = { platform: 'meta', config: { page_id: 'pg_2' } };
      expect(evaluateZomaOnboarding([good('meta'), pageOnly], NOW).readyPlatforms).toEqual(['meta']);
    });

    it('a Page recorded on a Google or X row does not count for Meta', () => {
      const r = evaluateZomaOnboarding([good('meta'), good('google', { page_id: 'pg_1' }), good('x', { pages: ['p'] })], NOW);
      expect(r.readyPlatforms).toEqual(['google', 'x']);
      expect(r.prerequisites.map((p) => p.reason)).toEqual(['missing_page']);
    });

    it('Google and X need no Page', () => {
      expect(evaluateZomaOnboarding([good('google'), good('x')], NOW).readyPlatforms).toEqual(['google', 'x']);
    });

    it('a connection failure on Meta is reported instead of missing_page', () => {
      const r = evaluateZomaOnboarding([good('meta', { token_expires_at: PAST })], NOW);
      expect(r.prerequisites[0]).toMatchObject({ platform: 'meta', reason: 'token_expired' });
    });
  });

  it('missingScopes appears only on a scope prerequisite', () => {
    const r = evaluateZomaOnboarding([meta({ granted_scopes: [] }), good('google', { ad_account_id: '' })], NOW);
    expect(r.prerequisites[0]).toMatchObject({ platform: 'meta', reason: 'missing_ads_scope', missingScopes: ['ads_management'] });
    expect(r.prerequisites[1]).toMatchObject({ platform: 'google', reason: 'no_ad_account' });
    expect(r.prerequisites[1]).not.toHaveProperty('missingScopes');
    expect(r.prerequisites[2]).not.toHaveProperty('missingScopes');
  });

  it('each prerequisite carries the same remediation the preflight gives', () => {
    const rows = [meta({ revoked: true }), good('google', { token_expires_at: PAST })];
    const r = evaluateZomaOnboarding(rows, NOW);
    for (const p of r.prerequisites) {
      const direct = preflightAdPlatformConnection(p.platform, rows, NOW);
      expect(direct).toMatchObject({ ok: false, reason: p.reason, remediation: p.remediation });
    }
    expect(r.prerequisites).toHaveLength(3);
  });

  it('passes the clock value through to the preflight', () => {
    const rows = [meta({ token_expires_at: NOW })];
    expect(evaluateZomaOnboarding(rows, NOW - 1).readyPlatforms).toEqual(['meta']);
    expect(evaluateZomaOnboarding(rows, NOW).readyPlatforms).toEqual([]);
  });

  it('never puts a token in the result', () => {
    const secret = 'SECRET-TOKEN-VALUE';
    const rows = [meta({ access_token: secret }), good('google', { access_token: secret, granted_scopes: [] }), good('x', { refresh_token: secret, revoked: true })];
    expect(JSON.stringify(evaluateZomaOnboarding(rows, NOW))).not.toContain(secret);
  });

  it('does not change the rows it is given', () => {
    const rows = all();
    const before = JSON.stringify(rows);
    evaluateZomaOnboarding(rows, NOW);
    expect(JSON.stringify(rows)).toBe(before);
  });
});
