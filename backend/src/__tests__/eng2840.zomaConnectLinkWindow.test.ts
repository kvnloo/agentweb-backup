/**
 * ENG-2840 — a Zoma ad-account connect link is a bearer link: its signed OAuth state names the user
 * and whoever holds it can attach an ad account to that user, with no session. The pages behind it
 * are public and offer a fresh link when something fails, so they may do that only within one hour of
 * the FIRST link of the chain (its signed iat, carried through every re-issued state and picker
 * token). Links the user's agent asks for start a new chain.
 *
 * Each state also names the platform it was signed for, and only that platform's callback takes it,
 * so one link cannot attach accounts on all three. States signed before that name existed carry none.
 *
 * Real link builders, state verification, picker tokens and page functions. Faked: provider config,
 * the provider's token exchange / account connect, persistence, and the clock (Date.now).
 */
jest.mock('../config/integrations', () => ({
  ...jest.requireActual('../config/integrations'),
  getGoogleAdsConfig: async () => ({
    clientId: 'g-cid', redirectUri: 'https://api.test/api/oauth/google-ads/callback',
    scopes: ['https://www.googleapis.com/auth/adwords'], authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  }),
  getLinkedInAdsConfig: async () => ({
    clientId: 'li-cid', redirectUri: 'https://api.test/api/oauth/linkedin-ads/callback',
    scopes: ['r_basicprofile', 'r_ads', 'rw_ads', 'r_ads_reporting'], authorizationUrl: 'https://www.linkedin.com/oauth/v2/authorization',
  }),
}));
jest.mock('../utils/secretsManager', () => ({ getMetaCredentials: async () => ({ clientId: 'meta-app-id' }) }));
let mockAccounts: any[] = [];
jest.mock('../services/db', () => ({ userDb: {
  getUserById: async () => ({ userId: 'u1', email: 'owner@shop.example', zomaAdsExperience: 'runs_ads' }),
  getUserByIdConsistent: async (userId: string) => userId === 'u1' ? { userId, isAdmin: false, zomaMetaCatalogs: true } : undefined,
} }));
import { metaCatalogsEnabledForUserId } from '../mcp/zomaCatalogAccess';
test('catalog access is scoped to the linked user', async () => {
  await expect(metaCatalogsEnabledForUserId('u1', { ZOMA_META_CATALOGS: 'off' })).resolves.toBe(true);
  await expect(metaCatalogsEnabledForUserId('other', { ZOMA_META_CATALOGS: 'off' })).resolves.toBe(false);
});
jest.mock('../services/connectedAccountsDb', () => ({
  getAccountsByUserId: async () => [],
  getAccountsByUserIdIncludingOrgShared: async () => mockAccounts,
}));
jest.mock('../services/stripeService', () => ({ stripeService: {} }));
jest.mock('../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), noteSignup: jest.fn(), zomaMilestone: jest.fn() }));
jest.mock('../services/journeyTracking', () => ({ aliasJourney: jest.fn(), anonymousSetupId: (id: string) => id, trackJourney: jest.fn() }));
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: {} }));

import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import { getJwtSecret } from '../config/jwt';
import { executeMetaToolkitWrite } from '../mcp/metaToolkitWrites';
import {
  buildZomaMcpMetaConnectUrl,
  completeMetaConnect,
  defaultZomaDeviceFlowDeps,
  resumeInBrowser,
  selectMetaAccounts,
  ZOMA_BACK_TO_AGENT,
  type ZomaDeviceFlowDeps,
} from '../mcp/zomaDeviceFlow';
import { completeGoogleConnect, defaultZomaGoogleDeps, selectGoogleAccounts, type ZomaGoogleDeps } from '../mcp/zomaGoogleConnect';
import { completeLinkedInAdsConnect, defaultZomaLinkedInAdsDeps, selectLinkedInAdsAccounts, type ZomaLinkedInAdsDeps } from '../mcp/zomaLinkedInAdsConnect';
import { getZomaReadiness } from '../mcp/zomaOnboarding';
import { defaultZomaLinkCodec, ZOMA_MCP_SETUP, type ZomaLinkPurpose } from '../mcp/zomaSetupLinks';

