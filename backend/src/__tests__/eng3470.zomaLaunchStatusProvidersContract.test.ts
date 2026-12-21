/**
 * ENG-3470 (ENG-2912.ce): contract tests for zomaLaunchStatus.ts and zomaProviders.ts that the
 * earlier suites (eng3330, eng3354) leave open.
 *
 *  - classifyLaunch: exact status text, failure-reason precedence, 2xx boundaries, fail-closed
 *    handling of wrong-typed fields, order independence, and that nothing after the first failed
 *    stage is ever reported as created.
 *  - zomaProviders: provider wording used in refusals, Meta's asset-tier refusal, which rows count
 *    as an ad account, id handling for odd inputs, the exact refusal texts of
 *    resolveProviderAccount, and the provider switches re-exported from this module.
 * Pure: no db, no network, no clock.
 */
import type { ConnectedAccount } from '../services/connectedAccountsDb';
import { classifyLaunch, LAUNCH_STAGES, type LaunchStage, type LaunchStageResult } from '../mcp/zomaLaunchStatus';
import {
  GOOGLE_ADS_PROVIDER, LINKEDIN_ADS_PROVIDER, LINKEDIN_READ_SCOPES_NEEDED, LINKEDIN_WRITE_SCOPE_NEEDED, META_PROVIDER, X_ADS_PROVIDER,
  ZOMA_PROVIDERS, googleToolkitEnabled, linkedInAdsToolkitEnabled, linkedInAdsWritesEnabled, linkedInConnectionHolds, metaUnusableMessage,
  resolveProviderAccount, xAdsToolkitEnabled,
} from '../mcp/zomaProviders';
import { META_ADS_ASSET_ACCESS_MESSAGE } from '../utils/metaAdsScope';

const ok = (stage: LaunchStage): LaunchStageResult => ({ stage, httpStatus: 200, id: `${stage}_1` });
const allOk = () => LAUNCH_STAGES.map(ok);
const withStage = (i: number, replacement: unknown) => {
  const results: unknown[] = allOk();
  results[i] = replacement;
  return results;
};

describe('ENG-3470 classifyLaunch status text and created ids', () => {
  it('success reports the ad id and every created id, including a submission id when one came back', () => {
    expect(classifyLaunch(allOk())).toEqual({
      outcome: 'success',
      createdIds: { campaign: 'campaign_1', ad_set: 'ad_set_1', creative: 'creative_1', ad: 'ad_1', submit: 'submit_1' },
      message: 'Ad submitted successfully (ad ad_1).',
    });
    const noSubmitId = classifyLaunch(withStage(4, { stage: 'submit', httpStatus: 204, id: null }));
    expect(noSubmitId.outcome).toBe('success');
    expect(noSubmitId.createdIds).not.toHaveProperty('submit');
  });

  it('a partial launch says where it stopped, why, that the ad is not live, and what already exists', () => {
    const status = classifyLaunch(withStage(2, { stage: 'creative', httpStatus: 400, error: 'Image too small' }));
    expect(status).toEqual({
      outcome: 'partial',
      failedStage: 'creative',
      createdIds: { campaign: 'campaign_1', ad_set: 'ad_set_1' },
      message: 'Launch partially failed at the creative stage (Image too small). The ad is not live. Created before the failure: campaign campaign_1, ad set ad_set_1.',
    });
  });

  it('a first-stage failure created nothing and says so without a created list', () => {
    const status = classifyLaunch(withStage(0, { stage: 'campaign', httpStatus: 401 }));
    expect(status).toEqual({
      outcome: 'failure',
      failedStage: 'campaign',
      createdIds: {},
      message: 'Launch failed at the campaign stage (HTTP 401). The ad is not live.',
    });
  });

  it('a failed submission is partial and names the submission stage, with the ad listed as created', () => {
    const status = classifyLaunch(withStage(4, { stage: 'submit', httpStatus: 500 }));
    expect(status.outcome).toBe('partial');
    expect(status.failedStage).toBe('submit');
    expect(status.message).toContain('at the submission stage (HTTP 500)');
    expect(status.message).toContain('ad ad_1');
    expect(status.createdIds).toEqual({ campaign: 'campaign_1', ad_set: 'ad_set_1', creative: 'creative_1', ad: 'ad_1' });
  });

  it('nothing after the first failed stage is reported as created, even when the platform answered 2xx for it', () => {
    const status = classifyLaunch(withStage(1, { stage: 'ad_set', httpStatus: 400 }));
    expect(status.failedStage).toBe('ad_set');
    expect(status.createdIds).toEqual({ campaign: 'campaign_1' });
    expect(status.message).not.toMatch(/creative_1|ad_1\b/);
  });
});

