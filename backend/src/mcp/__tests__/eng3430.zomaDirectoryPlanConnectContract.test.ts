/**
 * ENG-3430 (ENG-2912.bd) — contract tests for Zoma directory-client detection, the website plan start, and the
 * connect-failure record.
 *
 * The main flows are covered already: detection and directory copy in __tests__/zomaDirectoryCopy.test.ts, the plan
 * start round trip in __tests__/zomaPlanStart.test.ts, and each provider callback in __tests__/zomaConnectFailure.test.ts.
 * This file pins the edges those leave open:
 *   - detection never throws on a malformed identifier and is not fooled by userinfo, a query string or list order;
 *   - the plan callback's state check (other browser, future-dated, TTL boundary, malformed) refuses before the
 *     sign-in code is spent, and each plan state maps to one HTTP status and never to a checkout it should not get;
 *   - which provider answers count as an already-spent code, and that recording or clearing a failure cannot throw.
 * Offline: every dependency is injected or mocked; nothing reaches Stripe, DynamoDB or the network.
 */
const mockUpdateUser = jest.fn();
const mockLogZomaSetup = jest.fn();
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: {} }));
jest.mock('../../services/stripeService', () => ({ stripeService: {} }));
jest.mock('../../services/db', () => ({ userDb: { updateUser: (...a: unknown[]) => mockUpdateUser(...a) } }));
jest.mock('../zomaSetupLog', () => ({ logZomaSetup: (...a: unknown[]) => mockLogZomaSetup(...a) }));

import type { ZomaPlanSummary } from '../zomaBilling';
import {
  clearZomaConnectFailure,
  defaultZomaConnectFailureStore,
  isSpentAuthorizationCode,
  noteZomaConnectFailure,
  parseZomaConnectFailure,
  zomaConnectFailureText,
  type ZomaConnectFailureStore,
  type ZomaFailurePlatform,
} from '../zomaConnectFailure';
import { directoryClientOf, directoryClientOfRedirectUri } from '../zomaDirectoryClients';
import {
  beginZomaPlanStart,
  completeZomaPlanStart,
  ZOMA_PLAN_STATE_TTL_SEC,
  type ZomaPlanStartDeps,
} from '../zomaPlanStart';

const CLAUDE_URI = 'https://claude.ai/api/mcp/auth_callback';
const CHATGPT_URI = 'https://chatgpt.com/connector/oauth/cb_123';

describe('directory client detection: malformed and adversarial identifiers', () => {
  it.each([
    ['', 'empty string'],
    ['   ', 'whitespace'],
    ['https://', 'scheme only'],
    ['claude.ai/api/mcp/auth_callback', 'no scheme'],
    ['https://user:pw@claude.ai/api/mcp/auth_callback', 'userinfo'],
    ['https://user@chatgpt.com/connector_platform_oauth_redirect', 'username only'],
    ['https://chatgpt.com:444/connector/oauth/cb_123', 'explicit port'],
    ['https://chatgpt.com/connector/oauth', 'no callback id, no slash'],
    ['https://claude.ai/API/MCP/AUTH_CALLBACK', 'path is case-sensitive'],
    ['javascript:alert(1)', 'not http'],
  ])('%s (%s) → undefined, without throwing', (uri) => {
    expect(() => directoryClientOfRedirectUri(uri)).not.toThrow();
    expect(directoryClientOfRedirectUri(uri)).toBeUndefined();
  });

  it('a query string or fragment does not change the match (only host and path are read)', () => {
    expect(directoryClientOfRedirectUri(`${CLAUDE_URI}?x=1#frag`)).toBe('claude');
    expect(directoryClientOfRedirectUri(`${CHATGPT_URI}?x=1`)).toBe('chatgpt');
  });

  it('the same input always gives the same answer', () => {
    const uris = ['http://localhost:3118/callback', CHATGPT_URI, CLAUDE_URI];
    expect([1, 2, 3].map(() => directoryClientOf(uris))).toEqual(['chatgpt', 'chatgpt', 'chatgpt']);
  });

  it('the first recognised URI wins when a client registered both directories', () => {
    expect(directoryClientOf([CLAUDE_URI, CHATGPT_URI])).toBe('claude');
    expect(directoryClientOf([CHATGPT_URI, CLAUDE_URI])).toBe('chatgpt');
  });

  it('a non-array value is undefined, never a throw', () => {
    for (const bad of [CLAUDE_URI, 42, {}, { 0: CLAUDE_URI, length: 1 }, true]) {
      expect(directoryClientOf(bad as never)).toBeUndefined();
    }
    expect(directoryClientOf([undefined as never, {} as never, CLAUDE_URI])).toBe('claude');
  });
});

