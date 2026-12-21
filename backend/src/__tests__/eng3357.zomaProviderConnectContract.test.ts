/**
 * ENG-3357 — contract tests for the Zoma provider-connect flows (Google, X, LinkedIn) and the
 * Databricks read-only guard. Invariants only, all dependencies injected/mocked: no live provider,
 * OAuth or Databricks call is made.
 *
 *  - required OAuth/account parameters are validated before any upstream call
 *  - malformed or rejected upstream responses become a structured page, never a throw-through
 *  - no access token / secret / auth code appears in anything returned to the browser
 *  - Databricks-origin callers may only read: mutating tools and mutating marketing-API calls are refused
 */
jest.mock('../mcp/zomaSetupLog', () => ({ logZomaSetup: jest.fn() }));

import jwt from 'jsonwebtoken';
import { getJwtSecret } from '../config/jwt';
import { completeGoogleConnect, selectGoogleAccounts, type ZomaGoogleDeps } from '../mcp/zomaGoogleConnect';
import {
  buildXAdsConnectLink, completeXAdsConnect, PendingXConnects, startXAdsConnect, verifyXAdsConnectLink, type ZomaXAdsConnectDeps,
} from '../mcp/zomaXAdsConnect';
import { completeLinkedInAdsConnect, selectLinkedInAdsAccounts, type ZomaLinkedInAdsDeps } from '../mcp/zomaLinkedInAdsConnect';
import {
  databricksToolView, isDatabricksAllowedCall, isDatabricksClient, isDatabricksRedirectUri,
} from '../mcp/zomaDatabricksReadOnly';
import { makeZomaLinkCodec, ZOMA_MCP_SETUP } from '../mcp/zomaSetupLinks';

const SECRET_TOKEN = 'ya29.SUPER-SECRET-ACCESS-TOKEN';
const SECRET_CODE = 'AUTH-CODE-SECRET-123';
const links = makeZomaLinkCodec(() => 'eng3357-test-root-secret');
const noLeak = (step: unknown) => {
  const s = JSON.stringify(step);
  expect(s).not.toContain(SECRET_TOKEN);
  expect(s).not.toContain(SECRET_CODE);
  expect(s).not.toMatch(/access_token|refresh_token|client_secret/i);
};
const state = (platform: string, userId = 'u1') => ({ userId, zoma: ZOMA_MCP_SETUP, zomaPlatform: platform, iat: Math.floor(Date.now() / 1000) });