describe('ENG-3470 classifyLaunch failure reasons', () => {
  it.each<[string, Partial<LaunchStageResult>, string]>([
    ['platform rejection with a reason', { httpStatus: 200, id: 'x', rejected: true, error: 'Policy violation' }, '(rejected by the platform: Policy violation)'],
    ['platform rejection without a reason', { httpStatus: 200, id: 'x', rejected: true }, '(rejected by the platform)'],
    ['rejection outranks the HTTP status', { httpStatus: 400, id: 'x', rejected: true }, '(rejected by the platform)'],
    ['an error body outranks the HTTP status', { httpStatus: 400, id: 'x', error: 'Invalid parameter' }, '(Invalid parameter)'],
    ['an error body in a 2xx', { httpStatus: 200, id: 'x', error: 'OAuthException' }, '(OAuthException)'],
    ['a bare non-2xx', { httpStatus: 429, id: 'x' }, '(HTTP 429)'],
    ['a 2xx with no id', { httpStatus: 201 }, '(no id returned)'],
    ['a 2xx with a blank id', { httpStatus: 200, id: '   ' }, '(no id returned)'],
    ['a 2xx with a null id', { httpStatus: 200, id: null }, '(no id returned)'],
  ])('%s', (_name, result, reason) => {
    const status = classifyLaunch(withStage(3, { stage: 'ad', ...result }));
    expect(status.outcome).toBe('partial');
    expect(status.failedStage).toBe('ad');
    expect(status.message).toContain(`at the ad stage ${reason}.`);
    expect(status.createdIds).not.toHaveProperty('ad');
  });

  it('a stage with no result at all reads "no response"', () => {
    expect(classifyLaunch([ok('campaign')]).message).toBe(
      'Launch partially failed at the ad set stage (no response). The ad is not live. Created before the failure: campaign campaign_1.',
    );
  });

  it.each([[199, false], [200, true], [204, true], [299, true], [300, false], [0, false], [-200, false]])(
    'HTTP %d on a stage counts as success: %s',
    (httpStatus, succeeds) => {
      const status = classifyLaunch(withStage(0, { stage: 'campaign', httpStatus, id: 'c1' }));
      expect(status.outcome).toBe(succeeds ? 'success' : 'failure');
    },
  );

  it.each<[string, Record<string, unknown>]>([
    ['a status sent as a string', { httpStatus: '200', id: 'c1' }],
    ['a fractional status', { httpStatus: 200.5, id: 'c1' }],
    ['NaN status', { httpStatus: Number.NaN, id: 'c1' }],
    ['a numeric id', { httpStatus: 200, id: 12345 }],
    ['an object id', { httpStatus: 200, id: { id: 'c1' } }],
  ])('%s fails closed at that stage and never reads as success', (_name, fields) => {
    const status = classifyLaunch(withStage(0, { stage: 'campaign', ...fields }));
    expect(status.outcome).toBe('failure');
    expect(status.failedStage).toBe('campaign');
    expect(status.createdIds).toEqual({});
    expect(status.message).not.toMatch(/success/i);
  });

  it('one malformed entry among valid ones discards the whole launch report', () => {
    for (const bad of [null, 'ad', 7, {}, { stage: 'AD', httpStatus: 200, id: 'x' }, { httpStatus: 200, id: 'x' }]) {
      expect(classifyLaunch([...allOk(), bad])).toEqual({
        outcome: 'failure',
        failedStage: 'campaign',
        createdIds: {},
        message: 'Launch failed: no valid platform response was received. Nothing was published.',
      });
    }
  });
});

describe('ENG-3470 classifyLaunch determinism', () => {
  it('the result does not depend on the order the stage results arrive in, and the input is not modified', () => {
    const results = withStage(3, { stage: 'ad', httpStatus: 400, error: 'Bad creative' }) as LaunchStageResult[];
    const snapshot = JSON.stringify(results);
    const expected = classifyLaunch(results);
    expect(classifyLaunch([...results].reverse())).toEqual(expected);
    expect(classifyLaunch([results[2], results[4], results[0], results[3], results[1]])).toEqual(expected);
    expect(classifyLaunch(results)).toEqual(expected);
    expect(JSON.stringify(results)).toBe(snapshot);
  });

  it('a later failed result for a stage overrides an earlier success for it', () => {
    const status = classifyLaunch([...allOk(), { stage: 'creative', httpStatus: 500 }]);
    expect(status.outcome).toBe('partial');
    expect(status.failedStage).toBe('creative');
    expect(status.createdIds).toEqual({ campaign: 'campaign_1', ad_set: 'ad_set_1' });
  });
});

