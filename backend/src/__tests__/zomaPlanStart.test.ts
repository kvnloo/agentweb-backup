/**
 * Start a Zoma plan from the website: GET /api/zoma/plan/start -> Zoma sign-in -> /plan/callback.
 * Invariants (billing + auth): the callback only accepts a state that matches the browser's own
 * cookie and is fresh, redeems the sign-in code with the PKCE verifier derived from that state, never
 * mints a checkout for someone who has a plan or does not need one, and otherwise sends the browser to
 * the same checkout redirect the chat link uses.
 */
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: {} }));
jest.mock('../services/stripeService', () => ({ stripeService: {} }));
jest.mock('../services/db', () => ({ userDb: {} }));

import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import {
  beginZomaPlanStart,
  completeZomaPlanStart,
  readZomaPlanCookie,
  ZOMA_PLAN_CLIENT_ID,
  ZOMA_PLAN_COOKIE,
  zomaPlanCookie,
  type ZomaPlanStartDeps,
} from '../mcp/zomaPlanStart';
import { createZomaRouter } from '../routes/zoma';
import type { ZomaPlanSummary } from '../mcp/zomaBilling';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const CHECKOUT = 'https://api.example.com/api/zoma/billing/checkout/cs_test_1';

function deps(plan: ZomaPlanSummary | undefined = { status: 'none', publish_enabled: false }, over: Partial<ZomaPlanStartDeps> = {}) {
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

const verifierFor = (state: string) => crypto.createHmac('sha256', 'test-secret').update(`zoma-plan-start:${state}`).digest('base64url');

describe('beginZomaPlanStart', () => {
  it('sends the browser to Zoma sign-in as the first-party plan client, with PKCE bound to the state', async () => {
    const d = deps();
    const { redirect, state } = await beginZomaPlanStart(d);
    expect(state).toMatch(new RegExp(`^${Math.floor(NOW / 1000)}\\.[0-9a-f]{32}$`));
    const url = new URL(redirect);
    expect(url.origin + url.pathname).toBe('https://api.example.com/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe(ZOMA_PLAN_CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe('https://api.example.com/api/zoma/plan/callback');
    expect(url.searchParams.get('state')).toBe(state);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBe(crypto.createHash('sha256').update(verifierFor(state)).digest('base64url'));
    expect(d.ensureClient).toHaveBeenCalledWith('https://api.example.com/api/zoma/plan/callback');
  });

  it('keeps the tracking code and AI product the website passes, and drops malformed ones', async () => {
    const code = 'aim1.w.0123456789abcdef.123.0123456789abcdef01234567';
    const kept = new URL((await beginZomaPlanStart(deps(), { trackingCode: code, aiSource: 'chatgpt' })).redirect).searchParams;
    expect([kept.get('aim_code'), kept.get('aim_from')]).toEqual([code, 'chatgpt']);
    const dropped = new URL((await beginZomaPlanStart(deps(), { trackingCode: 'a@b.c', aiSource: ['x'] })).redirect).searchParams;
    expect([dropped.has('aim_code'), dropped.has('aim_from')]).toEqual([false, false]);
  });

  it('each start gets a fresh state', async () => {
    const d = deps();
    expect((await beginZomaPlanStart(d)).state).not.toBe((await beginZomaPlanStart(d)).state);
  });
});

describe('completeZomaPlanStart', () => {
  const started = async (d: ZomaPlanStartDeps) => (await beginZomaPlanStart(d)).state;

  it('no plan: redeems the code with the derived verifier, then sends the browser to the checkout redirect', async () => {
    const d = deps();
    const state = await started(d);
    const result = await completeZomaPlanStart({ code: 'c1', state, cookieState: state }, d);
    expect(result).toEqual({ kind: 'redirect', url: CHECKOUT });
    expect(d.consumeAuthCode).toHaveBeenCalledWith('c1', 'https://api.example.com/api/zoma/plan/callback', verifierFor(state));
    expect(d.createCheckoutLink).toHaveBeenCalledWith('u1');
    expect(d.recordFunnel).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', step: 'paywall_shown', dimensions: expect.objectContaining({ surface: 'web_plan_page' }) }));
  });

  it.each([
    ['no cookie', (s: string) => ({ state: s, cookieState: undefined })],
    ['a different browser\'s cookie', (s: string) => ({ state: s, cookieState: `${s.split('.')[0]}.${'0'.repeat(32)}` })],
    ['a malformed state', (_s: string) => ({ state: 'abc', cookieState: 'abc' })],
  ])('%s: refused before the code is redeemed, nothing minted', async (_name, make) => {
    const d = deps();
    const state = await started(d);
    const result = await completeZomaPlanStart({ code: 'c1', ...make(state) }, d);
    expect(result).toEqual(expect.objectContaining({ kind: 'page', status: 400 }));
    expect(d.consumeAuthCode).not.toHaveBeenCalled();
    expect(d.createCheckoutLink).not.toHaveBeenCalled();
  });

  it('an expired state is refused', async () => {
    const d = deps();
    const state = await started(d);
    const later = { ...d, now: () => NOW + 16 * 60 * 1000 };
    const result = await completeZomaPlanStart({ code: 'c1', state, cookieState: state }, later);
    expect(result).toEqual(expect.objectContaining({ kind: 'page', status: 400 }));
    expect(d.consumeAuthCode).not.toHaveBeenCalled();
  });

  it('cancelled sign-in, or a code that does not verify: a page, nothing minted', async () => {
    const d = deps();
    const state = await started(d);
    expect(await completeZomaPlanStart({ error: 'access_denied', state, cookieState: state }, d)).toEqual(expect.objectContaining({ kind: 'page', status: 200 }));
    const bad = deps(undefined, { consumeAuthCode: jest.fn().mockResolvedValue(null) });
    const s2 = await started(bad);
    expect(await completeZomaPlanStart({ code: 'c1', state: s2, cookieState: s2 }, bad)).toEqual(expect.objectContaining({ kind: 'page', status: 400 }));
    expect(d.createCheckoutLink).not.toHaveBeenCalled();
    expect(bad.getPlan).not.toHaveBeenCalled();
  });

  it('a sandbox principal without an active evaluation is refused', async () => {
    const d = deps(undefined, { principalAllowed: jest.fn().mockResolvedValue(false) });
    const state = await started(d);
    expect(await completeZomaPlanStart({ code: 'c1', state, cookieState: state }, d)).toEqual(expect.objectContaining({ kind: 'page', status: 403 }));
    expect(d.getPlan).not.toHaveBeenCalled();
  });

  const noCheckout: Array<[string, ZomaPlanSummary | undefined, RegExp]> = [
    ['billing off', undefined, /not open yet/],
    ['trialing', { status: 'trialing', publish_enabled: true, trial_ends_at: '2026-12-17T00:00:00Z' }, /trial is running until 2026-12-17, so there is nothing to buy/],
    ['active', { status: 'active', publish_enabled: true }, /plan is active, so there is nothing to buy/],
    ['no plan needed (early signup)', { status: 'none', publish_enabled: true, free_until: 'January 31, 2027' }, /do not need a Zoma plan right now.*until January 31, 2027/],
    ['payment failed', { status: 'past_due', publish_enabled: false, error: 'The last Zoma payment did not go through.' } as ZomaPlanSummary, /did not go through/],
    ['plan unreadable', { status: 'none', publish_enabled: false, check_failed: true }, /could not be read/],
  ];
  it.each(noCheckout)('%s: a page, never a checkout', async (_name, plan, text) => {
    const d = deps(plan, { getPlan: jest.fn().mockResolvedValue(plan) });
    const state = await started(d);
    const result: any = await completeZomaPlanStart({ code: 'c1', state, cookieState: state }, d);
    expect(result.kind).toBe('page');
    expect(result.text).toMatch(text);
    expect(d.createCheckoutLink).not.toHaveBeenCalled();
  });
});

describe('cookie helpers', () => {
  it('HttpOnly, Lax, scoped to /api/zoma/plan; Secure on https only', () => {
    expect(zomaPlanCookie('v', 900, { backendUrl: () => 'https://api.example.com' }))
      .toBe(`${ZOMA_PLAN_COOKIE}=v; Path=/api/zoma/plan; Max-Age=900; HttpOnly; SameSite=Lax; Secure`);
    expect(zomaPlanCookie('v', 900, { backendUrl: () => 'http://35.0.0.1:3001' })).not.toContain('Secure');
  });

  it('reads only its own cookie', () => {
    expect(readZomaPlanCookie(`a=1; ${ZOMA_PLAN_COOKIE}=123.abc; b=2`)).toBe('123.abc');
    expect(readZomaPlanCookie('a=1')).toBeUndefined();
    expect(readZomaPlanCookie(undefined)).toBeUndefined();
  });
});

describe('routes', () => {
  function app(d: ZomaPlanStartDeps) {
    const a = express();
    a.use('/api/zoma', createZomaRouter(undefined, undefined, undefined, undefined, d));
    return a;
  }

  it('start sets the state cookie and redirects to sign-in; callback with that cookie redirects to checkout and clears it', async () => {
    const d = deps();
    const start = await request(app(d)).get('/api/zoma/plan/start');
    expect(start.status).toBe(302);
    const setCookie = String(start.headers['set-cookie']);
    const state = new URL(start.headers.location).searchParams.get('state')!;
    expect(setCookie).toContain(`${ZOMA_PLAN_COOKIE}=${state};`);

    const cb = await request(app(d)).get(`/api/zoma/plan/callback?code=c1&state=${encodeURIComponent(state)}`).set('Cookie', `${ZOMA_PLAN_COOKIE}=${state}`);
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe(CHECKOUT);
    expect(String(cb.headers['set-cookie'])).toContain(`${ZOMA_PLAN_COOKIE}=; Path=/api/zoma/plan; Max-Age=0`);
  });

  it('callback without the cookie: a 400 page, no checkout', async () => {
    const d = deps();
    const start = await request(app(d)).get('/api/zoma/plan/start');
    const state = new URL(start.headers.location).searchParams.get('state')!;
    const cb = await request(app(d)).get(`/api/zoma/plan/callback?code=c1&state=${encodeURIComponent(state)}`);
    expect(cb.status).toBe(400);
    expect(cb.text).toContain('Nothing was charged');
    expect(d.createCheckoutLink).not.toHaveBeenCalled();
  });
});
