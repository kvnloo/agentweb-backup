/**
 * ENG-3808: a connect link works for whoever opens it, so someone can send theirs to another person. No ad account may
 * be saved before that person saw the Zoma account's full email and clicked Connect. The browser that just signed in to
 * the setup is the only one that skips the page. Real router and handlers; the ad platforms and the stores are fakes.
 */
jest.mock('../../services/db', () => ({ userDb: { getUserById: jest.fn() } }));
// These tests open the public pages more often than one visitor may in a minute.
jest.mock('../../middleware/rateLimiter', () => ({ rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) } }));

import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { getJwtSecret } from '../../config/jwt';
import { createXAdsAuthRouter } from '../../routes/xAdsAuth';
import { createZomaRouter } from '../../routes/zoma';
import { ShownConfirmPages } from '../zomaConnectConfirm';
import { completeGoogleConnect, selectGoogleAccounts, type ZomaGoogleDeps } from '../zomaGoogleConnect';
import { completeMetaConnect, selectMetaAccounts, type ZomaDeviceFlowDeps } from '../zomaDeviceFlow';
import { zomaDeviceSignupAnswers } from '../zomaDeviceSignupAttribution';
import { defaultZomaLinkCodec, ZOMA_MCP_SETUP } from '../zomaSetupLinks';
import { ApprovedXConnects, completeXAdsConnect, PendingXConnects, selectXAdsAccounts, type ZomaXAdsConnectDeps } from '../zomaXAdsConnect';

const SENDER = 'sender@evil.example';
const WARNING = 'Only continue if that is your Zoma account: a link like this can be sent to you by someone else.';
const DEVICE = 'a'.repeat(64);
const OTHER_DEVICE = 'b'.repeat(64);
const START = '__Host-zoma_setup_start';
const BROWSER = '__Host-zoma_setup_browser';