const T0 = Date.parse('2026-12-03T10:00:00.000Z');
const T0_SEC = T0 / 1000;
let nowMs = T0;
/** Move the clock to `minute` minutes after the first link was issued. */
const at = (minute: number) => { nowMs = T0 + minute * 60_000; };

beforeEach(() => {
  nowMs = T0;
  jest.spyOn(Date, 'now').mockImplementation(() => nowMs);
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const stateOf = (url: string) => new URL(url).searchParams.get('state')!;
const claimsOf = (state: string) => jwt.verify(state, getJwtSecret()) as Record<string, any>;
/** Everything a page says to the person looking at it. */
const said = (page: any) => [page.message, ...(page.steps ?? [])].join(' ');
const SENT_BACK = /Go back to your agent|ask your agent for a fresh Meta connect link/i;
type Params = { state: string; code?: string; error?: string };
/** One arrival at a public callback whose code exchange WOULD succeed: only a refusal stops it. */
const arrival = async (run: (exchange: jest.Mock, connect: jest.Mock) => Promise<any>, exchange: jest.Mock) => {
  const connect = jest.fn().mockResolvedValue({ ok: true, accounts: [] });
  return { page: await run(exchange, connect), exchange, connect };
};

// ─── Meta ────────────────────────────────────────────────────────────────────

const metaAccounts = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ account_id: String(111 * (i + 1)), name: `Acct ${i + 1}`, currency: 'USD', account_status: 1 }));
const metaFound = (n: number) => jest.fn().mockResolvedValue({ flow: 'marketing', tokenSessionId: 'ts', adAccounts: metaAccounts(n) });
const pageBlocker = { type: 'meta_page_access', reason: 'no_page_exists', account_ids: ['111'], message: 'No Facebook Page can be used for ads.', steps: [] };
const metaDeps = (over: Record<string, unknown> = {}): ZomaDeviceFlowDeps => ({
  now: defaultZomaDeviceFlowDeps.now,
  links: defaultZomaDeviceFlowDeps.links,
  verifyMetaState: defaultZomaDeviceFlowDeps.verifyMetaState,
  mintMcpMetaLink: defaultZomaDeviceFlowDeps.mintMcpMetaLink,
  finalizeMeta: jest.fn().mockRejectedValue(new Error('This authorization code has been used.')),
  connectAdAccounts: jest.fn().mockResolvedValue(undefined),
  readiness: jest.fn().mockResolvedValue({ blocker: null }),
  ...over,
}) as unknown as ZomaDeviceFlowDeps;

// ─── Google / LinkedIn ───────────────────────────────────────────────────────

const googleLeaf = (customerId: string) => ({ type: 'leaf', customerId, name: `Acct ${customerId}`, currency: 'EUR', loginCustomerId: customerId, testAccount: false });
const googleFound = (ids: string[], extra: Record<string, unknown> = {}) =>
  jest.fn().mockResolvedValue({ tokenSessionId: 'ts', connectableLeaves: ids.map(googleLeaf), accountTree: [], notEnabledCustomerIds: [], ...extra });
/** Google's 401 for a login that has never used Google Ads: the callback treats it as "no account". */
const notAdsUser = () =>
  Object.assign(new Error('Request failed with status code 401'), {
    response: { status: 401, data: { error: { details: [{ errors: [{ errorCode: { authenticationError: 'NOT_ADS_USER' } }] }] } } },
  });
const googleDeps = (over: Partial<ZomaGoogleDeps> = {}): ZomaGoogleDeps => ({
  ...defaultZomaGoogleDeps,
  enabled: () => true,
  finalize: jest.fn().mockRejectedValue(new Error('invalid_grant')),
  connect: jest.fn().mockResolvedValue({ ok: false, reason: 'invalid_session' }),
  ...over,
});