describe('Zoma Google connect contract', () => {
  const deps = (over: Partial<ZomaGoogleDeps> = {}): ZomaGoogleDeps => ({
    links,
    verifyState: jest.fn((s) => (s === 'good' ? (state('google_ads') as any) : null)),
    finalize: jest.fn(),
    connect: jest.fn(),
    mintLink: jest.fn().mockResolvedValue('https://retry.example/link'),
    enabled: () => true,
    ...over,
  });

  it('flag off: never verifies state nor calls Google', async () => {
    const d = deps({ enabled: () => false });
    const step = await completeGoogleConnect({ code: SECRET_CODE, state: 'good' }, d);
    expect(step.kind).toBe('page');
    expect(d.verifyState).not.toHaveBeenCalled();
    expect(d.finalize).not.toHaveBeenCalled();
  });

  it.each([[{}], [{ state: 'bad', code: SECRET_CODE }], [{ state: undefined, code: SECRET_CODE }]])('invalid/missing state %j is rejected before finalize', async (params) => {
    const d = deps();
    const step = await completeGoogleConnect(params as any, d);
    expect(step.kind).toBe('page');
    expect(d.finalize).not.toHaveBeenCalled();
    noLeak(step);
  });

  it('a state for another platform is rejected', async () => {
    const d = deps({ verifyState: () => state('linkedin_ads') as any });
    await completeGoogleConnect({ code: SECRET_CODE, state: 'x' }, d);
    expect(d.finalize).not.toHaveBeenCalled();
  });

  it('missing code or user denial: structured 400, no finalize', async () => {
    const d = deps();
    const a = await completeGoogleConnect({ state: 'good' }, d);
    const b = await completeGoogleConnect({ state: 'good', error: 'access_denied', code: SECRET_CODE }, d);
    for (const s of [a, b]) expect(s).toMatchObject({ kind: 'page', status: 400 });
    expect(d.finalize).not.toHaveBeenCalled();
  });

  it('upstream rejection becomes a structured 502 page without leaking secrets', async () => {
    const d = deps({ finalize: jest.fn().mockRejectedValue(new Error(`token exchange failed access_token=${SECRET_TOKEN}`)) });
    const step = await completeGoogleConnect({ state: 'good', code: SECRET_CODE }, d);
    expect(step).toMatchObject({ kind: 'page', status: 502 });
    noLeak(step);
  });

  it('connect failure and not-ok result are structured pages', async () => {
    const leaf = { customerId: '111', name: 'A', currency: 'USD' };
    const fin = jest.fn().mockResolvedValue({ tokenSessionId: 'ts', connectableLeaves: [leaf] });
    const thrown = await completeGoogleConnect({ state: 'good', code: SECRET_CODE }, deps({ finalize: fin, connect: jest.fn().mockRejectedValue(new Error(SECRET_TOKEN)) }));
    expect(thrown).toMatchObject({ kind: 'page', status: 502 });
    noLeak(thrown);
    const notOk = await completeGoogleConnect({ state: 'good', code: SECRET_CODE }, deps({ finalize: fin, connect: jest.fn().mockResolvedValue({ ok: false, reason: 'expired' }) }));
    expect(notOk).toMatchObject({ kind: 'page', status: 400 });
  });

  it('multiple accounts: picker carries no token, and only offered accounts can be selected', async () => {
    const fin = jest.fn().mockResolvedValue({
      tokenSessionId: 'ts-1',
      connectableLeaves: [{ customerId: '111', name: 'A', currency: 'USD' }, { customerId: '222', name: 'B', currency: 'EUR' }],
    });
    const connect = jest.fn().mockResolvedValue({ ok: true, connected: 1 });
    const d = deps({ finalize: fin, connect });
    const step: any = await completeGoogleConnect({ state: 'good', code: SECRET_CODE }, d);
    expect(step.kind).toBe('pick_account');
    noLeak(step);
    const none: any = await selectGoogleAccounts({ t: step.token, account_id: '999' }, d);
    expect(none.kind).toBe('pick_account');
    expect(connect).not.toHaveBeenCalled();
    await selectGoogleAccounts({ t: step.token, account_id: ['222', '999'] }, d);
    expect(connect).toHaveBeenCalledWith('u1', 'ts-1', ['222']);
  });

  it('tampered picker token is rejected', async () => {
    const d = deps();
    const step = await selectGoogleAccounts({ t: 'not-a-token', account_id: '111' }, d);
    expect(step.kind).toBe('page');
    expect(d.connect).not.toHaveBeenCalled();
  });
});