const NOW = 1_800_000_000_000;
const acct = (platform: string, account_id: string, config: Record<string, unknown>): ConnectedAccount =>
  ({ platform, account_id, config } as unknown as ConnectedAccount);
const metaAd = (id: string, over: Record<string, unknown> = {}) =>
  acct('meta', `act_${id}`, { account_type: 'ad_account', access_token: 't', ad_account_id: `act_${id}`, ...over });

describe('ENG-3470 provider metadata', () => {
  it.each<[string, string, string, string]>([
    ['meta', 'Meta', 'Meta ad account', 'account_id'],
    ['google_ads', 'Google Ads', 'Google Ads account', 'customer_id'],
    ['x_ads', 'X Ads', 'X Ads account', 'account_id'],
    ['linkedin_ads', 'LinkedIn Ads', 'LinkedIn Ads account', 'account_id'],
  ])('%s: label, account noun and the tool argument that names the account', (platform, label, accountNoun, accountArg) => {
    const provider = ZOMA_PROVIDERS[platform as keyof typeof ZOMA_PROVIDERS];
    expect({ label: provider.label, accountNoun: provider.accountNoun, accountArg: provider.accountArg }).toEqual({ label, accountNoun, accountArg });
    // resolveProviderAccount builds its "revoked or expired" refusal by stripping the label off the noun.
    expect(provider.accountNoun.startsWith(`${provider.label} `)).toBe(true);
  });

  it('only Meta has a provider-specific unusable message', () => {
    expect(typeof META_PROVIDER.unusableMessage).toBe('function');
    for (const p of [GOOGLE_ADS_PROVIDER, X_ADS_PROVIDER, LINKEDIN_ADS_PROVIDER]) expect(p.unusableMessage).toBeUndefined();
  });

  it('LinkedIn scope requirements: reads need both read scopes, writes need rw_ads on top', () => {
    expect([...LINKEDIN_READ_SCOPES_NEEDED]).toEqual(['r_ads', 'r_ads_reporting']);
    expect(LINKEDIN_WRITE_SCOPE_NEEDED).toBe('rw_ads');
    const readOnly = acct('linkedin_ads', '1', { scopes: ['r_ads', 'r_ads_reporting'] });
    expect(linkedInConnectionHolds(readOnly, [LINKEDIN_WRITE_SCOPE_NEEDED])).toBe(false);
    expect(linkedInConnectionHolds(acct('linkedin_ads', '1', { scopes: ['r_ads', 'r_ads_reporting', 'rw_ads'] }), [LINKEDIN_WRITE_SCOPE_NEEDED])).toBe(true);
    expect(linkedInConnectionHolds(acct('linkedin_ads', '1', { scopes: [] }), LINKEDIN_READ_SCOPES_NEEDED)).toBe(false);
    expect(linkedInConnectionHolds(readOnly, [])).toBe(true);
  });

  it('provider switches re-exported here are strict: only the exact documented values turn a provider on', () => {
    for (const value of [undefined, '', 'TRUE', 'True', '1', 'yes', 'false', ' true']) {
      expect(googleToolkitEnabled({ ZOMA_GOOGLE_ENABLED: value })).toBe(false);
      expect(xAdsToolkitEnabled({ ZOMA_X_ADS_ENABLED: value })).toBe(false);
      expect(linkedInAdsToolkitEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: value })).toBe(false);
      expect(linkedInAdsWritesEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: value })).toBe(false);
    }
    expect(googleToolkitEnabled({ ZOMA_GOOGLE_ENABLED: 'true' })).toBe(true);
    expect(xAdsToolkitEnabled({ ZOMA_X_ADS_ENABLED: 'true' })).toBe(true);
    expect(linkedInAdsToolkitEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: 'read' })).toBe(true);
    expect(linkedInAdsWritesEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: 'read' })).toBe(false);
    expect(linkedInAdsToolkitEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: 'true' })).toBe(true);
    expect(linkedInAdsWritesEnabled({ ZOMA_LINKEDIN_ADS_ENABLED: 'true' })).toBe(true);
    // One provider's switch never turns on another.
    expect(xAdsToolkitEnabled({ ZOMA_GOOGLE_ENABLED: 'true', ZOMA_LINKEDIN_ADS_ENABLED: 'true' })).toBe(false);
    expect(googleToolkitEnabled({ ZOMA_X_ADS_ENABLED: 'true', ZOMA_LINKEDIN_ADS_ENABLED: 'true' })).toBe(false);
  });
});