const linkedInFound = (n: number, extra: Record<string, unknown> = {}) =>
  jest.fn().mockResolvedValue({
    tokenSessionId: 'ts', listFailed: false,
    adAccounts: Array.from({ length: n }, (_, i) => ({ id: 5001 + i, name: `Acct ${i + 1}`, currency: 'EUR', status: 'ACTIVE' })),
    ...extra,
  });
const linkedInDeps = (over: Partial<ZomaLinkedInAdsDeps> = {}): ZomaLinkedInAdsDeps => ({
  ...defaultZomaLinkedInAdsDeps,
  enabled: () => true,
  getUserEmail: async () => 'owner@shop.example',
  finalize: jest.fn().mockRejectedValue(new Error('invalid_grant')),
  connect: jest.fn().mockResolvedValue({ ok: false, reason: 'invalid_session' }),
  ...over,
});

// ─── The three connect flows ─────────────────────────────────────────────────

interface Flow {
  name: string;
  /** The name its connect states carry. */
  platform: 'meta' | 'google_ads' | 'linkedin_ads';
  /** The public callback receiving `params`. */
  arrive: (params: Params) => ReturnType<typeof arrival>;
  /** What the callback says about a state it will not take. */
  invalid: string;
  /** The link zoma_status hands the agent. */
  first: () => Promise<string>;
  /** The public callback with nothing but the state and an error. */
  decline: (state: string) => Promise<any>;
  declined: { title: string; message: string; retryLabel: string };
  /** Every way these browser pages offer a new link, each ending on that page. */
  offers: Array<[string, (state: string) => Promise<any>]>;
  /** A picker reached now and submitted `later` minutes after the first link, ending on a page that offers a new link. */
  picker: { purpose: ZomaLinkPurpose; open: (state: string) => Promise<any>; submit: (token: string) => Promise<any> };
}

const meta: Flow = {
  name: 'Meta',
  platform: 'meta',
  arrive: (params) => arrival((finalizeMeta, connectAdAccounts) => completeMetaConnect(params, metaDeps({ finalizeMeta, connectAdAccounts })), metaFound(1)),
  invalid: 'This Meta connection link is invalid or has expired. Ask your agent for a new link.',
  first: () => buildZomaMcpMetaConnectUrl('u1'),
  decline: (state) => completeMetaConnect({ state, error: 'access_denied' }, metaDeps()),
  declined: { title: 'Meta not connected', message: 'Meta was not connected. Zoma needs access to your ad account to continue.', retryLabel: 'Connect Meta again' },
  offers: [
    ['declined consent', (state) => completeMetaConnect({ state, error: 'access_denied' }, metaDeps())],
    ['state only', (state) => completeMetaConnect({ state }, metaDeps())],
    ['junk code', (state) => completeMetaConnect({ state, code: 'junk' }, metaDeps())],
    ['no ad account', (state) => completeMetaConnect({ state, code: 'c' }, metaDeps({ finalizeMeta: metaFound(0) }))],
    ['ad accounts unavailable', (state) =>
      completeMetaConnect({ state, code: 'c' }, metaDeps({ finalizeMeta: jest.fn().mockResolvedValue({ flow: 'marketing', tokenSessionId: 'ts', adAccounts: [], adAccountsError: 'boom' }) }))],
    ['Page blocker after connecting', (state) =>
      completeMetaConnect({ state, code: 'c' }, metaDeps({ finalizeMeta: metaFound(1), readiness: jest.fn().mockResolvedValue({ blocker: pageBlocker }) }))],
    ['Page blocker after the picker', async (state) => {
      const deps = metaDeps({ finalizeMeta: metaFound(2), readiness: jest.fn().mockResolvedValue({ blocker: pageBlocker }) });
      const picker: any = await completeMetaConnect({ state, code: 'c' }, deps);
      return selectMetaAccounts({ t: picker.token, account_id: '111' }, deps);
    }],
  ],
  picker: {
    purpose: 'pick_meta_account',
    open: (state) => completeMetaConnect({ state, code: 'c' }, metaDeps({ finalizeMeta: metaFound(2) })),
    submit: (t) => selectMetaAccounts({ t, account_id: '111' }, metaDeps({ readiness: jest.fn().mockResolvedValue({ blocker: pageBlocker }) })),
  },
};