describe('Zoma X Ads connect contract', () => {
  const okFetch = (bodies: Array<{ status: number; text: string }>) => {
    const queue = [...bodies];
    return jest.fn(async () => {
      const next = queue.shift()!;
      return { status: next.status, text: async () => next.text };
    });
  };
  const deps = (over: Partial<ZomaXAdsConnectDeps> = {}): ZomaXAdsConnectDeps => ({
    enabled: () => true,
    backendUrl: () => 'https://api.test/',
    getAppCredentials: jest.fn().mockResolvedValue({ consumerKey: 'ck', consumerSecret: 'cs' }),
    encrypt: (p) => `enc(${p.length})`,
    saveAccount: jest.fn().mockResolvedValue(undefined),
    pending: new PendingXConnects(),
    now: () => 1_000_000,
    fetchImpl: okFetch([]),
    ...over,
  });

  it('link round-trips, and rejects wrong purpose, garbage and non-strings', () => {
    const link = buildXAdsConnectLink('u1', 'https://api.test/');
    const t = new URL(link).searchParams.get('t');
    expect(verifyXAdsConnectLink(t)).toBe('u1');
    expect(verifyXAdsConnectLink(jwt.sign({ sub: 'u1', purpose: 'other' }, getJwtSecret()))).toBeNull();
    expect(verifyXAdsConnectLink('garbage')).toBeNull();
    expect(verifyXAdsConnectLink(undefined)).toBeNull();
  });

  it('flag off: 404 and no credentials or network', async () => {
    const d = deps({ enabled: () => false });
    expect(await startXAdsConnect('x', d)).toMatchObject({ status: 404 });
    expect(await completeXAdsConnect({ oauth_token: 'a', oauth_verifier: 'b' }, d)).toMatchObject({ status: 404 });
    expect(d.getAppCredentials).not.toHaveBeenCalled();
  });

  it('invalid start link: 400 before any upstream call', async () => {
    const d = deps();
    expect(await startXAdsConnect('bad', d)).toMatchObject({ kind: 'page', status: 400 });
    expect(d.fetchImpl).not.toHaveBeenCalled();
  });

  it('unconfirmed request_token from X is a structured error, not a redirect', async () => {
    const t = new URL(buildXAdsConnectLink('u1', 'https://api.test')).searchParams.get('t');
    const d = deps({ fetchImpl: okFetch([{ status: 200, text: 'oauth_token=rt&oauth_token_secret=rs&oauth_callback_confirmed=false' }]) });
    await expect(startXAdsConnect(t, d)).rejects.toMatchObject({ name: 'XAdsApiError', status: 400 });
  });

  it('missing callback params and unknown token are 400 without upstream calls', async () => {
    const d = deps();
    expect(await completeXAdsConnect({ oauth_token: 'a' }, d)).toMatchObject({ status: 400 });
    expect(await completeXAdsConnect({ oauth_token: 'unknown', oauth_verifier: 'v' }, d)).toMatchObject({ status: 400 });
    expect(d.fetchImpl).not.toHaveBeenCalled();
  });

  it('denied: pending is consumed, nothing saved', async () => {
    const d = deps();
    d.pending.add('rt', 'u1', 'rs', 1_000_000);
    expect(await completeXAdsConnect({ denied: 'rt' }, d)).toMatchObject({ status: 200 });
    expect(d.pending.take('rt', 1_000_000)).toBeNull();
    expect(d.saveAccount).not.toHaveBeenCalled();
  });

  it('pending store is single-use, expires, and caps per user', () => {
    const p = new PendingXConnects();
    for (let i = 0; i < 5; i++) expect(p.add(`t${i}`, 'u1', 's', 0)).toBe(true);
    expect(p.add('t5', 'u1', 's', 0)).toBe(false);
    expect(p.add('o', 'u2', 's', 0)).toBe(true);
    expect(p.take('t0', 0)).not.toBeNull();
    expect(p.take('t0', 0)).toBeNull();
    expect(p.take('t1', 15 * 60 * 1000)).toBeNull();
  });

  it('success: tokens stored only encrypted and never echoed to the page', async () => {
    const fetchImpl = okFetch([
      { status: 200, text: `oauth_token=${SECRET_TOKEN}&oauth_token_secret=SECRET2&user_id=9&screen_name=me` },
      { status: 200, text: JSON.stringify({ data: [{ id: 'acc1', name: 'Acct 1' }, { id: 'acc2', deleted: true }] }) },
    ]);
    const d = deps({ fetchImpl });
    d.pending.add('rt', 'u1', 'rs', 1_000_000);
    const step = await completeXAdsConnect({ oauth_token: 'rt', oauth_verifier: 'v' }, d);
    expect(step).toMatchObject({ kind: 'page', status: 200 });
    noLeak(step);
    expect(d.saveAccount).toHaveBeenCalledTimes(1);
    const saved = JSON.stringify((d.saveAccount as jest.Mock).mock.calls[0]);
    expect(saved).not.toContain(SECRET_TOKEN);
    expect(saved).not.toContain('SECRET2');
  });

  // ENG-3371: a rejected exchange ends on its own failure page (recorded for the waiting agent, see
  // zomaConnectFailure.test.ts) instead of throwing to the route's generic page; X's error text stays off the page.
  it('rejected access_token exchange ends on a safe failure page and saves nothing', async () => {
    const d = deps({ fetchImpl: okFetch([{ status: 401, text: 'nope' }]) });
    d.pending.add('rt', 'u1', 'rs', 1_000_000);
    const step: any = await completeXAdsConnect({ oauth_token: 'rt', oauth_verifier: 'v' }, d);
    expect(step).toMatchObject({ kind: 'page', status: 502, title: 'X Ads not connected' });
    expect(step.body).not.toMatch(/nope|401/);
    expect(d.saveAccount).not.toHaveBeenCalled();
  });
});