describe('ENG-3470 which rows are a provider ad account, and their ids', () => {
  it('Meta: meta or facebook ad_account rows with a token; pages, tokenless rows and other platforms are not', () => {
    expect(META_PROVIDER.isAdAccount(metaAd('1'))).toBe(true);
    expect(META_PROVIDER.isAdAccount(acct('facebook', 'act_1', { account_type: 'ad_account', access_token: 't' }))).toBe(true);
    expect(META_PROVIDER.isAdAccount(acct('meta', '1', { account_type: 'page', access_token: 't' }))).toBe(false);
    expect(META_PROVIDER.isAdAccount(metaAd('1', { access_token: '' }))).toBe(false);
    expect(META_PROVIDER.isAdAccount(acct('google_ads', '1', { account_type: 'ad_account', access_token: 't' }))).toBe(false);
  });

  it('each provider claims only its own platform', () => {
    const rows = {
      meta: metaAd('1'),
      google_ads: acct('google_ads', 'g', { customer_id: '1' }),
      x_ads: acct('x_ads', 'x', { ad_account_id: 'a' }),
      linkedin_ads: acct('linkedin_ads', '7', { account_type: 'ad_account' }),
    };
    for (const [platform, provider] of Object.entries(ZOMA_PROVIDERS)) {
      for (const [rowPlatform, row] of Object.entries(rows)) expect(provider.isAdAccount(row)).toBe(platform === rowPlatform);
    }
  });

  it('account ids are normalized, Meta lists ad_account_id first, and a row with no id answers to nothing', () => {
    expect(META_PROVIDER.accountIds(acct('meta', 'act_22', { ad_account_id: 'act_11' }))).toEqual(['11', '22']);
    expect(META_PROVIDER.accountIds(acct('meta', 'act_22', {}))).toEqual(['22']);
    expect(GOOGLE_ADS_PROVIDER.accountIds(acct('google_ads', 'row', { customer_id: '123-456-7890' }))).toEqual(['1234567890']);
    expect(X_ADS_PROVIDER.accountIds(acct('x_ads', 'row', { ad_account_id: ' 18CE54D4X5T ' }))).toEqual(['18ce54d4x5t']);
    expect(LINKEDIN_ADS_PROVIDER.accountIds(acct('linkedin_ads', 'URN:LI:SponsoredAccount:42', {}))).toEqual(['42']);
    expect(GOOGLE_ADS_PROVIDER.accountIds(acct('google_ads', 'row', {}))).toEqual([]);
    expect(X_ADS_PROVIDER.accountIds(acct('x_ads', 'row', {}))).toEqual([]);
    expect(LINKEDIN_ADS_PROVIDER.accountIds(acct('linkedin_ads', '', {}))).toEqual([]);
  });

  it('normalizeId never throws on non-string input and returns a string', () => {
    for (const provider of Object.values(ZOMA_PROVIDERS)) {
      for (const raw of [123, 0, true, {}, [], ['a', 'b'], Symbol.iterator.toString(), '   ']) {
        expect(typeof provider.normalizeId(raw)).toBe('string');
      }
      expect(provider.normalizeId(123)).toBe('123');
      expect(provider.normalizeId('   ')).toBe('');
    }
    // Only a leading act_ is a prefix; only a leading urn is a prefix.
    expect(META_PROVIDER.normalizeId('1act_2')).toBe('1act_2');
    expect(LINKEDIN_ADS_PROVIDER.normalizeId('42urn:li:sponsoredAccount:')).toBe('42urn:li:sponsoredAccount:');
  });
});