beforeEach(() => { jest.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

const metaAccounts = (n: number) => Array.from({ length: n }, (_, i) => ({ account_id: String(111 * (i + 1)), name: `Shop ${i + 1}`, currency: 'USD', account_status: 1 }));

function metaDeps(over: Record<string, unknown> = {}, accounts = 1) {
  const device = { deviceId: DEVICE, userCode: 'BCDFGHJK', status: 'pending', expiresAt: Date.now() + 600_000, pkceVerifier: 'v'.repeat(43) } as any;
  const live = { meta: false };
  return {
    now: () => Date.now(),
    backendUrl: () => 'https://api.test',
    links: defaultZomaLinkCodec,
    verifyMetaState: (state: unknown) => { try { return jwt.verify(String(state), getJwtSecret()) as any; } catch { return null; } },
    mintMetaLink: async (userId: string, deviceId: string) => `https://www.facebook.com/dialog/oauth?state=${jwt.sign({ userId, zoma: deviceId }, getJwtSecret(), { expiresIn: '10m' })}`,
    mintMcpMetaLink: jest.fn().mockResolvedValue('https://www.facebook.com/dialog/oauth?state=again'),
    mintPaymentLink: jest.fn().mockResolvedValue('https://checkout.stripe.com/c/pay/1'),
    finalizeMeta: jest.fn().mockResolvedValue({ flow: 'marketing', tokenSessionId: 'ts', adAccounts: metaAccounts(accounts) }),
    connectAdAccounts: jest.fn(async () => { live.meta = true; }),
    getUserEmail: jest.fn().mockResolvedValue(SENDER),
    readiness: jest.fn(async () => ({ ads_experience: 'runs_ads', meta: { ready: live.meta, accounts: [] }, payment: { ready: true }, blocker: null })),
    ensureClient: jest.fn().mockResolvedValue(undefined),
    consumeAuthCode: jest.fn().mockResolvedValue({ userId: 'sender' }),
    store: {
      getDevice: async (id: string) => (id === DEVICE ? { ...device } : null),
      getDeviceIdByUserCode: async () => DEVICE,
      resolveDevice: async (_id: string, outcome: any) => { Object.assign(device, outcome); return true; },
      appendEvent: async () => undefined,
      saveLink: async () => undefined,
    },
    ...over,
  } as unknown as ZomaDeviceFlowDeps & { connectAdAccounts: jest.Mock; finalizeMeta: jest.Mock; consumeAuthCode: jest.Mock };
}
const googleDeps = (over: Partial<ZomaGoogleDeps> = {}, accounts = 1) => ({
  links: defaultZomaLinkCodec,
  enabled: () => true,
  verifyState: () => ({ zoma: ZOMA_MCP_SETUP, userId: 'sender', zomaPlatform: 'google_ads', iat: Math.floor(Date.now() / 1000) }),
  mintLink: jest.fn().mockResolvedValue('https://accounts.google.com/again'),
  finalize: jest.fn().mockResolvedValue({
    tokenSessionId: 'ts', accountTree: [], notEnabledCustomerIds: [],
    connectableLeaves: metaAccounts(accounts).map((a) => ({ customerId: a.account_id, name: a.name, currency: a.currency })),
  }),
  connect: jest.fn(async (_u: string, _s: string, ids: string[]) => ({ ok: true, connected: ids.length })),
  getUserEmail: jest.fn().mockResolvedValue(SENDER),
  ...over,
}) as unknown as ZomaGoogleDeps & { connect: jest.Mock; finalize: jest.Mock };
function xDeps(over: Partial<ZomaXAdsConnectDeps> = {}, accounts = 1) {
  const answer = (body: unknown) => ({ status: 200, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
  const d = {
    enabled: () => true,
    backendUrl: () => 'https://api.test',
    getAppCredentials: jest.fn().mockResolvedValue({ consumerKey: 'ck', consumerSecret: 'cs' }),
    encrypt: (p: string, u: string) => `enc(${p},${u})`,
    saveAccount: jest.fn().mockResolvedValue(undefined),
    pending: new PendingXConnects(),
    approved: new ApprovedXConnects(),
    now: () => Date.now(),
    fetchImpl: jest.fn()
      .mockResolvedValueOnce(answer('oauth_token=at&oauth_token_secret=ats&user_id=42&screen_name=victim'))
      .mockResolvedValueOnce(answer({ data: metaAccounts(accounts).map((a) => ({ id: a.account_id, name: a.name, currency: a.currency })) })),
    getUserEmail: jest.fn().mockResolvedValue(SENDER),
    ...over,
  } as unknown as ZomaXAdsConnectDeps & { saveAccount: jest.Mock; fetchImpl: jest.Mock };
  d.pending.add('rt', 'sender', 'rts', Date.now());
  return d;
}

const agentState = () => jwt.sign({ userId: 'sender', zoma: ZOMA_MCP_SETUP, zomaPlatform: 'meta' }, getJwtSecret(), { expiresIn: '10m' });

const store = () => ({ record: jest.fn(async () => undefined), clear: jest.fn(async () => undefined) }) as unknown as { record: jest.Mock; clear: jest.Mock };
interface Run { open: () => Promise<any>; submit: (t: string, ids: unknown) => Promise<any>; saved: jest.Mock; exchanged: jest.Mock; failures: { record: jest.Mock; clear: jest.Mock } }
const flows: Array<[string, (o: { accounts?: number; email?: unknown }) => Run]> = [
  ['Meta', ({ accounts, email }) => {
    const failures = store();
    const d = metaDeps({ connectFailures: failures, ...(email === undefined ? {} : { getUserEmail: email }) }, accounts);
    return { open: () => completeMetaConnect({ state: agentState(), code: 'c' }, d), submit: (t, account_id) => selectMetaAccounts({ t, account_id }, d), saved: d.connectAdAccounts, exchanged: d.finalizeMeta, failures };
  }],
  ['Google', ({ accounts, email }) => {
    const failures = store();
    const d = googleDeps({ connectFailures: failures, ...(email === undefined ? {} : { getUserEmail: email as any }) }, accounts);
    return { open: () => completeGoogleConnect({ state: 's', code: 'c' }, d), submit: (t, account_id) => selectGoogleAccounts({ t, account_id }, d), saved: d.connect, exchanged: d.finalize, failures };
  }],
  ['X', ({ accounts, email }) => {
    const failures = store();
    const d = xDeps({ connectFailures: failures, ...(email === undefined ? {} : { getUserEmail: email as any }) }, accounts);
    return { open: () => completeXAdsConnect({ oauth_token: 'rt', oauth_verifier: 'v' }, d), submit: (t, account_id) => selectXAdsAccounts({ t, account_id }, d), saved: d.saveAccount, exchanged: d.fetchImpl, failures };
  }],
];

describe.each(flows)('a %s link from an agent', (platform, make) => {
  it.each([1, 2])('%i ad account(s): approving saves nothing; the page names the Zoma account and waits for Connect', async (accounts) => {
    const run = make({ accounts });
    const step = await run.open();
    expect(step).toMatchObject({
      kind: 'pick_account', title: `Connect ${platform} Ads`, submitLabel: 'Connect',
      confirm: { zomaAccount: SENDER, warning: WARNING },
      note: `Connecting only reads your accounts; nothing is created or changed in ${platform}.`,
    });
    expect(step.accounts.map((a: any) => a.account_id)).toEqual(metaAccounts(accounts).map((a) => a.account_id));
    expect(run.saved).not.toHaveBeenCalled();

    expect(await run.submit(step.token, '111')).toMatchObject({ kind: 'page', status: 200, title: expect.stringMatching(/connected$/) });
    expect(run.saved).toHaveBeenCalledTimes(1);
    expect(run.saved.mock.calls[0][0]).toBe('sender');
    expect(JSON.stringify(run.saved.mock.calls[0])).toContain('"111"');
    expect(JSON.stringify(run.saved.mock.calls[0])).not.toContain('"222"');
  });

  it('nothing ticked, or an account the platform did not offer: the same page again, still naming the account', async () => {
    const run = make({ accounts: 2 });
    const { token } = await run.open();
    for (const ids of [undefined, '999']) {
      expect(await run.submit(token, ids)).toMatchObject({ kind: 'pick_account', alert: true, confirm: { zomaAccount: SENDER, warning: WARNING } });
    }
    expect(run.saved).not.toHaveBeenCalled();
  });

  it.each([
    ['no email', async () => undefined],
    ['not an email', async () => 'sender'],
    ['a failed read', async () => { throw new Error('dynamo down'); }],
  ])('%s on the Zoma account: nothing is exchanged, the page says why, and the waiting agent is told', async (_label, email) => {
    const run = make({ email });
    const step = await run.open();
    expect(step).toMatchObject({ kind: 'page', status: 502, title: expect.stringMatching(/not connected$/) });
    expect(step.message ?? step.body).toContain('could not read the email of the Zoma account');
    expect(step.message ?? step.body).not.toContain('expired');
    expect(run.failures.record).toHaveBeenCalledTimes(1);
    expect((step.message ?? step.body).startsWith(run.failures.record.mock.calls[0][1].message)).toBe(true);
    expect(run.exchanged).not.toHaveBeenCalled();
    expect(run.saved).not.toHaveBeenCalled();
  });
});

describe('X: the approved login waits on our side', () => {
  it('works once, expires after 10 minutes, and its secrets never reach the page', async () => {
    let now = Date.now();
    const d = xDeps({ now: () => now });
    const app = express().use(express.urlencoded({ extended: true })).use('/api/oauth/x-ads', createXAdsAuthRouter(() => d));
    const page = await request(app).get('/api/oauth/x-ads/callback').query({ oauth_token: 'rt', oauth_verifier: 'v' }).expect(200);
    expect(page.text).toContain(`<p class="account">${SENDER}</p>`);
    expect(page.text).toContain('<form method="post" action="/api/oauth/x-ads/select">');
    expect(page.headers['referrer-policy']).toBe('same-origin'); // else the browser posts `Origin: null` and CORS refuses it
    expect(page.text).not.toMatch(/ats|enc\(/);
    const t = /name="t" value="([0-9a-f]{64})"/.exec(page.text)![1];

    now += 10 * 60_000;
    const late = await request(app).post('/api/oauth/x-ads/select').type('form').send({ t, account_id: '111' }).expect(400);
    expect(late.text).toContain('expired');
    now -= 60_000;
    expect((await request(app).post('/api/oauth/x-ads/select').type('form').send({ t, account_id: '111' }).expect(200)).text).toContain('X Ads connected');
    expect((await request(app).post('/api/oauth/x-ads/select').type('form').send({ t, account_id: '111' }).expect(400)).text).toContain('you are already done');
    expect(d.saveAccount).toHaveBeenCalledTimes(1);
  });
});

describe('reloading the confirm page before Connect', () => {
  const body = express.urlencoded({ extended: true });
  const tokenOf = (res: request.Response) => /name="t" value="([^"]+)"/.exec(res.text)![1];

  it.each<[string, () => { app: express.Express; url: string; select: string; exchanged: () => number; saved: jest.Mock }]>([
    ['Meta', () => {
      const d = metaDeps();
      const app = express().use(body).use('/api/zoma', createZomaRouter(d));
      return { app, url: `/api/zoma/meta/callback?code=c&state=${agentState()}`, select: '/api/zoma/meta/select', exchanged: () => d.finalizeMeta.mock.calls.length, saved: d.connectAdAccounts };
    }],
    ['Google', () => {
      const d = googleDeps();
      const app = express().use(body).use('/api/zoma', createZomaRouter(metaDeps(), d));
      return { app, url: '/api/zoma/google/callback?code=c&state=s', select: '/api/zoma/google/select', exchanged: () => d.finalize.mock.calls.length, saved: d.connect };
    }],
    ['X', () => {
      const d = xDeps();
      const app = express().use(body).use('/api/oauth/x-ads', createXAdsAuthRouter(() => d));
      return { app, url: '/api/oauth/x-ads/callback?oauth_token=rt&oauth_verifier=v', select: '/api/oauth/x-ads/select', exchanged: () => d.fetchImpl.mock.calls.length / 2, saved: d.saveAccount };
    }],
  ])('%s: the same page again, the one-time code is spent once, and Connect still works', async (_platform, make) => {
    const { app, url, select, exchanged, saved } = make();
    const [first, meanwhile] = await Promise.all([request(app).get(url), request(app).get(url)]);
    const again = await request(app).get(url).expect(200);
    for (const page of [first, meanwhile, again]) expect(page.text).toContain(SENDER);
    expect(tokenOf(again)).toBe(tokenOf(first));
    expect(exchanged()).toBe(1);
    expect(saved).not.toHaveBeenCalled();
    expect((await request(app).post(select).type('form').send({ t: tokenOf(again), account_id: '111' })).text).toMatch(/Ads connected|Meta connected/);
    expect(saved).toHaveBeenCalledTimes(1);
  });

  it('an answer that is not the confirm page is worked out again, and a kept page goes after 10 minutes', async () => {
    const pages = new ShownConfirmPages();
    const run = jest.fn().mockResolvedValueOnce({ kind: 'page' }).mockRejectedValueOnce(new Error('x')).mockResolvedValue({ kind: 'pick_account' });
    await pages.open('r', run);
    await expect(pages.open('r', run)).rejects.toThrow('x');
    await pages.open('r', run);
    await pages.open('r', run);
    expect(run).toHaveBeenCalledTimes(3);
    await pages.open('other', run);
    expect(run).toHaveBeenCalledTimes(4);
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 10 * 60_000 + 1);
    await pages.open('r', run);
    expect(run).toHaveBeenCalledTimes(5);
  });
});

describe('X: which accounts are ticked', () => {
  it('all of them, so a reconnect renews every account saved from that login; other pages tick one as before', async () => {
    const x = xDeps({}, 3);
    const xPage = await request(express().use('/x', createXAdsAuthRouter(() => x))).get('/x/callback').query({ oauth_token: 'rt', oauth_verifier: 'v' });
    expect(xPage.text.match(/ checked>/g)).toHaveLength(3);
    const google = await request(express().use(createZomaRouter(metaDeps(), googleDeps({}, 3)))).get('/google/callback').query({ code: 'c', state: 's' });
    expect(google.text.match(/ checked>/g)).toHaveLength(1);
  });
});

describe('Meta: a second click on Connect', () => {
  it('after one that succeeded says so and is not reported to the agent as a failure', async () => {
    const connectFailures = { record: jest.fn(), clear: jest.fn() };
    const gone = Object.assign(new Error('x'), { name: 'MetaTokenSessionError' });
    const d = metaDeps({ connectFailures, connectAdAccounts: jest.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(gone) });
    const { token }: any = await completeMetaConnect({ state: agentState(), code: 'c' }, d);
    expect(await selectMetaAccounts({ t: token, account_id: '111' }, d)).toMatchObject({ title: 'Meta connected' });
    expect(await selectMetaAccounts({ t: token, account_id: '111' }, d)).toMatchObject({ status: 400, message: expect.stringContaining('you are already done') });
    expect(connectFailures.record).not.toHaveBeenCalled();
  });
});

describe('the browser sign-up', () => {
  const cookies = (res: request.Response) => ([] as string[]).concat(res.headers['set-cookie'] ?? []);
  const jar = (res: request.Response) => cookies(res).map((c) => c.split(';')[0]).filter((c) => !c.endsWith('=')).join('; ');
  const setUp = (accounts = 1) => {
    const d = metaDeps({}, accounts);
    const app = express().use(express.urlencoded({ extended: true })).use('/api/zoma', createZomaRouter(d));
    return { d, app };
  };
  const visit = (app: express.Express) => request(app).get('/api/zoma/activate').query({ user_code: 'BCDF-GHJK' }).expect(302);
  const stateOf = (res: request.Response) => new URL(res.headers.location).searchParams.get('state')!;
  const signIn = (app: express.Express, state: string, cookie = '') => request(app).get('/api/zoma/activate/callback').query({ code: 'ac', state }).set('Cookie', cookie);
  const metaBack = (app: express.Express, state: string, cookie = '') => request(app).get('/api/zoma/meta/callback').query({ code: 'c', state }).set('Cookie', cookie);

  it('one browser all the way: no extra page, the ad account is connected on arrival', async () => {
    const { d, app } = setUp();
    const start = await visit(app);
    expect(cookies(start)[0]).toMatch(new RegExp(`^${START}=${DEVICE}\\.[0-9a-f]{32}; Path=/; Max-Age=900; HttpOnly; SameSite=Lax; Secure$`));
    const signedIn = await signIn(app, stateOf(start), jar(start)).expect(302);
    expect(cookies(signedIn)).toEqual([
      `${START}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
      `${BROWSER}=${DEVICE}; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax; Secure`,
    ]);
    await metaBack(app, stateOf(signedIn), jar(signedIn)).expect(200);
    expect(d.connectAdAccounts).toHaveBeenCalledTimes(1);
  });

  it('the sign-up still finds what the setup recorded about how Zoma was chosen', async () => {
    const { app } = setUp();
    const sent = new URL((await visit(app)).headers.location).searchParams;
    const device = { deviceId: DEVICE, pkceVerifier: 'v'.repeat(43), chose: 'searched' };
    await expect(zomaDeviceSignupAnswers(sent.get('state'), sent.get('code_challenge'), { getDevice: async (id: string) => (id === DEVICE ? device : null) } as any)).resolves.toEqual({ choice: 'searched' });
  });

  it('several ad accounts in that browser: the plain list, as before', async () => {
    const { app } = setUp(2);
    const start = await visit(app);
    const signedIn = await signIn(app, stateOf(start), jar(start));
    const page = await metaBack(app, stateOf(signedIn), jar(signedIn)).expect(200);
    expect(page.text).toContain('Choose your ad account');
    expect(page.text).not.toContain(SENDER);
  });

  /** The sender signs in, then sends the Meta link to someone whose browser holds `cookie`. */
  const forwarded = async (cookie: (own: { start: string; signedIn: string }, victimVisit: string) => string) => {
    const { d, app } = setUp();
    const victimVisit = jar(await visit(app));
    const start = await visit(app);
    const signedIn = await signIn(app, stateOf(start), jar(start));
    const page = await metaBack(app, stateOf(signedIn), cookie({ start: jar(start), signedIn: jar(signedIn) }, victimVisit)).expect(200);
    return { d, app, page };
  };
  it.each<[string, Parameters<typeof forwarded>[0]]>([
    ['no cookie', () => ''],
    ['the start cookie of the same setup, never signed in', (_own, victimVisit) => victimVisit],
    ['a finished sign-in to another setup', () => `${BROWSER}=${OTHER_DEVICE}`],
    ['a cookie without the __Host- prefix, as another host could plant', () => `zoma_setup_browser=${DEVICE}`],
  ])('the Meta link sent to someone else (%s): their page names the sender and nothing is connected', async (_label, cookie) => {
    const { d, app, page } = await forwarded(cookie);
    expect(page.text).toContain(`<p class="account">${SENDER}</p>`);
    expect(page.text).toContain('Connect Meta Ads');
    expect(d.connectAdAccounts).not.toHaveBeenCalled();
    // Nothing ticked: the page keeps naming the account.
    const t = /name="t" value="([^"]+)"/.exec(page.text)![1];
    expect((await request(app).post('/api/zoma/meta/select').type('form').send({ t })).text).toContain(SENDER);
    expect((await request(app).post('/api/zoma/meta/select').type('form').send({ t, account_id: '111' })).status).toBe(200);
    expect(d.connectAdAccounts).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no cookie', false],
    ['a visit to the same setup of their own', true],
  ])('the sender\'s sign-in callback opened by someone else (%s) does not mark that browser', async (_label, visited) => {
    const { d, app } = setUp();
    const victim = visited ? jar(await visit(app)) : '';
    const senderState = stateOf(await visit(app));
    const opened = await signIn(app, senderState, victim).expect(302);
    expect(cookies(opened)).toEqual([]);
    const page = await metaBack(app, stateOf(opened), victim).expect(200);
    expect(page.text).toContain(SENDER);
    expect(d.connectAdAccounts).not.toHaveBeenCalled();
  });

  it('a sign-in begun before this change (a state without the random part) still finishes, with the page', async () => {
    const { d, app } = setUp();
    const opened = await signIn(app, DEVICE).expect(302);
    expect((await metaBack(app, stateOf(opened))).text).toContain(SENDER);
    expect(d.connectAdAccounts).not.toHaveBeenCalled();
  });

  it('a malformed state is refused', async () => {
    const { d, app } = setUp();
    for (const state of [`${DEVICE}.`, `${DEVICE}.zz`, `${DEVICE}.${'0'.repeat(33)}`, `x${DEVICE}`]) await signIn(app, state).expect(400);
    expect(d.consumeAuthCode).not.toHaveBeenCalled();
  });
});