describe('Zoma LinkedIn Ads connect contract', () => {
  const deps = (over: Partial<ZomaLinkedInAdsDeps> = {}): ZomaLinkedInAdsDeps => ({
    links,
    verifyState: jest.fn((s) => (s === 'good' ? (state('linkedin_ads') as any) : null)),
    finalize: jest.fn(),
    connect: jest.fn(),
    mintLink: jest.fn().mockResolvedValue('https://retry.example/link'),
    getUserEmail: jest.fn().mockResolvedValue('owner@example.com'),
    enabled: () => true,
    ...over,
  });

  it('invalid state, wrong platform, missing code: no finalize', async () => {
    const d = deps();
    await completeLinkedInAdsConnect({ state: 'bad', code: SECRET_CODE }, d);
    await completeLinkedInAdsConnect({ state: 'good' }, d);
    await completeLinkedInAdsConnect({ state: 'x', code: SECRET_CODE }, deps({ verifyState: () => state('google_ads') as any, finalize: d.finalize }));
    expect(d.finalize).not.toHaveBeenCalled();
  });

  it('no account email: refuses before exchanging the code', async () => {
    const d = deps({ getUserEmail: jest.fn().mockResolvedValue(undefined) });
    const step = await completeLinkedInAdsConnect({ state: 'good', code: SECRET_CODE }, d);
    expect(step.kind).toBe('page');
    expect(d.finalize).not.toHaveBeenCalled();
  });

  it.each([
    [{ listFailed: true, listStatus: 403, adAccounts: [] }, 403],
    [{ listFailed: true, listStatus: 500, adAccounts: [] }, 502],
    [{ adAccounts: [] }, 400],
    [{ adAccounts: [{ id: 1, status: 'CANCELED' }] }, 400],
  ])('upstream result %j → structured status %i', async (res, status) => {
    const d = deps({ finalize: jest.fn().mockResolvedValue({ tokenSessionId: 'ts', ...res }) });
    const step = await completeLinkedInAdsConnect({ state: 'good', code: SECRET_CODE }, d);
    expect(step).toMatchObject({ kind: 'page', status });
    noLeak(step);
  });

  it('finalize throws: structured 502 without leaking', async () => {
    const d = deps({ finalize: jest.fn().mockRejectedValue(new Error(SECRET_TOKEN)) });
    const step = await completeLinkedInAdsConnect({ state: 'good', code: SECRET_CODE }, d);
    expect(step).toMatchObject({ kind: 'page', status: 502 });
    noLeak(step);
  });

  it('never connects on arrival; selection restricted to offered active accounts', async () => {
    const connect = jest.fn().mockResolvedValue({ ok: true, accounts: [{}], kept: [], replaced: [] });
    const d = deps({
      finalize: jest.fn().mockResolvedValue({ tokenSessionId: 'ts', adAccounts: [{ id: 5, name: 'L', currency: 'USD', status: 'ACTIVE' }, { id: 6, status: 'DRAFT' }] }),
      connect,
    });
    const step: any = await completeLinkedInAdsConnect({ state: 'good', code: SECRET_CODE }, d);
    expect(step.kind).toBe('pick_account');
    expect(step.accounts.map((a: any) => a.account_id)).toEqual(['5']);
    expect(connect).not.toHaveBeenCalled();
    noLeak(step);
    await selectLinkedInAdsAccounts({ t: step.token, account_id: ['6'] }, d);
    expect(connect).not.toHaveBeenCalled();
    await selectLinkedInAdsAccounts({ t: step.token, account_id: '5' }, d);
    expect(connect).toHaveBeenCalledWith('u1', 'ts', [expect.objectContaining({ adAccountId: '5' })]);
  });
});