const google: Flow = {
  name: 'Google Ads',
  platform: 'google_ads',
  arrive: (params) => arrival((finalize, connect) => completeGoogleConnect(params, googleDeps({ finalize, connect })), googleFound(['1234567890'])),
  invalid: `This Google Ads connection link is invalid or has expired.\n\n${ZOMA_BACK_TO_AGENT}`,
  first: () => defaultZomaGoogleDeps.mintLink('u1'),
  decline: (state) => completeGoogleConnect({ state, error: 'access_denied' }, googleDeps()),
  declined: { title: 'Google Ads not connected', message: 'Google Ads was not connected. Zoma needs read access to your Google Ads account to continue.', retryLabel: 'Connect Google Ads again' },
  offers: [
    ['declined consent', (state) => completeGoogleConnect({ state, error: 'access_denied' }, googleDeps())],
    ['state only', (state) => completeGoogleConnect({ state }, googleDeps())],
    ['junk code', (state) => completeGoogleConnect({ state, code: 'junk' }, googleDeps())],
    ['no account', (state) => completeGoogleConnect({ state, code: 'c' }, googleDeps({ finalize: googleFound([]) }))],
    ['login never used Google Ads', (state) => completeGoogleConnect({ state, code: 'c' }, googleDeps({ finalize: jest.fn().mockRejectedValue(notAdsUser()) }))],
    ['account not enabled', (state) => completeGoogleConnect({ state, code: 'c' }, googleDeps({ finalize: googleFound([], { notEnabledCustomerIds: ['999'] }) }))],
    ['manager without clients', (state) =>
      completeGoogleConnect({ state, code: 'c' }, googleDeps({ finalize: googleFound([], { accountTree: [{ type: 'manager', customerId: '9', children: [] }] }) }))],
    ['single account not saved', (state) => completeGoogleConnect({ state, code: 'c' }, googleDeps({ finalize: googleFound(['111']) }))],
    ['single account save throws', (state) =>
      completeGoogleConnect({ state, code: 'c' }, googleDeps({ finalize: googleFound(['111']), connect: jest.fn().mockRejectedValue(new Error('db')) }))],
    ['picked account not saved', async (state) => {
      const deps = googleDeps({ finalize: googleFound(['111', '222']) });
      const picker: any = await completeGoogleConnect({ state, code: 'c' }, deps);
      return selectGoogleAccounts({ t: picker.token, account_id: '111' }, deps);
    }],
  ],
  picker: {
    purpose: 'pick_google_account',
    open: (state) => completeGoogleConnect({ state, code: 'c' }, googleDeps({ finalize: googleFound(['111', '222']) })),
    submit: (t) => selectGoogleAccounts({ t, account_id: '111' }, googleDeps()),
  },
};

