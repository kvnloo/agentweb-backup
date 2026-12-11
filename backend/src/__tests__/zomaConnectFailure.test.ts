/**
 * A browser connect that ends on a failure page reaches the agent waiting in zoma_status (Manan 2026-12-09:
 * an X login with no X Ads account showed "No X Ads account" in the browser while the agent heard
 * "No change yet" for 10 minutes). Also: the Custom Audience Terms wait says what to do when Meta tells
 * the user they lack permission to accept.
 *
 * Real: zoma_status, the setup signature, the X / Meta / Google / LinkedIn callback page functions.
 * Faked: the user row, providers' token exchange and account listing, the failure store.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'zoma-connect-failure-test-secret';

jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() } }));
jest.mock('../services/stripeService', () => ({ stripeService: {} }));
jest.mock('../services/metaConnectUrl', () => ({ buildMetaConnectUrl: jest.fn() }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: {} }));
jest.mock('../services/journeyTracking', () => ({ aliasJourney: jest.fn(), anonymousSetupId: (id: string) => id, trackJourney: jest.fn() }));
jest.mock('../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), noteSignup: jest.fn(), zomaMilestone: jest.fn() }));

import { runZomaTool, type ZomaOnboardingDeps } from '../mcp/zomaOnboarding';
import { parseZomaConnectFailure, type ZomaConnectFailure, type ZomaConnectFailureStore } from '../mcp/zomaConnectFailure';
import { completeXAdsConnect, PendingXConnects, type ZomaXAdsConnectDeps } from '../mcp/zomaXAdsConnect';
import { completeMetaConnect, type ZomaDeviceFlowDeps } from '../mcp/zomaDeviceFlow';
import { completeGoogleConnect, type ZomaGoogleDeps } from '../mcp/zomaGoogleConnect';
import { completeLinkedInAdsConnect, selectLinkedInAdsAccounts, type ZomaLinkedInAdsDeps } from '../mcp/zomaLinkedInAdsConnect';
import { defaultZomaLinkCodec, ZOMA_MCP_SETUP } from '../mcp/zomaSetupLinks';

const NOW = 1_800_000_000_000;
const NOW_SEC = NOW / 1000;
const CONNECT = 'https://www.facebook.com/v25.0/dialog/oauth?state=s';

beforeEach(() => {
  jest.spyOn(Date, 'now').mockImplementation(() => NOW);
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const metaAccount = () => ({
  platform: 'meta',
  account_id: 'act_111',
  account_name: 'Shop',
  config: {
    account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', currency: 'USD', granted_scopes: ['ads_management'],
    has_meta_pages: true, meta_page_count: 1, accessible_page_ids: ['1'],
  },
});

const xFailure = (at = new Date(NOW).toISOString()): ZomaConnectFailure => ({
  platform: 'x_ads',
  title: 'No X Ads account',
  message: 'This X login (@someone) cannot manage any X Ads account. Create one at https://ads.x.com (or ask its owner to add you).',
  at,
});

const user = (over: Record<string, unknown> = {}) => ({ userId: 'u1', zomaAdsExperience: 'runs_ads', email: 'a@b.co', ...over });

function deps(over: Record<string, unknown> = {}) {
  return {
    getUser: jest.fn().mockResolvedValue(user()),
    listAccounts: jest.fn().mockResolvedValue([metaAccount()]),
    findLiveCustomerId: jest.fn(),
    createCustomerForUser: jest.fn(),
    resolvePaymentMethod: jest.fn().mockResolvedValue({ hasPaymentMethod: true }),
    createPaymentMethodSetupSession: jest.fn(),
    buildMetaConnectUrl: jest.fn().mockResolvedValue(CONNECT),
    googleEnabled: () => false,
    xAdsEnabled: () => false,
    linkedInAdsEnabled: () => false,
    pagesUrl: () => 'https://api.agentweb.pro',
    now: () => NOW,
    getUsage: jest.fn(),
    sleep: jest.fn(async () => undefined),
    ...over,
  } as unknown as ZomaOnboardingDeps & Record<string, jest.Mock>;
}

const status = async (d: ZomaOnboardingDeps, args: Record<string, unknown> = {}) => (await runZomaTool('zoma_status', args, { userId: 'u1' }, d)) as any;

describe('zoma_status and a failed browser connect', () => {
  it('a failure shown during the wait ends it with the page\'s words, not "No change yet"', async () => {
    const since = (await status(deps())).setup_state;
    const getUser = jest.fn()
      .mockResolvedValueOnce(user()) // first read of the wait
      .mockResolvedValueOnce(user()) // first poll
      .mockResolvedValue(user({ zomaLastConnectFailure: xFailure() }));
    const r = await status(deps({ getUser }), { wait: true, since });
    expect(r.waited).toEqual({ changed: true, seconds: 6 });
    expect(r.summary).toMatch(/^The user's browser connect did not finish/);
    expect(r.summary).toContain('The last X Ads connect did not finish. The page told the user: "No X Ads account. This X login (@someone) cannot manage any X Ads account.');
    expect(r.summary).not.toContain('No change yet');
    expect(r.connect_failure).toMatchObject({ platform: 'x_ads', title: 'No X Ads account' });
    expect(r.setup_state).not.toBe(since);
  });

  it('a failure shown between two calls returns at once with the same words', async () => {
    const since = (await status(deps())).setup_state;
    const earlier = xFailure(new Date(NOW - 60_000).toISOString());
    const r = await status(deps({ getUser: jest.fn().mockResolvedValue(user({ zomaLastConnectFailure: earlier })) }), { wait: true, since });
    expect(r.waited).toEqual({ changed: true, seconds: 0 });
    expect(r.summary).toMatch(/^The user's browser connect did not finish/);
  });

  it('an old failure next to a step the user did finish: the finished step leads', async () => {
    const old = xFailure(new Date(NOW - 3_600_000).toISOString());
    const since = (await status(deps({ getUser: jest.fn().mockResolvedValue(user({ zomaLastConnectFailure: old, zomaAdsExperience: 'new_to_ads' })) }))).setup_state;
    const r = await status(deps({ getUser: jest.fn().mockResolvedValue(user({ zomaLastConnectFailure: old })) }), { wait: true, since });
    expect(r.waited.changed).toBe(true);
    expect(r.summary).toMatch(/^The user just finished a setup step/);
  });

  it('the same failure the agent already saw is not a change', async () => {
    const old = xFailure(new Date(NOW - 60_000).toISOString());
    const d = deps({ getUser: jest.fn().mockResolvedValue(user({ zomaLastConnectFailure: old })) });
    const since = (await status(d)).setup_state;
    const r = await status(d, { wait: true, since });
    expect(r.waited).toEqual({ changed: false, seconds: 45 });
    expect(r.summary).toMatch(/^No change yet/);
  });

  it('without a stored failure the setup_state is what it was before this field existed', async () => {
    const plain = (await status(deps())).setup_state;
    const junk = (await status(deps({ getUser: jest.fn().mockResolvedValue(user({ zomaLastConnectFailure: { platform: 'toString', title: 't', message: 'm', at: 'x' } })) }))).setup_state;
    const withOne = (await status(deps({ getUser: jest.fn().mockResolvedValue(user({ zomaLastConnectFailure: xFailure() })) }))).setup_state;
    expect(junk).toBe(plain);
    expect(withOne).not.toBe(plain);
    // The pre-change token for this exact setup (computed on origin/main before this change).
    expect(plain).toBe(EXPECTED_PLAIN_STATE);
  });

  it('a plain status shows the last failure on the checklist', async () => {
    const r = await status(deps({ getUser: jest.fn().mockResolvedValue(user({ zomaLastConnectFailure: xFailure() })) }));
    expect(r.summary).toContain('The last X Ads connect did not finish.');
  });

  it('waiting for the Custom Audience Terms: says who can accept when Meta refuses the user', async () => {
    const readMetaAccount = jest.fn().mockResolvedValue({ tos_accepted: {} });
    const r = await status(deps({ readMetaAccount }), { wait: true, waiting_for: 'meta_custom_audience_terms', account_id: '111' });
    expect(r.waited.changed).toBe(false);
    expect(r.summary).toContain('If Meta told them they lack permission, only someone with full control of that ad account can accept the terms');
    const pay = await status(deps({ readMetaAccount: jest.fn().mockResolvedValue({}) }), { wait: true, waiting_for: 'meta_payment_method', account_id: '111' });
    expect(pay.summary).not.toContain('full control');
  });

  it('parse refuses anything this module did not write', () => {
    expect(parseZomaConnectFailure(undefined)).toBeNull();
    expect(parseZomaConnectFailure({ platform: '__proto__', title: 't', message: 'm', at: 'a' })).toBeNull();
    expect(parseZomaConnectFailure({ platform: 'meta', title: 't', message: 'm' })).toBeNull();
    expect(parseZomaConnectFailure({ ...xFailure(), extra: 1 })).toEqual(xFailure());
  });
});

type MockStore = ZomaConnectFailureStore & { record: jest.Mock; clear: jest.Mock };
const store = (): MockStore => ({ record: jest.fn(async () => undefined), clear: jest.fn(async () => undefined) });
const text = (body: unknown) => ({ ok: true, status: 200, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), json: async () => body });

describe('X Ads callback', () => {
  const xDeps = (fetchImpl: jest.Mock, connectFailures = store()): ZomaXAdsConnectDeps & { connectFailures: ReturnType<typeof store> } => ({
    enabled: () => true,
    backendUrl: () => 'https://api.example',
    getAppCredentials: jest.fn().mockResolvedValue({ consumerKey: 'ck', consumerSecret: 'cs' }),
    encrypt: (p, u) => `enc(${p},${u})`,
    saveAccount: jest.fn().mockResolvedValue(undefined),
    pending: new PendingXConnects(),
    now: () => NOW,
    fetchImpl: fetchImpl as any,
    connectFailures,
  });

  it('no X Ads account: recorded for the user the link was for; the page is unchanged', async () => {
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(text('oauth_token=at&oauth_token_secret=ats&user_id=42&screen_name=someone'))
      .mockResolvedValueOnce(text({ data: [] }));
    const d = xDeps(fetchImpl);
    d.pending.add('rt', 'u1', 'rts', NOW);
    const page = await completeXAdsConnect({ oauth_token: 'rt', oauth_verifier: 'v' }, d);
    expect(page).toMatchObject({ kind: 'page', status: 200, title: 'No X Ads account' });
    expect((page as any).body).toContain('You can now go back to your agent');
    expect(d.connectFailures.record).toHaveBeenCalledWith('u1', {
      platform: 'x_ads', title: 'No X Ads account',
      message: 'This X login (@someone) cannot manage any X Ads account. Create one at https://ads.x.com (or ask its owner to add you).',
      at: new Date(NOW).toISOString(),
    });
    expect(d.connectFailures.clear).not.toHaveBeenCalled();
  });

  it('declined on X: recorded only when the attempt names a user', async () => {
    const d = xDeps(jest.fn());
    d.pending.add('rt', 'u1', 'rts', NOW);
    await completeXAdsConnect({ denied: 'rt' }, d);
    expect(d.connectFailures.record).toHaveBeenCalledWith('u1', expect.objectContaining({ platform: 'x_ads', title: 'X Ads not connected' }));
    d.connectFailures.record.mockClear();
    await completeXAdsConnect({ denied: 'unknown' }, d);
    expect(d.connectFailures.record).not.toHaveBeenCalled();
  });

  it('connected: an earlier failure is cleared', async () => {
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(text('oauth_token=at&oauth_token_secret=ats&user_id=42&screen_name=acme'))
      .mockResolvedValueOnce(text({ data: [{ id: 'acc1', name: 'Acme', currency: 'USD' }] }));
    const d = xDeps(fetchImpl);
    d.pending.add('rt', 'u1', 'rts', NOW);
    expect(await completeXAdsConnect({ oauth_token: 'rt', oauth_verifier: 'v' }, d)).toMatchObject({ title: 'X Ads connected' });
    expect(d.connectFailures.clear).toHaveBeenCalledWith('u1');
    expect(d.connectFailures.record).not.toHaveBeenCalled();
  });

  it('a store that fails never changes the page', async () => {
    const broken = store();
    broken.record.mockRejectedValue(new Error('dynamo down'));
    const d = xDeps(jest.fn(), broken);
    d.pending.add('rt', 'u1', 'rts', NOW);
    expect(await completeXAdsConnect({ denied: 'rt' }, d)).toMatchObject({ status: 200, title: 'X Ads not connected' });
  });
});

describe('Meta callback (link from zoma_status)', () => {
  const metaDeps = (over: Partial<ZomaDeviceFlowDeps> = {}) => {
    const connectFailures = store();
    const d = {
      now: () => NOW,
      links: defaultZomaLinkCodec,
      verifyMetaState: () => ({ zoma: ZOMA_MCP_SETUP, userId: 'u1', zomaPlatform: 'meta', iat: NOW_SEC }),
      mintMcpMetaLink: jest.fn().mockResolvedValue(CONNECT),
      finalizeMeta: jest.fn(),
      connectAdAccounts: jest.fn().mockResolvedValue(undefined),
      readiness: jest.fn().mockResolvedValue({ blocker: null }),
      connectFailures,
      ...over,
    } as unknown as ZomaDeviceFlowDeps;
    return { d, connectFailures };
  };

  it('declined on Meta: recorded', async () => {
    const { d, connectFailures } = metaDeps();
    const page: any = await completeMetaConnect({ state: 's', error: 'access_denied', error_reason: 'user_denied' }, d);
    expect(page.title).toBe('Meta not connected');
    expect(connectFailures.record).toHaveBeenCalledWith('u1', expect.objectContaining({
      platform: 'meta', title: 'Meta not connected', message: 'Meta was not connected. Zoma needs access to your ad account to continue.',
    }));
  });

  it('no ad account on that Facebook login: recorded with the page\'s words', async () => {
    const { d, connectFailures } = metaDeps({ finalizeMeta: jest.fn().mockResolvedValue({ flow: 'marketing', adAccounts: [], tokenSessionId: 't' }) } as any);
    const page: any = await completeMetaConnect({ state: 's', code: 'c' }, d);
    expect(page.title).toBe('No ad account found');
    expect(connectFailures.record).toHaveBeenCalledWith('u1', expect.objectContaining({ platform: 'meta', title: 'No ad account found', message: expect.stringContaining('Meta did not share any ad accounts') }));
  });

  it('a spent code (a reloaded "connected" page) is not reported as a failure', async () => {
    const { d, connectFailures } = metaDeps({ finalizeMeta: jest.fn().mockRejectedValue(new Error('code already used')) } as any);
    const page: any = await completeMetaConnect({ state: 's', code: 'c' }, d);
    expect(page.title).toBe('Meta not connected');
    expect(connectFailures.record).not.toHaveBeenCalled();
  });

  it('connected: an earlier failure is cleared', async () => {
    const { d, connectFailures } = metaDeps({
      finalizeMeta: jest.fn().mockResolvedValue({ flow: 'marketing', adAccounts: [{ account_id: '111', name: 'Shop', currency: 'USD', account_status: 1 }], tokenSessionId: 't' }),
    } as any);
    const page: any = await completeMetaConnect({ state: 's', code: 'c' }, d);
    expect(page.title).toBe('Meta connected');
    expect(connectFailures.clear).toHaveBeenCalledWith('u1');
    expect(connectFailures.record).not.toHaveBeenCalled();
  });
});

describe('Google Ads callback (link from zoma_status)', () => {
  const googleDeps = (over: Partial<ZomaGoogleDeps> = {}) => {
    const connectFailures = store();
    const d: ZomaGoogleDeps = {
      links: defaultZomaLinkCodec,
      verifyState: () => ({ zoma: ZOMA_MCP_SETUP, userId: 'u1', zomaPlatform: 'google_ads', iat: NOW_SEC } as any),
      finalize: jest.fn(),
      connect: jest.fn().mockResolvedValue({ ok: true, connected: 1 }),
      mintLink: jest.fn().mockResolvedValue('https://accounts.google.com/o/oauth2/v2/auth?state=s'),
      enabled: () => true,
      connectFailures,
      ...over,
    };
    return { d, connectFailures };
  };
  const finalized = (leaves: any[]) => ({ tokenSessionId: 't', connectableLeaves: leaves, notEnabledCustomerIds: [], accountTree: [] });

  it('declined on Google: recorded', async () => {
    const { d, connectFailures } = googleDeps();
    await completeGoogleConnect({ state: 's', error: 'access_denied' }, d);
    expect(connectFailures.record).toHaveBeenCalledWith('u1', expect.objectContaining({ platform: 'google_ads', title: 'Google Ads not connected' }));
  });

  it('no Google Ads account: recorded', async () => {
    const { d, connectFailures } = googleDeps({ finalize: jest.fn().mockResolvedValue(finalized([])) });
    await completeGoogleConnect({ state: 's', code: 'c' }, d);
    expect(connectFailures.record).toHaveBeenCalledWith('u1', expect.objectContaining({ platform: 'google_ads', title: 'No Google Ads account found' }));
  });

  it('a spent code or an expired picker session (a reloaded page) is not reported', async () => {
    const spent = googleDeps({ finalize: jest.fn().mockRejectedValue(new Error('invalid_grant')) });
    await completeGoogleConnect({ state: 's', code: 'c' }, spent.d);
    expect(spent.connectFailures.record).not.toHaveBeenCalled();
    const expired = googleDeps({
      finalize: jest.fn().mockResolvedValue(finalized([{ customerId: '123', name: 'A', currency: 'USD' }])),
      connect: jest.fn().mockResolvedValue({ ok: false, reason: 'token_session_missing' }),
    });
    await completeGoogleConnect({ state: 's', code: 'c' }, expired.d);
    expect(expired.connectFailures.record).not.toHaveBeenCalled();
  });

  it('connected: an earlier failure is cleared', async () => {
    const { d, connectFailures } = googleDeps({ finalize: jest.fn().mockResolvedValue(finalized([{ customerId: '123', name: 'A', currency: 'USD' }])) });
    const page: any = await completeGoogleConnect({ state: 's', code: 'c' }, d);
    expect(page.title).toBe('Google Ads connected');
    expect(connectFailures.clear).toHaveBeenCalledWith('u1');
  });
});

describe('LinkedIn Ads callback (link from zoma_status)', () => {
  const pickClaims = { purpose: 'pick_linkedin_account', zoma: ZOMA_MCP_SETUP, uid: 'u1', tokenSessionId: 't', linkedinAccounts: [{ account_id: '501', name: 'A', currency: 'USD', status: 'ACTIVE' }] };
  const liDeps = (over: Partial<ZomaLinkedInAdsDeps> = {}) => {
    const connectFailures = store();
    const d: ZomaLinkedInAdsDeps = {
      links: { sign: () => 'picker-token', verify: () => pickClaims as any },
      verifyState: () => ({ zoma: ZOMA_MCP_SETUP, userId: 'u1', zomaPlatform: 'linkedin_ads', iat: NOW_SEC } as any),
      finalize: jest.fn(),
      connect: jest.fn().mockResolvedValue({ ok: true, accounts: [{ adAccountId: '501' }], kept: [], replaced: [] }),
      mintLink: jest.fn().mockResolvedValue('https://www.linkedin.com/oauth/v2/authorization?state=s'),
      getUserEmail: async () => 'reviewer@example.com',
      enabled: () => true,
      connectFailures,
      ...over,
    };
    return { d, connectFailures };
  };
  const finalized = (adAccounts: any[]) => ({ adAccounts, tokenSessionId: 't', listFailed: false } as any);

  it('declined on LinkedIn: recorded', async () => {
    const { d, connectFailures } = liDeps();
    await completeLinkedInAdsConnect({ state: 's', error: 'user_cancelled_authorize' }, d);
    expect(connectFailures.record).toHaveBeenCalledWith('u1', expect.objectContaining({ platform: 'linkedin_ads', title: 'LinkedIn Ads not connected' }));
  });

  it('no LinkedIn ad account: recorded with the page\'s words', async () => {
    const { d, connectFailures } = liDeps({ finalize: jest.fn().mockResolvedValue(finalized([])) });
    const page: any = await completeLinkedInAdsConnect({ state: 's', code: 'c' }, d);
    expect(connectFailures.record).toHaveBeenCalledWith('u1', expect.objectContaining({ platform: 'linkedin_ads', title: page.title, message: expect.stringContaining('LinkedIn did not share any ad accounts') }));
  });

  it('a spent code (a reloaded "connected" page) is not reported as a failure', async () => {
    const { d, connectFailures } = liDeps({ finalize: jest.fn().mockRejectedValue(new Error('invalid_grant')) });
    await completeLinkedInAdsConnect({ state: 's', code: 'c' }, d);
    expect(connectFailures.record).not.toHaveBeenCalled();
  });

  it('connected: an earlier failure is cleared', async () => {
    const { d, connectFailures } = liDeps();
    await selectLinkedInAdsAccounts({ t: 'picker-token', account_id: '501' }, d);
    expect(d.connect).toHaveBeenCalled();
    expect(connectFailures.clear).toHaveBeenCalledWith('u1');
    expect(connectFailures.record).not.toHaveBeenCalled();
  });

  it('an expired token session at connect (a reloaded picker) is not reported', async () => {
    const { d, connectFailures } = liDeps({ connect: jest.fn().mockResolvedValue({ ok: false, reason: 'token_session_missing' }) });
    await selectLinkedInAdsAccounts({ t: 'picker-token', account_id: '501' }, d);
    expect(connectFailures.record).not.toHaveBeenCalled();
    expect(connectFailures.clear).not.toHaveBeenCalled();
  });
});

// Filled in from origin/main (see the setup_state test above).
const EXPECTED_PLAIN_STATE = 'a4083199e443';