const NOW = Date.parse('2026-12-10T12:00:00Z');
const CHECKOUT = 'https://api.example.com/api/zoma/billing/checkout/cs_test_1';

function planDeps(plan: ZomaPlanSummary | undefined = { status: 'none', publish_enabled: false }, over: Partial<ZomaPlanStartDeps> = {}) {
  return {
    now: () => NOW,
    backendUrl: () => 'https://api.example.com/',
    secret: () => 'test-secret',
    ensureClient: jest.fn().mockResolvedValue(undefined),
    consumeAuthCode: jest.fn().mockResolvedValue({ userId: 'u1' }),
    principalAllowed: jest.fn().mockResolvedValue(true),
    getPlan: jest.fn().mockResolvedValue(plan),
    createCheckoutLink: jest.fn().mockResolvedValue(CHECKOUT),
    recordFunnel: jest.fn().mockResolvedValue(true),
    ...over,
  } satisfies ZomaPlanStartDeps;
}
const started = async (d: ZomaPlanStartDeps) => (await beginZomaPlanStart(d)).state;
const stateAt = (ms: number, hex = 'a'.repeat(32)) => `${Math.floor(ms / 1000)}.${hex}`;

describe('plan callback: the state check refuses before the sign-in code is spent', () => {
  const refused = async (params: Parameters<typeof completeZomaPlanStart>[0], d = planDeps()) => {
    const result = await completeZomaPlanStart(params, d);
    expect(result).toEqual(expect.objectContaining({ kind: 'page', status: 400 }));
    expect(d.consumeAuthCode).not.toHaveBeenCalled();
    expect(d.getPlan).not.toHaveBeenCalled();
    expect(d.createCheckoutLink).not.toHaveBeenCalled();
    return result;
  };

  it('another browser: a cookie of the same length but a different value', async () => {
    const state = stateAt(NOW);
    await refused({ code: 'c1', state, cookieState: stateAt(NOW, 'b'.repeat(32)) });
  });

  it('a cookie of a different length, an empty cookie, or no cookie', async () => {
    const state = stateAt(NOW);
    await refused({ code: 'c1', state, cookieState: `${state}0` });
    await refused({ code: 'c1', state, cookieState: '' });
    await refused({ code: 'c1', state });
  });

  it('a state dated in the future', async () => {
    const state = stateAt(NOW + 60_000);
    await refused({ code: 'c1', state, cookieState: state });
  });

  it('the TTL boundary: accepted at exactly the TTL, refused one second later', async () => {
    const d = planDeps();
    const state = await started(d);
    const at = (sec: number) => ({ ...d, now: () => NOW + sec * 1000 });
    await refused({ code: 'c1', state, cookieState: state }, at(ZOMA_PLAN_STATE_TTL_SEC + 1));
    expect(await completeZomaPlanStart({ code: 'c1', state, cookieState: state }, at(ZOMA_PLAN_STATE_TTL_SEC))).toEqual({ kind: 'redirect', url: CHECKOUT });
  });

  it.each([
    ['uppercase hex', `${Math.floor(NOW / 1000)}.${'A'.repeat(32)}`],
    ['short random part', `${Math.floor(NOW / 1000)}.${'a'.repeat(31)}`],
    ['no timestamp', `.${'a'.repeat(32)}`],
    ['empty', ''],
  ])('a malformed state (%s), even when the cookie matches it', async (_name, state) => {
    await refused({ code: 'c1', state, cookieState: state });
  });

  it('a state that is not a string (repeated query parameter)', async () => {
    const state = stateAt(NOW);
    await refused({ code: 'c1', state: [state, state], cookieState: state });
  });

  it('the refusal tells the user nothing was charged and where to start again', async () => {
    const result = await refused({ code: 'c1', state: 'x', cookieState: 'x' });
    expect(result).toEqual(expect.objectContaining({ text: expect.stringMatching(/Nothing was charged\..*Start again at https:\/\/\S+\/start\./) }));
  });
});