const linkedIn: Flow = {
  name: 'LinkedIn Ads',
  platform: 'linkedin_ads',
  arrive: (params) => arrival((finalize, connect) => completeLinkedInAdsConnect(params, linkedInDeps({ finalize, connect })), linkedInFound(1)),
  invalid: `This LinkedIn Ads connection link is invalid or has expired.\n\n${ZOMA_BACK_TO_AGENT}`,
  first: () => defaultZomaLinkedInAdsDeps.mintLink('u1'),
  decline: (state) => completeLinkedInAdsConnect({ state, error: 'user_cancelled_authorize' }, linkedInDeps()),
  declined: { title: 'LinkedIn Ads not connected', message: 'LinkedIn Ads was not connected. Zoma needs read access to your LinkedIn ad account to continue.', retryLabel: 'Connect LinkedIn Ads again' },
  offers: [
    ['declined consent', (state) => completeLinkedInAdsConnect({ state, error: 'user_cancelled_authorize' }, linkedInDeps())],
    ['state only', (state) => completeLinkedInAdsConnect({ state }, linkedInDeps())],
    ['junk code', (state) => completeLinkedInAdsConnect({ state, code: 'junk' }, linkedInDeps())],
    ['account list failed', (state) => completeLinkedInAdsConnect({ state, code: 'c' }, linkedInDeps({ finalize: linkedInFound(0, { listFailed: true }) }))],
    ['no ad account', (state) => completeLinkedInAdsConnect({ state, code: 'c' }, linkedInDeps({ finalize: linkedInFound(0) }))],
    ['picked account not saved', async (state) => {
      const deps = linkedInDeps({ finalize: linkedInFound(1) });
      const picker: any = await completeLinkedInAdsConnect({ state, code: 'c' }, deps);
      return selectLinkedInAdsAccounts({ t: picker.token, account_id: '5001' }, deps);
    }],
    ['picked account save throws', async (state) => {
      const deps = linkedInDeps({ finalize: linkedInFound(1), connect: jest.fn().mockRejectedValue(new Error('db')) });
      const picker: any = await completeLinkedInAdsConnect({ state, code: 'c' }, deps);
      return selectLinkedInAdsAccounts({ t: picker.token, account_id: '5001' }, deps);
    }],
  ],
  picker: {
    purpose: 'pick_linkedin_account',
    open: (state) => completeLinkedInAdsConnect({ state, code: 'c' }, linkedInDeps({ finalize: linkedInFound(1) })),
    submit: (t) => selectLinkedInAdsAccounts({ t, account_id: '5001' }, linkedInDeps()),
  },
};

/** A still-valid state, `minute` minutes into the chain that began at T0, obtained only by declining on the public callback. */
async function chainStateAt(flow: Flow, minute: number): Promise<string> {
  at(0);
  let state = stateOf(await flow.first());
  for (let m = 9; m < minute; m += 9) {
    at(m);
    state = stateOf((await flow.decline(state)).retryUrl);
  }
  at(minute);
  return state;
}

describe.each([meta, google, linkedIn].map((f): [string, Flow] => [f.name, f]))('%s connect link chain', (_name, flow) => {
  it('a leaked link cannot be renewed for ever by failing on purpose', async () => {
    let state = stateOf(await flow.first());
    const offeredAt: number[] = [];
    let page: any;
    // Four and a half hours of renewing the link a minute before it would expire.
    for (let minute = 9; minute <= 270; minute += 9) {
      at(minute);
      page = await flow.decline(state);
      if (!page.retryUrl) break;
      offeredAt.push(minute);
      state = stateOf(page.retryUrl);
    }
    expect(offeredAt).toEqual([9, 18, 27, 36, 45, 54]);
    expect(page).toEqual({ kind: 'page', status: 400, title: flow.declined.title, message: `${flow.declined.message}\n\n${ZOMA_BACK_TO_AGENT}` });
  });

  it('declining twice within the hour shows the same page and retry button as the first time', async () => {
    let state = stateOf(await flow.first());
    expect(claimsOf(state)).not.toHaveProperty('chainIat');
    for (const minute of [2, 7]) {
      at(minute);
      const page: any = await flow.decline(state);
      expect(page).toEqual({ kind: 'page', status: 400, ...flow.declined, retryUrl: expect.any(String) });
      state = stateOf(page.retryUrl);
      expect(claimsOf(state)).toMatchObject({ userId: 'u1', zoma: ZOMA_MCP_SETUP, zomaPlatform: flow.platform, iat: T0_SEC + minute * 60, chainIat: T0_SEC });
    }
  });

  it.each(flow.offers)('%s: a new link at 59 minutes, none from 60 on', async (_label, run) => {
    const inside: any = await run(await chainStateAt(flow, 59));
    expect(inside.retryUrl).toEqual(expect.any(String));
    expect(claimsOf(stateOf(inside.retryUrl))).toMatchObject({ userId: 'u1', zomaPlatform: flow.platform, chainIat: T0_SEC });
    expect(said(inside)).not.toMatch(SENT_BACK);

    for (const minute of [60, 61]) {
      const after: any = await run(await chainStateAt(flow, minute));
      expect(after.retryUrl).toBeUndefined();
      expect(after.status).toBe(inside.status);
      expect(after.title).toBe(inside.title);
      expect(after.message.startsWith(inside.message)).toBe(true);
      expect(said(after)).toMatch(SENT_BACK);
    }
  });

  it('the picker token carries the first iat: submitted after the hour it offers no new link', async () => {
    const picker: any = await flow.picker.open(await chainStateAt(flow, 55));
    expect(picker.kind).toBe('pick_account');
    expect(defaultZomaLinkCodec.verify(picker.token, flow.picker.purpose)).toMatchObject({ uid: 'u1', chainIat: T0_SEC });

    at(56);
    const inside: any = await flow.picker.submit(picker.token);
    expect(claimsOf(stateOf(inside.retryUrl))).toMatchObject({ zomaPlatform: flow.platform, chainIat: T0_SEC });

    at(61);
    const after: any = await flow.picker.submit(picker.token);
    expect(after.kind).toBe('page');
    expect(after.retryUrl).toBeUndefined();
    expect(said(after)).toMatch(SENT_BACK);
  });

  it('a link the agent asks for later starts a new chain', async () => {
    at(180);
    const page: any = await flow.decline(stateOf(await flow.first()));
    expect(claimsOf(stateOf(page.retryUrl))).toMatchObject({ chainIat: T0_SEC + 180 * 60 });
  });

  it('a state whose issue time is unknown gets no new link', async () => {
    const undated = jwt.sign({ userId: 'u1', zoma: ZOMA_MCP_SETUP }, getJwtSecret(), { expiresIn: '10m', noTimestamp: true });
    const page: any = await flow.decline(undated);
    expect(page.title).toBe(flow.declined.title);
    expect(page.retryUrl).toBeUndefined();
    expect(page.message).toContain(ZOMA_BACK_TO_AGENT);
  });
});

