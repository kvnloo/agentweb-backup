process.env.ZOMA_REQUIRE_PAYMENT_METHOD = 'true';
delete process.env.ZOMA_LINKEDIN_ADS_ENABLED;
/**
 * ENG-3320 (child of ENG-2887, Zoma final launch QA): onboarding and ad-platform connection
 * preflight contract, asserted on the gates production runs (mcp/zomaOnboarding.ts):
 *  - getZomaReadiness: what zoma_status reports for each step of a fresh account's setup.
 *  - assertZomaWriteReady: the write gate every Zoma toolkit calls before changing an ad account.
 *
 *  1. A fresh account moves through setup one step at a time, and a change to an ad account is
 *     refused at every step before setup is complete.
 *  2. For Meta and Google Ads, a missing token, a missing ad account, or a missing required asset
 *     (Facebook Page) is reported with a machine-readable code or named refusal and a next action.
 *  3. Everything runs offline: no network call is made by any test in this file.
 */
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() } }));
jest.mock('../services/stripeService', () => ({ stripeService: {} }));
jest.mock('../services/metaConnectUrl', () => ({ buildMetaConnectUrl: jest.fn() }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import http from 'http';
import https from 'https';
import {
  assertZomaWriteReady,
  getZomaReadiness,
  META_CREATE_PAGE_URL,
  ZomaNotReadyError,
  type ZomaOnboardingDeps,
} from '../mcp/zomaOnboarding';
import type { ZomaPlatform } from '../mcp/zomaProviders';
import { ZOMA_ADS_EXPERIENCE_QUESTION, ZOMA_NOT_INTERESTED_MESSAGE } from '../mcp/zomaAdsExperience';

const NOW = 1_800_000_000_000;
const META_TOKEN = 'EAAG-meta-secret-token';
const GOOGLE_ACCESS = 'ya29.google-secret-access';
const GOOGLE_REFRESH = '1//google-secret-refresh';
const META_LINK = 'https://www.facebook.com/v25.0/dialog/oauth?client_id=x&state=s';
const GOOGLE_LINK = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=y&state=s';
const CHECKOUT_LINK = 'https://checkout.stripe.com/c/pay/cs_setup';

const metaAccount = (over: Record<string, unknown> = {}) => ({
  platform: 'meta',
  account_id: 'act_111',
  account_name: 'Phoenix',
  config: {
    account_type: 'ad_account',
    access_token: META_TOKEN,
    ad_account_id: '111',
    currency: 'USD',
    granted_scopes: ['ads_management'],
    ...over,
  },
});

const googleAccount = (over: Record<string, unknown> = {}) => ({
  platform: 'google_ads',
  account_id: '1234567890',
  account_name: 'Phoenix Google',
  config: { customer_id: '1234567890', access_token: GOOGLE_ACCESS, refresh_token: GOOGLE_REFRESH, currency: 'USD', ...over },
});

/** A Facebook Page row: a Meta connection that is not an ad account. */
const metaPageRow = () => ({
  platform: 'meta',
  account_id: 'page_9',
  account_name: 'Phoenix Page',
  config: { account_type: 'page', access_token: META_TOKEN },
});

/** The account as it is right now; each step of setup changes one field. */
interface World {
  user: Record<string, unknown> | null;
  accounts: unknown[];
  card: boolean;
  now: number;
}

const freshWorld = (over: Partial<World> = {}): World => ({
  user: { userId: 'u1', email: 'new@customer.co' },
  accounts: [],
  card: false,
  now: NOW,
  ...over,
});

function deps(world: World, over: Partial<ZomaOnboardingDeps> = {}): ZomaOnboardingDeps & Record<string, jest.Mock> {
  return {
    getUser: jest.fn(async () => world.user),
    listAccounts: jest.fn(async () => world.accounts),
    findLiveCustomerId: jest.fn(async () => null),
    createCustomerForUser: jest.fn(async () => 'cus_new'),
    resolvePaymentMethod: jest.fn(async () => ({ hasPaymentMethod: world.card })),
    createPaymentMethodSetupSession: jest.fn(async () => ({ url: CHECKOUT_LINK })),
    buildMetaConnectUrl: jest.fn(async () => META_LINK),
    buildGoogleAdsConnectUrl: jest.fn(async () => GOOGLE_LINK),
    googleEnabled: () => true,
    xAdsEnabled: () => false,
    linkedInAdsEnabled: () => false,
    pagesUrl: () => 'https://api.agentweb.pro',
    now: () => world.now,
    ...over,
  } as any;
}

/** The refusal a premature change gets: a named error whose message says nothing changed. */
async function refusal(world: World, platform: ZomaPlatform = 'meta', over: Partial<ZomaOnboardingDeps> = {}): Promise<ZomaNotReadyError> {
  const error = await assertZomaWriteReady('u1', deps(world, over), platform).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ZomaNotReadyError);
  expect((error as ZomaNotReadyError).name).toBe('ZomaNotReadyError');
  return error as ZomaNotReadyError;
}

const fetchSpy = jest.fn(async () => {
  throw new Error('network call attempted in an offline contract test');
});
const originalFetch = (global as any).fetch;
let httpSpy: jest.SpyInstance;
let httpsSpy: jest.SpyInstance;
let errorSpy: jest.SpyInstance;

beforeAll(() => {
  (global as any).fetch = fetchSpy;
  httpSpy = jest.spyOn(http, 'request');
  httpsSpy = jest.spyOn(https, 'request');
});

beforeEach(() => {
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  errorSpy.mockRestore();
});

afterAll(() => {
  // Acceptance 3: nothing in this file reached the network.
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(httpSpy).not.toHaveBeenCalled();
  expect(httpsSpy).not.toHaveBeenCalled();
  (global as any).fetch = originalFetch;
  httpSpy.mockRestore();
  httpsSpy.mockRestore();
});

describe('ENG-3320 fresh-account onboarding steps', () => {
  it('walks a fresh account through setup; changes are refused until the last step is done', async () => {
    const world = freshWorld();

    // Step 0: just signed up. Only the ads question is asked; no link is created yet.
    let d = deps(world);
    let r = await getZomaReadiness('u1', d);
    expect(r.ads_experience).toBeNull();
    expect(r.next_step).toContain(ZOMA_ADS_EXPERIENCE_QUESTION);
    expect(r.writes_enabled).toBe(false);
    expect(r.google_ads.writes_enabled).toBe(false);
    expect(r.meta.link).toBeUndefined();
    expect(r.google_ads.link).toBeUndefined();
    expect(r.payment.link).toBeUndefined();
    expect(d.buildMetaConnectUrl).not.toHaveBeenCalled();
    expect(d.buildGoogleAdsConnectUrl).not.toHaveBeenCalled();
    expect(d.createPaymentMethodSetupSession).not.toHaveBeenCalled();
    expect((await refusal(world)).message).toMatch(/no change was made/);

    // Step 1: question answered, nothing connected. The next step is the connect link.
    world.user = { ...world.user, zomaAdsExperience: 'runs_ads' };
    r = await getZomaReadiness('u1', deps(world));
    expect(r.ads_experience).toBe('runs_ads');
    expect(r.meta).toMatchObject({ ready: false, accounts: [], link: META_LINK });
    expect(r.google_ads).toMatchObject({ available: true, ready: false, link: GOOGLE_LINK, writes_enabled: false });
    expect(r.next_step).toContain(META_LINK);
    expect(r.next_step).toContain(GOOGLE_LINK);
    expect(r.writes_enabled).toBe(false);
    expect((await refusal(world)).message).toMatch(/no change was made/);

    // Step 2: Meta connected, no payment method. The next step is the payment link.
    world.accounts = [metaAccount()];
    r = await getZomaReadiness('u1', deps(world));
    expect(r.meta.ready).toBe(true);
    expect(r.payment).toEqual({ ready: false, link: CHECKOUT_LINK });
    expect(r.next_step).toContain(CHECKOUT_LINK);
    expect(r.writes_enabled).toBe(false);
    expect((await refusal(world)).message).toBe(
      'No payment method on file, so no change was made. Reads still work. Run zoma_status for the link to add one.',
    );

    // Step 3: payment method added. Setup is complete, nothing more is created, changes are allowed.
    world.card = true;
    d = deps(world);
    r = await getZomaReadiness('u1', d);
    expect(r.payment.ready).toBe(true);
    expect(r.writes_enabled).toBe(true);
    expect(r.next_step).toBeNull();
    expect(r.blocker).toBeNull();
    expect(d.buildMetaConnectUrl).not.toHaveBeenCalled();
    expect(d.createPaymentMethodSetupSession).not.toHaveBeenCalled();
    await expect(assertZomaWriteReady('u1', deps(world))).resolves.toBeUndefined();
  });

  it('a completed setup stops allowing changes once the Meta token expires', async () => {
    const world = freshWorld({
      user: { userId: 'u1', zomaAdsExperience: 'runs_ads' },
      accounts: [metaAccount({ token_expires_at: NOW + 60_000 })],
      card: true,
    });
    expect((await getZomaReadiness('u1', deps(world))).writes_enabled).toBe(true);
    await expect(assertZomaWriteReady('u1', deps(world))).resolves.toBeUndefined();

    world.now = NOW + 120_000;
    const r = await getZomaReadiness('u1', deps(world));
    expect(r.meta).toMatchObject({ ready: false, link: META_LINK });
    expect(r.writes_enabled).toBe(false);
    expect((await refusal(world)).message).toMatch(/^No usable Meta ad account is connected, so no change was made\./);
  });

  it('a payment method alone is not enough: no connection means no changes', async () => {
    const world = freshWorld({ user: { userId: 'u1', zomaAdsExperience: 'runs_ads' }, card: true });
    const r = await getZomaReadiness('u1', deps(world));
    expect(r.payment.ready).toBe(true);
    expect(r.writes_enabled).toBe(false);
    expect(r.google_ads.writes_enabled).toBe(false);
    expect((await refusal(world, 'meta')).message).toMatch(/^No usable Meta ad account is connected/);
    expect((await refusal(world, 'google_ads')).message).toMatch(/^No usable Google Ads account is connected/);
  });

  it('"not interested" ends setup: no link is created and no step is offered', async () => {
    const world = freshWorld({ user: { userId: 'u1', zomaAdsExperience: 'not_interested' } });
    const d = deps(world);
    const r = await getZomaReadiness('u1', d);
    expect(r.next_step).toBe(ZOMA_NOT_INTERESTED_MESSAGE);
    expect(r.writes_enabled).toBe(false);
    expect(d.buildMetaConnectUrl).not.toHaveBeenCalled();
    expect(d.buildGoogleAdsConnectUrl).not.toHaveBeenCalled();
    expect(d.createPaymentMethodSetupSession).not.toHaveBeenCalled();
  });

  it('an unknown login is refused by both gates', async () => {
    const world = freshWorld({ user: null });
    await expect(getZomaReadiness('u1', deps(world))).rejects.toThrow(ZomaNotReadyError);
    expect((await refusal(world)).message).toBe('No Zoma account was found for this login.');
  });

  it('an unreadable payment state fails closed in both gates', async () => {
    const world = freshWorld({ user: { userId: 'u1', zomaAdsExperience: 'runs_ads' }, accounts: [metaAccount()], card: true });
    const down = { resolvePaymentMethod: jest.fn().mockRejectedValue(new Error('stripe down')) };
    const r = await getZomaReadiness('u1', deps(world, down));
    expect(r.payment.ready).toBe(false);
    expect(r.payment.link).toBeUndefined();
    expect(r.payment.error).toMatch(/Could not check the payment method right now/);
    expect(r.next_step).toBe(r.payment.error);
    expect(r.writes_enabled).toBe(false);
    expect((await refusal(world, 'meta', down)).message).toBe(
      'Could not verify a payment method right now, so no change was made. Try again shortly.',
    );
  });
});

describe('ENG-3320 Meta connection preflight', () => {
  const broken: Array<[string, unknown[]]> = [
    ['no connection at all', []],
    ['only a Google Ads connection', [googleAccount()]],
    ['the access token is missing', [metaAccount({ access_token: '' })]],
    ['the access token has expired', [metaAccount({ token_expires_at: NOW - 1 })]],
    ['the ads permission was revoked', [metaAccount({ ads_scope_revoked_at: '2026-12-01T00:00:00Z' })]],
    ['a Facebook Page is connected but no ad account', [metaPageRow()]],
  ];

  it.each(broken)('%s -> not ready, connect link offered, change refused', async (_name, accounts) => {
    const world = freshWorld({ user: { userId: 'u1', zomaAdsExperience: 'runs_ads' }, accounts, card: true });
    const r = await getZomaReadiness('u1', deps(world));
    expect(r.meta).toMatchObject({ ready: false, accounts: [], link: META_LINK });
    expect(r.writes_enabled).toBe(false);
    const error = await refusal(world, 'meta');
    expect(error.message).toBe('No usable Meta ad account is connected, so no change was made. Run zoma_status for the connect link.');
  });

  it('connected without the permission to change ads -> code meta_reconnect_for_changes and a reconnect link', async () => {
    const world = freshWorld({
      user: { userId: 'u1', zomaAdsExperience: 'runs_ads' },
      accounts: [metaAccount({ granted_scopes: ['ads_read'] })],
      card: true,
    });
    const r = await getZomaReadiness('u1', deps(world));
    expect(r.meta).toMatchObject({ ready: true, reason: 'meta_reconnect_for_changes', reconnect_account_ids: ['111'], link: META_LINK });
    expect(r.meta.accounts[0].ads_management).toBe('missing');
    expect(r.writes_enabled).toBe(false);
    expect(r.next_step).toContain(META_LINK);
  });

  const pageProbes: Array<[string, Record<string, unknown>]> = [
    ['no_page_exists', { has_meta_pages: false, meta_page_count: 0, accessible_page_ids: [] }],
    ['page_not_granted', { has_meta_pages: false, meta_page_count: 0, accessible_page_ids: [], existing_ads_page_id: '9001' }],
    ['no_advertiser_role', { has_meta_pages: false, meta_page_count: 2, accessible_page_ids: ['1', '2'], existing_ads_page_id: '9001' }],
  ];

  it.each(pageProbes)('missing Facebook Page -> blocker code %s with numbered fix steps', async (reason, probe) => {
    const world = freshWorld({ user: { userId: 'u1', zomaAdsExperience: 'runs_ads' }, accounts: [metaAccount(probe)], card: true });
    const r = await getZomaReadiness('u1', deps(world));
    expect(r.blocker).toMatchObject({ type: 'meta_page_access', reason, account_ids: ['111'], link: META_LINK });
    expect(r.blocker!.steps.length).toBeGreaterThanOrEqual(3);
    expect(r.blocker!.steps.join('\n')).toContain(META_LINK);
    expect(r.blocker!.create_page_url).toBe(reason === 'no_page_exists' ? META_CREATE_PAGE_URL : undefined);
    // Setup is not complete while the blocker exists: the next step is the fix, never null.
    expect(r.next_step).toContain('To fix it:');
    expect(r.next_step).toContain('1. ');
  });
});

describe('ENG-3320 Google Ads connection preflight', () => {
  const broken: Array<[string, unknown[]]> = [
    ['no connection at all', []],
    ['only a Meta connection', [metaAccount()]],
    ['no ad account (customer id) on the connection', [googleAccount({ customer_id: undefined })]],
    ['no token of either kind', [googleAccount({ access_token: undefined, refresh_token: undefined })]],
    ['expired access token and no refresh token', [googleAccount({ refresh_token: undefined, token_expires_at: NOW - 1 })]],
  ];

  it.each(broken)('%s -> not ready, connect link offered, change refused', async (_name, accounts) => {
    const world = freshWorld({ user: { userId: 'u1', zomaAdsExperience: 'runs_ads' }, accounts, card: true });
    const r = await getZomaReadiness('u1', deps(world));
    expect(r.google_ads).toEqual({ available: true, ready: false, accounts: [], writes_enabled: false, link: GOOGLE_LINK });
    const error = await refusal(world, 'google_ads');
    expect(error.message).toBe('No usable Google Ads account is connected, so no change was made. Run zoma_status for the connect link.');
  });

  it('an expired access token with a refresh token is still a usable connection', async () => {
    const world = freshWorld({
      user: { userId: 'u1', zomaAdsExperience: 'runs_ads' },
      accounts: [googleAccount({ token_expires_at: NOW - 1 })],
      card: true,
    });
    const d = deps(world);
    const r = await getZomaReadiness('u1', d);
    expect(r.google_ads).toMatchObject({ available: true, ready: true, writes_enabled: true });
    expect(r.google_ads.accounts).toEqual([{ customer_id: '1234567890', name: 'Phoenix Google', currency: 'USD', login_customer_id: undefined }]);
    expect(r.google_ads.link).toBeUndefined();
    expect(d.buildGoogleAdsConnectUrl).not.toHaveBeenCalled();
    await expect(assertZomaWriteReady('u1', deps(world), 'google_ads')).resolves.toBeUndefined();
  });

  it('connected but no payment method -> Google changes stay off and are refused', async () => {
    const world = freshWorld({ user: { userId: 'u1', zomaAdsExperience: 'runs_ads' }, accounts: [googleAccount()] });
    const r = await getZomaReadiness('u1', deps(world));
    expect(r.google_ads).toMatchObject({ ready: true, writes_enabled: false });
    expect(r.next_step).toContain(CHECKOUT_LINK);
    expect((await refusal(world, 'google_ads')).message).toMatch(/^No payment method on file, so no change was made\./);
  });

  it('Google Ads switched off on this deployment -> code google_ads_provider_disabled, no link', async () => {
    const world = freshWorld({ user: { userId: 'u1', zomaAdsExperience: 'runs_ads' }, accounts: [googleAccount()], card: true });
    const d = deps(world, { googleEnabled: () => false });
    const r = await getZomaReadiness('u1', d);
    expect(r.google_ads).toEqual({ available: false, ready: false, accounts: [], writes_enabled: false, reason: 'google_ads_provider_disabled' });
    expect(d.buildGoogleAdsConnectUrl).not.toHaveBeenCalled();
  });
});

describe('ENG-3320 nothing reported to the caller carries a stored token', () => {
  const secrets = [META_TOKEN, GOOGLE_ACCESS, GOOGLE_REFRESH];
  const worlds: Array<[string, Partial<World>]> = [
    ['fully set up', { accounts: [metaAccount(), googleAccount()], card: true }],
    ['Meta expired, Google without an ad account', { accounts: [metaAccount({ token_expires_at: NOW - 1 }), googleAccount({ customer_id: undefined })], card: true }],
    ['Meta without a Facebook Page', { accounts: [metaAccount({ has_meta_pages: false, meta_page_count: 0 })], card: true }],
    ['no payment method', { accounts: [metaAccount(), googleAccount()] }],
  ];

  it.each(worlds)('%s', async (_name, over) => {
    const world = freshWorld({ user: { userId: 'u1', zomaAdsExperience: 'runs_ads' }, ...over });
    const reported = [JSON.stringify(await getZomaReadiness('u1', deps(world)))];
    for (const platform of ['meta', 'google_ads'] as const) {
      const error = await assertZomaWriteReady('u1', deps(world), platform).then(() => null, (e: Error) => e);
      if (error) reported.push(error.message);
    }
    for (const secret of secrets) expect(reported.join('\n')).not.toContain(secret);
  });
});