describe('plan callback: each outcome has one status and the right next step', () => {
  it('a provider error wins over a code, and an empty or non-string code is a cancel: the code is never redeemed', async () => {
    for (const params of [{ code: 'c1', error: 'access_denied' }, { code: '' }, { code: ['c1'] }, {}]) {
      const d = planDeps();
      const state = await started(d);
      const result = await completeZomaPlanStart({ ...params, state, cookieState: state }, d);
      expect(result).toEqual(expect.objectContaining({ kind: 'page', status: 200, text: expect.stringContaining('Sign-in was cancelled') }));
      expect(d.consumeAuthCode).not.toHaveBeenCalled();
    }
  });

  it('a grant without a user id is not a sign-in', async () => {
    const d = planDeps(undefined, { consumeAuthCode: jest.fn().mockResolvedValue({ userId: '' }) });
    const state = await started(d);
    expect(await completeZomaPlanStart({ code: 'c1', state, cookieState: state }, d)).toEqual(expect.objectContaining({ kind: 'page', status: 400 }));
    expect(d.principalAllowed).not.toHaveBeenCalled();
    expect(d.getPlan).not.toHaveBeenCalled();
  });

  const ineligible: Array<[string, ZomaPlanSummary | undefined, number, RegExp]> = [
    ['billing off', undefined, 200, /not open yet/],
    ['payment failed', { status: 'past_due', publish_enabled: false, error: 'The last Zoma payment did not go through.' } as ZomaPlanSummary, 200, /^The last Zoma payment did not go through\.$/],
    ['plan unreadable', { status: 'none', publish_enabled: false, check_failed: true }, 503, /could not be read just now\. Nothing was charged/],
    ['trial without an end date', { status: 'trialing', publish_enabled: true }, 200, /^Your Zoma trial is running, so there is nothing to buy\./],
    ['cancelled trial', { status: 'trialing', publish_enabled: true, trial_ends_at: '2026-12-17T00:00:00Z', cancels_at_period_end: true }, 200, /until 2026-12-17, so there is nothing to buy\. It is cancelled and will not renew\./],
    ['cancelled active plan', { status: 'active', publish_enabled: true, cancels_at_period_end: true }, 200, /plan is active, so there is nothing to buy\. It is cancelled and will not renew\./],
    ['no plan needed, no end date', { status: 'none', publish_enabled: true }, 200, /can make ads live without one\.$/],
  ];
  it.each(ineligible)('%s: a page with that status, no checkout and no funnel row', async (_name, plan, status, text) => {
    const d = planDeps(plan, { getPlan: jest.fn().mockResolvedValue(plan) });
    const state = await started(d);
    const result = await completeZomaPlanStart({ code: 'c1', state, cookieState: state }, d);
    expect(result).toEqual(expect.objectContaining({ kind: 'page', status, text: expect.stringMatching(text) }));
    expect(d.createCheckoutLink).not.toHaveBeenCalled();
    expect(d.recordFunnel).not.toHaveBeenCalled();
  });

  it('an unreadable plan is never treated as "no plan": no checkout even though status reads none', async () => {
    const d = planDeps({ status: 'none', publish_enabled: false, check_failed: true });
    const state = await started(d);
    const result = await completeZomaPlanStart({ code: 'c1', state, cookieState: state }, d);
    expect(result.kind).toBe('page');
    expect(d.createCheckoutLink).not.toHaveBeenCalled();
  });

  it('eligible (no plan, publishing off): one checkout for the signed-in user and one hour-bucketed funnel row', async () => {
    const d = planDeps();
    const state = await started(d);
    expect(await completeZomaPlanStart({ code: 'c1', state, cookieState: state }, d)).toEqual({ kind: 'redirect', url: CHECKOUT });
    expect(d.createCheckoutLink).toHaveBeenCalledTimes(1);
    expect(d.createCheckoutLink).toHaveBeenCalledWith('u1');
    expect(d.recordFunnel).toHaveBeenCalledTimes(1);
    expect(d.recordFunnel).toHaveBeenCalledWith({
      userId: 'u1',
      step: 'paywall_shown',
      dedupeKey: 'web_plan_page#2026-12-10T12',
      dimensions: { surface: 'web_plan_page', planStatus: 'none' },
    });
  });

  it('a funnel write that fails does not cost the user the checkout', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const d = planDeps(undefined, { recordFunnel: jest.fn().mockRejectedValue(new Error('ddb down')) });
      const state = await started(d);
      expect(await completeZomaPlanStart({ code: 'c1', state, cookieState: state }, d)).toEqual({ kind: 'redirect', url: CHECKOUT });
      await new Promise((resolve) => setImmediate(resolve));
      expect(error).toHaveBeenCalledWith('[zoma-plan-start] funnel record failed:', expect.any(Error));
    } finally {
      error.mockRestore();
    }
  });

  it('a checkout that cannot be minted rejects: the caller is not handed a redirect to nowhere', async () => {
    const d = planDeps(undefined, { createCheckoutLink: jest.fn().mockRejectedValue(new Error('stripe down')) });
    const state = await started(d);
    await expect(completeZomaPlanStart({ code: 'c1', state, cookieState: state }, d)).rejects.toThrow('stripe down');
    expect(d.recordFunnel).not.toHaveBeenCalled();
  });
});

