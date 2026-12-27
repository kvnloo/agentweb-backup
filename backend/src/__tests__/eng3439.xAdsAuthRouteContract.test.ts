/**
 * ENG-3439 — contract for routes/xAdsAuth.ts (X Ads OAuth connect routes).
 *  1. /start and /callback are rate limited per IP at X_ADS_AUTH_MAX_PER_MINUTE: 429, Retry-After >= 1, JSON error.
 *  2. A { kind: 'redirect' } step is a 302 to its url.
 *  3. A { kind: 'page' } step is its status, text/html, rendered with zomaPageDocument / zomaMessageParts.
 *  4. A thrown error is a 502 fallback page that does not carry the error's text.
 * The connect logic and the limiter are mocked: no X call, no DynamoDB, no network.
 */
jest.mock('../middleware/rateLimiter', () => ({ rateLimiter: { check: jest.fn() } }));
jest.mock('../mcp/zomaXAdsConnect', () => ({
  startXAdsConnect: jest.fn(),
  completeXAdsConnect: jest.fn(),
  defaultZomaXAdsConnectDeps: jest.fn(() => ({ marker: 'default-deps' })),
}));

import express from 'express';
import request from 'supertest';
import { rateLimiter } from '../middleware/rateLimiter';
import { completeXAdsConnect, startXAdsConnect } from '../mcp/zomaXAdsConnect';
import { zomaMessageParts, zomaPageDocument } from '../services/zomaBrandKit';
import defaultRouter, { createXAdsAuthRouter, X_ADS_AUTH_MAX_PER_MINUTE } from '../routes/xAdsAuth';

const check = rateLimiter.check as jest.Mock;
const start = startXAdsConnect as jest.Mock;
const complete = completeXAdsConnect as jest.Mock;
const DEPS = { marker: 'injected-deps' } as any;

function app(router = createXAdsAuthRouter(() => DEPS)) {
  const a = express();
  a.use('/api/oauth/x-ads', router);
  return a;
}

const ROUTES = [
  { name: '/start', path: '/api/oauth/x-ads/start?t=signed-link', fn: start },
  { name: '/callback', path: '/api/oauth/x-ads/callback?oauth_token=tok&oauth_verifier=ver', fn: complete },
] as const;