const flows = [meta, google, linkedIn].map((f): [string, Flow] => [f.name, f]);
const crossed = [meta, google, linkedIn].flatMap((from) =>
  [meta, google, linkedIn].filter((to) => to !== from).map((to): [string, string, Flow, Flow] => [from.name, to.name, from, to]));

describe('an MCP connect state works only at the callback of the platform it names', () => {
  it.each(crossed)('a %s link is refused by the %s callback: nothing is exchanged, connected or offered', async (_from, _to, from, to) => {
    const first = stateOf(await from.first());
    for (const state of [first, await chainStateAt(from, 9)]) {
      for (const outcome of [{ code: 'c' }, { error: 'access_denied' }]) {
        const { page, exchange, connect } = await to.arrive({ state, ...outcome });
        expect(page).toEqual({ kind: 'page', status: 400, title: 'Zoma setup', message: to.invalid });
        expect(exchange).not.toHaveBeenCalled();
        expect(connect).not.toHaveBeenCalled();
      }
    }
  });

  it.each(flows)('%s: its own link reaches the code exchange', async (_name, flow) => {
    const { exchange } = await flow.arrive({ state: stateOf(await flow.first()), code: 'c' });
    expect(exchange).toHaveBeenCalledWith('u1', 'c');
  });

  it.each(flows)('%s: a state signed before the deploy names no platform and still works; its retry link names this one', async (_name, flow) => {
    const unnamed = jwt.sign({ userId: 'u1', zoma: ZOMA_MCP_SETUP, nonce: 'n' }, getJwtSecret(), { expiresIn: '10m' });
    expect((await flow.arrive({ state: unnamed, code: 'c' })).exchange).toHaveBeenCalledWith('u1', 'c');
    at(5);
    const page: any = await flow.decline(unnamed);
    expect(page).toEqual({ kind: 'page', status: 400, ...flow.declined, retryUrl: expect.any(String) });
    expect(claimsOf(stateOf(page.retryUrl))).toMatchObject({ zomaPlatform: flow.platform, chainIat: T0_SEC });
  });
});