describe('ENG-3470 Meta asset-tier refusal', () => {
  const revokedAsset = metaAd('1', { ads_scope_revoked_at: NOW - 1, ads_scope_tier: 'asset' });
  const revokedApp = metaAd('2', { ads_scope_revoked_at: NOW - 1, ads_scope_tier: 'app' });

  it('metaUnusableMessage is set only for a revoked asset-tier connection', () => {
    expect(metaUnusableMessage(revokedAsset, NOW)).toBe(META_ADS_ASSET_ACCESS_MESSAGE);
    expect(metaUnusableMessage(revokedApp, NOW)).toBeUndefined();
    expect(metaUnusableMessage(metaAd('3', { ads_scope_revoked_at: NOW - 1 }), NOW)).toBeUndefined();
    expect(metaUnusableMessage(metaAd('3', { ads_scope_tier: 'asset' }), NOW)).toBeUndefined();
    expect(metaUnusableMessage(acct('meta', 'act_3', undefined as any), NOW)).toBeUndefined();
  });

  it('a requested asset-tier account gets the asset message; an app-tier or expired one is told to reconnect', () => {
    expect(resolveProviderAccount(META_PROVIDER, [revokedAsset, revokedApp], 'act_1', NOW)).toEqual({ ok: false, kind: 'forbidden', message: META_ADS_ASSET_ACCESS_MESSAGE });
    const reconnect = { ok: false, kind: 'forbidden', message: 'The Meta connection for this ad account was revoked or expired. Reconnect Meta.' };
    expect(resolveProviderAccount(META_PROVIDER, [revokedAsset, revokedApp], '2', NOW)).toEqual(reconnect);
    expect(resolveProviderAccount(META_PROVIDER, [metaAd('4', { token_expires_at: NOW - 1 })], 'act_4', NOW))
      .toEqual({ ...reconnect, connectionRecovery: { error: 'authorization_expired', platform: 'meta' } });
  });

  it('with no account requested, the asset message is used only when it is the single Meta ad account', () => {
    expect(resolveProviderAccount(META_PROVIDER, [revokedAsset], undefined, NOW)).toEqual({ ok: false, kind: 'forbidden', message: META_ADS_ASSET_ACCESS_MESSAGE });
    const generic = { ok: false, kind: 'forbidden', message: 'No usable Meta ad account is connected. Connect or reconnect Meta.' };
    expect(resolveProviderAccount(META_PROVIDER, [revokedAsset, revokedApp], undefined, NOW)).toEqual(generic);
    expect(resolveProviderAccount(META_PROVIDER, [revokedApp], undefined, NOW)).toEqual(generic);
    // A usable second account wins over the unusable one.
    const good = metaAd('5');
    expect(resolveProviderAccount(META_PROVIDER, [revokedAsset, good], undefined, NOW)).toEqual({ ok: true, accountId: '5', account: good });
  });
});