const axiosError = (data: unknown, status = 400) => Object.assign(new Error('Request failed'), { response: { status, data } });

describe('isSpentAuthorizationCode: only an already-exchanged code is not a failure', () => {
  it.each([
    ['OAuth invalid_grant (Google, LinkedIn)', axiosError({ error: 'invalid_grant', error_description: 'Bad Request' })],
    ['Meta subcode 36009', axiosError({ error: { code: 100, error_subcode: 36009, type: 'OAuthException', message: 'anything' } })],
    ['Meta message without the subcode', axiosError({ error: { code: 100, message: 'This authorization code has been used.' } })],
    ['Meta message, no full stop, other case, padded', axiosError({ error: { message: '  this authorization code has been USED ' } })],
  ])('%s → spent', (_name, error) => {
    expect(isSpentAuthorizationCode(error)).toBe(true);
  });

  it.each([
    ['Meta expired code (subcode 36007)', axiosError({ error: { code: 100, error_subcode: 36007, message: 'This authorization code has expired.' } })],
    ['Meta subcode as a string', axiosError({ error: { error_subcode: '36009' } })],
    ['a longer message that only contains the phrase', axiosError({ error: { message: 'Error: This authorization code has been used. Try again.' } })],
    ['LinkedIn invalid_request', axiosError({ error: 'invalid_request' })],
    ['invalid_client', axiosError({ error: 'invalid_client' })],
    ['a 5xx with an HTML body', axiosError('<html>Bad Gateway</html>', 502)],
    ['a 5xx with an empty object', axiosError({}, 500)],
    ['no response (timeout)', Object.assign(new Error('timeout'), { code: 'ECONNABORTED' })],
    ['a plain Error', new Error('invalid_grant')],
    ['a string', 'invalid_grant'],
    ['null', null],
    ['undefined', undefined],
  ])('%s → a real failure', (_name, error) => {
    expect(isSpentAuthorizationCode(error)).toBe(false);
  });
});