describe('Zoma Databricks read-only guard contract', () => {
  it('recognises Databricks hosts on a dot boundary only', () => {
    expect(isDatabricksRedirectUri('https://dbc-1.cloud.databricks.com/login/oauth/http.html')).toBe(true);
    expect(isDatabricksRedirectUri('https://adb-1.azuredatabricks.net/x')).toBe(true);
    expect(isDatabricksRedirectUri('https://evildatabricks.com/x')).toBe(false);
    expect(isDatabricksRedirectUri('https://databricks.com.evil.io/x')).toBe(false);
    expect(isDatabricksRedirectUri('not a url')).toBe(false);
    expect(isDatabricksClient(null)).toBe(false);
    expect(isDatabricksClient(['https://claude.ai/cb', 'https://x.databricksapps.com/cb'])).toBe(true);
  });

  it.each(['CREATE', 'UPDATE', 'DELETE', 'INSERT', 'DROP', 'ALTER', 'MERGE', 'PAUSE'])('refuses mutating marketing-API action %s', (action) => {
    expect(isDatabricksAllowedCall('call_meta_marketing_api', { action })).toBe(false);
  });

  it.each(['LIST', 'GET', 'PREVIEW', 'SEARCH', 'GET_MATCH_QUALITY'])('permits read action %s, but not with confirm/preview_token', (action) => {
    expect(isDatabricksAllowedCall('call_meta_marketing_api', { action })).toBe(true);
    expect(isDatabricksAllowedCall('call_meta_marketing_api', { action, confirm: true })).toBe(false);
    expect(isDatabricksAllowedCall('call_meta_marketing_api', { action, preview_token: 'p' })).toBe(false);
  });

  it('deny-by-default for write and unknown tools; allows status reads', () => {
    for (const t of ['meta_ads_write', 'google_ads_write', 'google_ads_remove', 'meta_ads_delete', 'some_future_tool']) {
      expect(isDatabricksAllowedCall(t, {})).toBe(false);
    }
    for (const t of ['zoma_status', 'zoma_usage', 'ads_get_errors', 'ads_get_help_article']) {
      expect(isDatabricksAllowedCall(t, {})).toBe(true);
    }
    expect(isDatabricksAllowedCall('call_meta_marketing_api', undefined)).toBe(false);
  });

  it('tool view hides every tool the guard would refuse; a stage-1 write tool is listed and gated per call', () => {
    const view = databricksToolView([{ name: 'zoma_status' }, { name: 'meta_ads_write' }, { name: 'meta_ads_delete' }, { name: 'some_future_tool' }]);
    expect(view.map((t) => t.name)).toEqual(['zoma_status', 'meta_ads_write']);
    expect(isDatabricksAllowedCall('zoma_status', {})).toBe(true);
    expect(isDatabricksAllowedCall('meta_ads_write', { action: 'UPDATE', params: { status: 'ACTIVE' } })).toBe(false);
  });
});