describe('every MCP connect link the agent hands out names its platform', () => {
  const env = { ...process.env };
  beforeEach(() => {
    mockAccounts = [];
    process.env.ZOMA_GOOGLE_ENABLED = 'true';
    process.env.ZOMA_LINKEDIN_ADS_ENABLED = 'true';
  });
  afterAll(() => { process.env = env; });

  const platformOf = (url: string) => claimsOf(stateOf(url)).zomaPlatform;
  const metaLinkIn = (value: unknown) => JSON.stringify(value).match(/https:\/\/www\.facebook\.com\/[^\s"\\]*dialog\/oauth[^\s"\\]*/)![0];

  it('zoma_status: the Meta, Google Ads and LinkedIn Ads links', async () => {
    const status = await getZomaReadiness('u1');
    expect(platformOf(status.meta.link!)).toBe('meta');
    expect(platformOf(status.google_ads.link!)).toBe('google_ads');
    expect(platformOf(status.linkedin_ads!.link!)).toBe('linkedin_ads');
  });

  it('the Meta reconnect link for a missing Facebook Page, from zoma_status and from a refused ad', async () => {
    mockAccounts = [{
      platform: 'meta', account_id: 'act_111', account_name: 'Acct 1',
      config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'], has_meta_pages: false },
    }];
    expect(platformOf(metaLinkIn((await getZomaReadiness('u1')).blocker))).toBe('meta');
    const refusal = await executeMetaToolkitWrite('u1', { entity_type: 'AD', action: 'CREATE', account_id: '111', ad_set_id: '22', params: { name: 'Ad', creative_id: '33' } })
      .then(() => '', (error: Error) => error.message);
    expect(platformOf(metaLinkIn(refusal))).toBe('meta');
  });

  // A state that names no platform passes as one signed before the deploy, so a new one must not be written by hand.
  it('no source file writes an MCP connect state without zomaMcpStateClaims', () => {
    const src = path.join(__dirname, '..');
    const byHand = (fs.readdirSync(src, { recursive: true }) as string[])
      .filter((file) => file.endsWith('.ts') && !file.includes('__tests__') && file !== path.join('mcp', 'zomaSetupLinks.ts'))
      .flatMap((file) => fs.readFileSync(path.join(src, file), 'utf8').split('\n')
        .filter((line) => /\bzoma:[^,}]*(ZOMA_MCP_SETUP|['"]mcp['"])/.test(line) && !/^\s*(\*|\/\/|\/\*)/.test(line) && !line.includes('purpose:'))
        .map((line) => `${file}: ${line.trim()}`));
    expect(byHand).toEqual([]);
  });
});

describe('device-flow setups (unchanged): retry links die with the device', () => {
  const deviceId = 'a'.repeat(64);
  const deviceDeps = () =>
    ({
      ...metaDeps(),
      backendUrl: () => 'https://api.test',
      store: {
        getDevice: jest.fn().mockResolvedValue({ deviceId, status: 'approved', userId: 'u1', expiresAt: T0 + 3600_000 }),
        appendEvent: jest.fn().mockResolvedValue(undefined),
      },
    }) as unknown as ZomaDeviceFlowDeps;
  const deviceState = () => jwt.sign({ userId: 'u1', zoma: deviceId }, getJwtSecret(), { expiresIn: '10m' });

  it('neither a fresh-looking Meta state nor an earlier retry link opens anything once the device has expired', async () => {
    const deps = deviceDeps();
    at(55);
    const state = deviceState();
    const page: any = await completeMetaConnect({ state, error: 'access_denied' }, deps);
    const token = new URL(page.retryUrl).searchParams.get('t');

    at(61);
    const late: any = await completeMetaConnect({ state, error: 'access_denied' }, deps);
    expect(late).toMatchObject({ kind: 'page', status: 400, title: 'Zoma setup' });
    expect(late.retryUrl).toBeUndefined();
    const resumed: any = await resumeInBrowser(token, deps);
    expect(resumed).toMatchObject({ kind: 'page', status: 400, title: 'Zoma setup' });
    expect(resumed.retryUrl).toBeUndefined();
  });
});