describe('connect-failure record', () => {
  const PLATFORMS: Array<[ZomaFailurePlatform, string]> = [
    ['meta', 'Meta'],
    ['google_ads', 'Google Ads'],
    ['x_ads', 'X Ads'],
    ['linkedin_ads', 'LinkedIn Ads'],
  ];
  const mockStore = () => ({ record: jest.fn(async () => undefined), clear: jest.fn(async () => undefined) }) satisfies ZomaConnectFailureStore;

  it.each(PLATFORMS)('%s: parsed back as written, and the status line names %s and the page the user saw', (platform, name) => {
    const failure = { platform, title: 'No ad account', message: 'Create one, then open the link again.', at: '2026-12-10T12:00:00.000Z' };
    expect(parseZomaConnectFailure(failure)).toEqual(failure);
    expect(zomaConnectFailureText(failure)).toBe(`The last ${name} connect did not finish. The page told the user: "No ad account. Create one, then open the link again."`);
  });

  it.each([
    ['null', null],
    ['a string', 'meta'],
    ['an array', ['meta']],
    ['an unknown platform', { platform: 'tiktok_ads', title: 't', message: 'm', at: 'a' }],
    ['an inherited key as platform', { platform: 'toString', title: 't', message: 'm', at: 'a' }],
    ['a non-string platform', { platform: 1, title: 't', message: 'm', at: 'a' }],
    ['a non-string title', { platform: 'meta', title: 1, message: 'm', at: 'a' }],
    ['a non-string message', { platform: 'meta', title: 't', message: null, at: 'a' }],
    ['an empty time', { platform: 'meta', title: 't', message: 'm', at: '' }],
  ])('parse refuses %s without throwing', (_name, raw) => {
    expect(parseZomaConnectFailure(raw)).toBeNull();
  });

  it('records the page with its time, cut to 600 characters per field', async () => {
    const s = mockStore();
    await noteZomaConnectFailure(s, 'u1', 'google_ads', { title: 'T'.repeat(700), message: 'M'.repeat(601) }, NOW);
    expect(s.record).toHaveBeenCalledTimes(1);
    expect(s.record).toHaveBeenCalledWith('u1', { platform: 'google_ads', title: 'T'.repeat(600), message: 'M'.repeat(600), at: '2026-12-10T12:00:00.000Z' });
    const [, written] = s.record.mock.calls[0] as unknown as [string, unknown];
    expect(parseZomaConnectFailure(written)).toEqual(written);
  });

  it('no store: recording and clearing do nothing and do not throw', async () => {
    await expect(noteZomaConnectFailure(undefined, 'u1', 'meta', { title: 't', message: 'm' })).resolves.toBeUndefined();
    await expect(clearZomaConnectFailure(undefined, 'u1')).resolves.toBeUndefined();
    expect(mockLogZomaSetup).not.toHaveBeenCalled();
  });

  it('a store that fails never throws into the connect flow; the failure is logged by step', async () => {
    const boom = new Error('ddb down');
    const s: ZomaConnectFailureStore = { record: jest.fn().mockRejectedValue(boom), clear: jest.fn().mockRejectedValue(boom) };
    await expect(noteZomaConnectFailure(s, 'u1', 'linkedin_ads', { title: 't', message: 'm' }, NOW)).resolves.toBeUndefined();
    await expect(clearZomaConnectFailure(s, 'u1')).resolves.toBeUndefined();
    expect(mockLogZomaSetup.mock.calls).toEqual([
      [{ userId: 'u1', step: 'linkedin_ads_connect_failure', outcome: 'error', reason: boom }],
      [{ userId: 'u1', step: 'connect_failure_clear', outcome: 'error', reason: boom }],
    ]);
  });

  it('the default store writes one field on the user row and clears it with null (mocked table, no DynamoDB)', async () => {
    const failure = { platform: 'meta' as const, title: 't', message: 'm', at: '2026-12-10T12:00:00.000Z' };
    await defaultZomaConnectFailureStore.record('u1', failure);
    await defaultZomaConnectFailureStore.clear('u1');
    expect(mockUpdateUser.mock.calls).toEqual([
      ['u1', { zomaLastConnectFailure: failure }],
      ['u1', { zomaLastConnectFailure: null }],
    ]);
  });
});