describe('ENG-3470 resolveProviderAccount refusal texts and id matching', () => {
  const x1 = acct('x_ads', 'row1', { ad_account_id: '18ce54d4x5t', access_token: 't', access_token_secret: 's' });
  const x2 = acct('x_ads', 'row2', { ad_account_id: 'abc123', access_token: 't', access_token_secret: 's' });
  const li = (id: string, over: Record<string, unknown> = {}) => acct('linkedin_ads', id, { account_type: 'ad_account', access_token: 'a', ...over });

  it.each<[string, typeof META_PROVIDER, string]>([
    ['meta', META_PROVIDER, 'That Meta ad account is not connected to this account.'],
    ['google_ads', GOOGLE_ADS_PROVIDER, 'That Google Ads account is not connected to this account.'],
    ['x_ads', X_ADS_PROVIDER, 'That X Ads account is not connected to this account.'],
    ['linkedin_ads', LINKEDIN_ADS_PROVIDER, 'That LinkedIn Ads account is not connected to this account.'],
  ])('%s: an unknown requested account is forbidden, even when other accounts of the same provider are usable', (_p, provider, message) => {
    const others = [metaAd('1'), acct('google_ads', 'g', { customer_id: '1', refresh_token: 'r' }), x1, li('7')];
    expect(resolveProviderAccount(provider, others, 'nope-999', NOW)).toEqual({ ok: false, kind: 'forbidden', message });
    expect(resolveProviderAccount(provider, [], 'nope-999', NOW)).toEqual({ ok: false, kind: 'forbidden', message });
  });

  it.each<[string, typeof META_PROVIDER, ConnectedAccount[], string]>([
    ['google_ads', GOOGLE_ADS_PROVIDER, [acct('google_ads', 'a', { customer_id: '1', refresh_token: 'r' }), acct('google_ads', 'b', { customer_id: '2', refresh_token: 'r' })], 'Multiple Google Ads accounts are connected; pass customer_id.'],
    ['x_ads', X_ADS_PROVIDER, [x1, x2], 'Multiple X Ads accounts are connected; pass account_id.'],
    ['meta', META_PROVIDER, [metaAd('1'), metaAd('2')], 'Multiple Meta ad accounts are connected; pass account_id.'],
    ['linkedin_ads', LINKEDIN_ADS_PROVIDER, [li('7'), li('8')], 'Multiple LinkedIn Ads accounts are connected; pass account_id.'],
  ])('%s: several usable accounts and no request is ambiguous and names the argument', (_p, provider, accounts, message) => {
    expect(resolveProviderAccount(provider, accounts, undefined, NOW)).toEqual({ ok: false, kind: 'ambiguous', message });
  });

  it('a blank or whitespace request is treated as no request', () => {
    for (const blank of ['', '   ', null, undefined]) {
      expect(resolveProviderAccount(X_ADS_PROVIDER, [x1], blank, NOW)).toEqual({ ok: true, accountId: '18ce54d4x5t', account: x1 });
      expect(resolveProviderAccount(X_ADS_PROVIDER, [x1, x2], blank, NOW)).toMatchObject({ ok: false, kind: 'ambiguous' });
    }
  });

  it('a requested id matches in any accepted spelling and resolves to the normalized id', () => {
    expect(resolveProviderAccount(X_ADS_PROVIDER, [x1, x2], ' 18CE54D4X5T ', NOW)).toEqual({ ok: true, accountId: '18ce54d4x5t', account: x1 });
    const m = acct('meta', 'act_22', { account_type: 'ad_account', access_token: 't', ad_account_id: 'act_11' });
    expect(resolveProviderAccount(META_PROVIDER, [m, metaAd('3')], 'act_22', NOW)).toEqual({ ok: true, accountId: '22', account: m });
    expect(resolveProviderAccount(META_PROVIDER, [m, metaAd('3')], '11', NOW)).toEqual({ ok: true, accountId: '11', account: m });
    expect(resolveProviderAccount(META_PROVIDER, [m], undefined, NOW)).toEqual({ ok: true, accountId: '11', account: m });
    const l = li('urn:li:sponsoredAccount:42');
    expect(resolveProviderAccount(LINKEDIN_ADS_PROVIDER, [l, li('8')], 42, NOW)).toEqual({ ok: true, accountId: '42', account: l });
  });

  it('an unusable requested account names its provider in the reconnect refusal and is never resolved', () => {
    const xStale = acct('x_ads', 'row', { ad_account_id: 'abc123', access_token: 't', access_token_secret: 's', needs_reconnect: true });
    expect(resolveProviderAccount(X_ADS_PROVIDER, [x1, xStale], 'abc123', NOW)).toEqual({
      ok: false, kind: 'forbidden', message: 'The X Ads connection for this account was revoked or expired. Reconnect X Ads.',
    });
    expect(resolveProviderAccount(LINKEDIN_ADS_PROVIDER, [li('7', { token_expires_at: NOW - 1 })], '7', NOW)).toEqual({
      ok: false, kind: 'forbidden', connectionRecovery: { error: 'authorization_expired', platform: 'linkedin_ads' },
      message: 'The LinkedIn Ads connection for this account was revoked or expired. Reconnect LinkedIn Ads.',
    });
    const gDead = acct('google_ads', 'g', { customer_id: '333', access_token: 'a', token_expires_at: NOW - 1 });
    expect(resolveProviderAccount(GOOGLE_ADS_PROVIDER, [gDead], '333', NOW)).toEqual({
      ok: false, kind: 'forbidden', connectionRecovery: { error: 'authorization_expired', platform: 'google_ads' },
      message: 'The Google Ads connection for this account was revoked or expired. Reconnect Google Ads.',
    });
  });

  it('auto-selection skips unusable connections, and the caller-supplied list is not modified', () => {
    const xStale = acct('x_ads', 'row', { ad_account_id: 'abc123', access_token: 't', access_token_secret: 's', needs_reconnect: true });
    const accounts = [xStale, x1, metaAd('1')];
    const snapshot = JSON.stringify(accounts);
    expect(resolveProviderAccount(X_ADS_PROVIDER, accounts, undefined, NOW)).toEqual({ ok: true, accountId: '18ce54d4x5t', account: x1 });
    expect(resolveProviderAccount(X_ADS_PROVIDER, [xStale], undefined, NOW)).toEqual({
      ok: false, kind: 'forbidden', message: 'No usable X Ads account is connected. Connect or reconnect X Ads.',
    });
    expect(JSON.stringify(accounts)).toBe(snapshot);
  });
});