let errorSpy: jest.SpyInstance;
beforeEach(() => {
  jest.clearAllMocks();
  check.mockReturnValue({ allowed: true, remaining: 19, resetInMs: 60000 });
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => errorSpy.mockRestore());

describe.each(ROUTES)('ENG-3439 GET $name', ({ path, fn }) => {
  it('AC1: a blocked caller gets 429, Retry-After in whole seconds, the JSON error, and the connect logic never runs', async () => {
    check.mockReturnValue({ allowed: false, remaining: 0, resetInMs: 12300 });
    const res = await request(app()).get(path);
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('13');
    expect(res.body).toEqual({ error: 'Too many requests. Try again shortly.' });
    expect(fn).not.toHaveBeenCalled();
  });

  it('AC1: Retry-After is never below 1, even when the window has already reset', async () => {
    for (const resetInMs of [0, 1, -500]) {
      check.mockReturnValue({ allowed: false, remaining: 0, resetInMs });
      const res = await request(app()).get(path);
      expect(res.status).toBe(429);
      expect(Number(res.headers['retry-after'])).toBe(1);
    }
  });

  it('AC1: the limiter is checked once per request, keyed on the caller IP, at X_ADS_AUTH_MAX_PER_MINUTE', async () => {
    fn.mockResolvedValue({ kind: 'redirect', url: 'https://example.test/next' });
    await request(app()).get(path);
    expect(X_ADS_AUTH_MAX_PER_MINUTE).toBe(20);
    expect(check).toHaveBeenCalledTimes(1);
    const [key, max] = check.mock.calls[0];
    expect(key).toMatch(/^x-ads-auth:.+/);
    expect(max).toBe(X_ADS_AUTH_MAX_PER_MINUTE);
  });

  it('AC2: a redirect step is a 302 to its url', async () => {
    const url = 'https://api.x.com/oauth/authorize?oauth_token=abc';
    fn.mockResolvedValue({ kind: 'redirect', url });
    const res = await request(app()).get(path).redirects(0);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(url);
  });

  it.each([200, 400, 404])('AC3: a page step is served with its own status %i as the Zoma page', async (status) => {
    const step = { kind: 'page', status, title: 'X Ads connected', body: 'Your X Ads account is connected.\n\nGo back to your agent.' };
    fn.mockResolvedValue(step);
    const res = await request(app()).get(path);
    const { body, next } = zomaMessageParts(step.body);
    expect(res.status).toBe(status);
    expect(res.headers['content-type']).toMatch(/^text\/html/);
    expect(res.text).toBe(zomaPageDocument(step.title, `${body}${next}`));
    expect(res.text).toContain('<p class="next">Go back to your agent.</p>');
  });

  it('AC3: page title and body are HTML-escaped', async () => {
    fn.mockResolvedValue({ kind: 'page', status: 400, title: '<script>t</script>', body: '<img src=x onerror=1>' });
    const res = await request(app()).get(path);
    expect(res.text).not.toContain('<script>t</script>');
    expect(res.text).not.toContain('<img src=x');
    expect(res.text).toContain('&lt;script&gt;t&lt;/script&gt;');
  });

  it('AC4: a thrown error is the 502 fallback page and the error text is not in the response', async () => {
    fn.mockRejectedValue(new Error('X 401 consumer_secret=SECRET-abc123 at /internal/path.ts:42'));
    const res = await request(app()).get(path);
    const fallback = 'X did not complete the connection.\n\nPlease go back to your agent and ask it for a fresh connect link.';
    const { body, next } = zomaMessageParts(fallback);
    expect(res.status).toBe(502);
    expect(res.headers['content-type']).toMatch(/^text\/html/);
    expect(res.text).toBe(zomaPageDocument('X Ads connect failed', `${body}${next}`));
    for (const leak of ['SECRET-abc123', 'consumer_secret', '/internal/path.ts', 'X 401']) {
      expect(res.text).not.toContain(leak);
    }
  });

  it('AC4: a thrown non-Error value is the same 502 fallback page', async () => {
    fn.mockRejectedValue('raw string failure token=abc');
    const res = await request(app()).get(path);
    expect(res.status).toBe(502);
    expect(res.text).toContain('X Ads connect failed');
    expect(res.text).not.toContain('token=abc');
  });
});

describe('ENG-3439 wiring', () => {
  it('/start passes the t query value and the injected deps', async () => {
    start.mockResolvedValue({ kind: 'redirect', url: 'https://example.test/a' });
    await request(app()).get('/api/oauth/x-ads/start?t=signed-link');
    expect(start).toHaveBeenCalledWith('signed-link', DEPS);
    expect(complete).not.toHaveBeenCalled();
  });

  it('/callback passes the whole query and the injected deps', async () => {
    complete.mockResolvedValue({ kind: 'redirect', url: 'https://example.test/b' });
    await request(app()).get('/api/oauth/x-ads/callback?oauth_token=tok&oauth_verifier=ver');
    expect(complete).toHaveBeenCalledWith({ oauth_token: 'tok', oauth_verifier: 'ver' }, DEPS);
    expect(start).not.toHaveBeenCalled();
  });

  it('a denied callback reaches the connect logic with denied set', async () => {
    complete.mockResolvedValue({ kind: 'page', status: 400, title: 'X Ads not connected', body: 'You declined.' });
    const res = await request(app()).get('/api/oauth/x-ads/callback?denied=tok');
    expect(complete).toHaveBeenCalledWith({ denied: 'tok' }, DEPS);
    expect(res.status).toBe(400);
  });

  it('the default export uses defaultZomaXAdsConnectDeps', async () => {
    start.mockResolvedValue({ kind: 'redirect', url: 'https://example.test/c' });
    await request(app(defaultRouter)).get('/api/oauth/x-ads/start?t=x');
    expect(start).toHaveBeenCalledWith('x', { marker: 'default-deps' });
  });

  it('other methods and paths are not handled by this router', async () => {
    expect((await request(app()).post('/api/oauth/x-ads/start')).status).toBe(404);
    expect((await request(app()).get('/api/oauth/x-ads/other')).status).toBe(404);
    expect(start).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });
});
