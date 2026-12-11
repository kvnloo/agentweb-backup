/**
 * ENG-3332: real backend Zoma entry points; direct handler calls, no HTTP listener.
 * The landing site and customer portal are separate repos. External destinations
 * below are expectations, not a claim to have crawled those unavailable sources.
 */
import express, { type Request, type Response, type RequestHandler } from 'express';
import { readFileSync } from 'fs';
import path from 'path';
import net from 'net';
import crypto from 'crypto';
import * as links from '../zomaSetupLinks';
import { mintZomaSignupIntent, hasValidZomaSignupIntent } from '../../services/zomaSignupIntent';

jest.mock('../../config/jwt', () => ({ getJwtSecret: () => 'eng3332-local-secret' }));
jest.mock('aws-sdk', () => ({ DynamoDB: { DocumentClient: jest.fn(() => ({})) } }));
jest.mock('../../services/db', () => ({
  userDb: { getUserByEmail: jest.fn(), createUser: jest.fn(), updateUser: jest.fn().mockResolvedValue({}) },
  orgDb: { getOrgWithPendingInviteForEmail: jest.fn().mockResolvedValue(null), getOrgsWithAutoJoinDomain: jest.fn().mockResolvedValue([]) },
}));
jest.mock('../../services/waitlistDb', () => ({ waitlistDb: { getByEmail: jest.fn().mockResolvedValue(null) } }));
jest.mock('../../services/emailService', () => ({ emailService: { sendTeamIntroductionEmail: jest.fn() } }));
jest.mock('../../services/subscriptionService', () => ({ getTierConfig: jest.fn().mockResolvedValue({}), DEFAULT_PAGES: [] }));
jest.mock('../../services/crmAutoSyncService', () => ({ syncNewUserToLeadList: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../services/contactCaptureHooks', () => ({ onUserRegistered: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../services/metaService', () => ({ metaService: { sendCapiLeadEvent: jest.fn().mockResolvedValue({ success: true }) } }));
jest.mock('../../services/serverSignalEmitter', () => ({ emitAppSignal: jest.fn().mockResolvedValue(true) }));
jest.mock('../../services/sessionSockets', () => ({}));
jest.mock('../../services/journeyMilestones', () => ({ noteSignup: jest.fn().mockResolvedValue(true), noteProductUse: jest.fn().mockResolvedValue(true) }));
jest.mock('../../services/journeyTracking', () => ({}));
jest.mock('../../services/zomaAuthorizationAdmission', () => ({}));
jest.mock('../../services/zomaAdmission', () => ({
  zomaAdmissionEnabled: () => true, admitZomaSignup: jest.fn().mockResolvedValue('approved'),
  waitlistedResponse: { code: 'zoma_waitlisted' },
}));
jest.mock('../../services/zomaOpenWindow', () => ({ zomaDatabricksLaunchEnabled: () => false }));
jest.mock('../../middleware/auth', () => ({ authenticateToken: jest.fn() }));
jest.mock('../../middleware/rateLimiter', () => ({ rateLimiter: { check: () => ({ allowed: true }) } }));
jest.mock('../../services/evaluationPolicy', () => ({}));
jest.mock('../../services/mcpUsageEventsService', () => ({
  classifyMcpClient: jest.fn(() => 'web'), recordMcpOAuthStarted: jest.fn().mockResolvedValue(true),
}));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: {
  getClient: jest.fn(), savePendingAuthorization: jest.fn().mockResolvedValue(undefined),
} }));
jest.mock('../zomaDeviceFlow', () => ({ resumeInBrowser: jest.fn() }));
jest.mock('../zomaGoogleConnect', () => ({}));
jest.mock('../zomaLinkedInAdsConnect', () => ({}));
jest.mock('../zomaSetupLog', () => ({ logZomaSetup: jest.fn() }));
jest.mock('../zomaToolDefinitions', () => ({ linkedInAdsToolkitEnabled: () => true }));
jest.mock('../zomaBilling', () => ({ ZOMA_SITE_URL: 'https://zomamcp.com' }));
jest.mock('../zomaWeeklyReport', () => ({}));
jest.mock('../zomaReportSchedule', () => ({}));
jest.mock('bcryptjs', () => ({ hash: jest.fn().mockResolvedValue('test-password-hash') }));
jest.mock('uuid', () => ({ v4: () => 'eng3332-user' }));

// Runtime imports keep scoped tsc out of unrelated production service graphs.
// Registration, validation, signatures, URL construction and HTML rendering run.
const { register }: { register: RequestHandler } = require('../../controllers/auth');
const { setupMcpOAuth }: { setupMcpOAuth: (app: express.Express) => void } = require('../oauth/oauthRoutes');
const { createZomaRouter } = require('../../routes/zoma');
const { ZOMA_PLAN_START_PATH, ZOMA_PLAN_CALLBACK_PATH, ZOMA_START_PAGE_URL } = require('../zomaPlanStart');
const { userDb } = require('../../services/db');
const { admitZomaSignup } = require('../../services/zomaAdmission');
const { mcpOAuthService } = require('../oauth/oauthService');
const { resumeInBrowser } = require('../zomaDeviceFlow');
const { classifyMcpClient } = require('../../services/mcpUsageEventsService');

const API = 'https://api.agentweb.pro';
const NOW = Date.parse('2026-12-10T12:00:00Z');
const CLIENTS = [
  { name: 'mobile Safari', ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 Safari/604.1', width: 390, height: 844, mobile: '?1' },
  { name: 'desktop Chrome', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36', width: 1440, height: 900, mobile: '?0' },
];
type Client = typeof CLIENTS[number];
type Stack = Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: RequestHandler }> } }>;
function handler(stack: Stack, method: string, routePath: string): RequestHandler {
  const route = stack.find(layer => layer.route?.path === routePath && layer.route.methods[method])?.route;
  if (!route) throw new Error('Missing ' + method + ' ' + routePath);
  return route.stack[route.stack.length - 1].handle;
}
async function invoke(fn: RequestHandler, client: Client, query: Record<string, unknown> = {}, body: Record<string, unknown> = {}, cookie?: string) {
  const headers: Record<string, string | undefined> = {
    'user-agent': client.ua, 'sec-ch-ua-mobile': client.mobile, 'viewport-width': String(client.width), cookie,
  };
  const req = {
    method: fn === register ? 'POST' : 'GET',
    query: { ...query, viewportWidth: String(client.width), viewportHeight: String(client.height) },
    body: { ...body, client: client.name, viewport: { width: client.width, height: client.height } },
    headers, get: (key: string) => headers[key.toLowerCase()],
  } as unknown as Request;
  const res = {
    status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis(), redirect: jest.fn().mockReturnThis(),
    setHeader: jest.fn().mockReturnThis(), type: jest.fn().mockReturnThis(), send: jest.fn().mockReturnThis(),
  };
  await fn(req, res as unknown as Response, error => { throw error ?? new Error('Unexpected next()'); });
  return res;
}
function planDeps() {
  return {
    now: () => NOW, backendUrl: () => API, secret: () => 'eng3332-local-secret',
    ensureClient: jest.fn().mockResolvedValue(undefined), consumeAuthCode: jest.fn().mockResolvedValue({ userId: 'eng3332-user' }),
    principalAllowed: jest.fn().mockResolvedValue(true), getPlan: jest.fn().mockResolvedValue({ status: 'none', publish_enabled: false }),
    createCheckoutLink: jest.fn().mockResolvedValue(API + '/api/zoma/billing/checkout/cs_test'), recordFunnel: jest.fn().mockResolvedValue(true),
  };
}
const zomaStack = (deps = planDeps()): Stack => createZomaRouter(undefined, undefined, undefined, undefined, deps).stack;
const oauthApp = express();
setupMcpOAuth(oauthApp);
const authorize = handler(oauthApp._router.stack, 'get', '/oauth/authorize');
const validQuery = () => ({
  response_type: 'code', client_id: 'zoma-plan-start', redirect_uri: API + '/api/zoma/plan/callback',
  scope: 'mcp:tools', state: 'state +/&=mobile-or-desktop', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256',
  resource: API + '/api/meta-toolkit/mcp',
});
const savedEnv = { ...process.env };
beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  jest.spyOn(crypto, 'randomBytes').mockImplementation(((size: number) => Buffer.alloc(size, 0xab)) as typeof crypto.randomBytes);
  jest.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000003332');
  jest.spyOn(net.Socket.prototype, 'connect').mockImplementation(() => { throw new Error('Network forbidden'); });
  jest.spyOn(globalThis, 'fetch').mockImplementation(() => { throw new Error('Network forbidden'); });
  process.env.MCP_OAUTH_SKIP_CONSENT = 'false';
  process.env.CUSTOMER_FRONTEND_URL = 'https://app.agentweb.pro';
  process.env.AGENTWEB_META_PIXEL_ID = 'test';
  process.env.AGENTWEB_META_CAPI_ACCESS_TOKEN = 'test';
  mcpOAuthService.getClient.mockResolvedValue({ clientId: 'zoma-plan-start', clientName: 'Zoma (start your plan)', redirectUris: [validQuery().redirect_uri] });
  userDb.getUserByEmail.mockResolvedValue(null);
  userDb.createUser.mockResolvedValue({ userId: 'eng3332-user' });
  admitZomaSignup.mockResolvedValue('approved');
});
afterEach(() => {
  try {
    // Even a caller that catches the boundary error must fail the no-network contract.
    expect(net.Socket.prototype.connect).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  } finally {
    jest.restoreAllMocks();
    jest.useRealTimers();
    process.env = { ...savedEnv };
  }
});

const setupPaths = Object.entries(links).filter(([key]) => key.endsWith('_PATH')) as Array<[string, string]>;
describe('ENG-3332 backend landing/setup navigation', () => {
  it.each(setupPaths)('%s resolves with the correct HTTP method', (_name, routePath) => {
    expect(routePath).toMatch(/^\/api\/zoma\//);
    expect(() => handler(zomaStack(), routePath.endsWith('/select') ? 'post' : 'get', routePath.replace('/api/zoma', ''))).not.toThrow();
  });
  it('website plan CTA and callback resolve under the application mounts', () => {
    expect(() => handler(zomaStack(), 'get', ZOMA_PLAN_START_PATH.replace('/api/zoma', ''))).not.toThrow();
    expect(() => handler(zomaStack(), 'get', ZOMA_PLAN_CALLBACK_PATH.replace('/api/zoma', ''))).not.toThrow();
    expect(ZOMA_START_PAGE_URL).toBe('https://zomamcp.com/start');
    // Billing I/O is mocked, so independently pin its real website constant too.
    expect(readFileSync(path.resolve(__dirname, '../zomaBilling.ts'), 'utf8'))
      .toMatch(/export const ZOMA_SITE_URL = 'https:\/\/zomamcp\.com';/);
    const source = readFileSync(path.resolve(__dirname, '../../app.ts'), 'utf8');
    expect(source).toMatch(/app\.use\(["']\/api\/zoma["'],\s*zomaRoutes\)/);
    expect(source).toMatch(/app\.use\(["']\/api\/auth["'],\s*authRoutes\)/);
    expect(readFileSync(path.resolve(__dirname, '../../routes/auth.ts'), 'utf8'))
      .toMatch(/router\.post\('\/register',\s*authRateLimiter,\s*authController\.register\)/);
  });
  it.each(CLIENTS)('activation form resolves and includes viewport metadata: $name', async client => {
    const res = await invoke(handler(zomaStack(), 'get', '/activate'), client);
    expect(res.status).toHaveBeenCalledWith(200);
    const html: string = res.send.mock.calls[0][0];
    expect(html).toContain('name="viewport" content="width=device-width,initial-scale=1"');
    const forms = [...html.matchAll(/<form method="([^"]+)" action="([^"]+)"/g)];
    expect(forms).toHaveLength(1);
    for (const [, method, target] of forms) {
      const url = new URL(target, API + '/api/zoma/activate');
      expect(url.origin).toBe(API);
      expect(() => handler(zomaStack(), method, url.pathname.replace('/api/zoma', ''))).not.toThrow();
    }
  });
  it.each(CLIENTS)('setup CTA URLs are escaped and match registered routes or expected external URLs: $name', async client => {
    resumeInBrowser.mockResolvedValue({ kind: 'pick_account', action: links.ZOMA_META_SELECT_PATH, token: 'signed&token',
      accounts: [{ account_id: '1', name: 'Example', currency: 'USD', account_status: 1 }] });
    const picker = await invoke(handler(zomaStack(), 'get', '/continue'), client, { t: 'signed&token' });
    expect(picker.send.mock.calls[0][0]).toContain('method="post" action="/api/zoma/meta/select"');
    expect(picker.send.mock.calls[0][0]).toContain('value="signed&amp;token"');
    resumeInBrowser.mockResolvedValue({ kind: 'page', status: 400, title: 'Retry', message: 'Try again.',
      retryUrl: API + '/api/zoma/activate?user_code=ABCD-1234&ref=site', steps: ['Open https://business.facebook.com/settings/.'] });
    const retry = await invoke(handler(zomaStack(), 'get', '/continue'), client, { t: 'expired' });
    const targets = [...String(retry.send.mock.calls[0][0]).matchAll(/href="([^"]+)"/g)].map(m => m[1].replace(/&amp;/g, '&'));
    expect(targets).toEqual(['https://business.facebook.com/settings/', API + '/api/zoma/activate?user_code=ABCD-1234&ref=site']);
    for (const target of targets.filter(link => link.startsWith(API))) {
      expect(() => handler(zomaStack(), 'get', new URL(target).pathname.replace('/api/zoma', ''))).not.toThrow();
    }
  });
});

describe.each(CLIENTS)('ENG-3332 signup and redirects: $name', client => {
  it('website start -> consent -> signup preserves PKCE, state and signed Zoma intent', async () => {
    const start = await invoke(handler(zomaStack(), 'get', '/plan/start'), client, { redirect_uri: 'https://evil.test' });
    expect(start.redirect.mock.calls[0][0]).toBe(302);
    const destination = new URL(start.redirect.mock.calls[0][1]);
    expect(destination.origin + destination.pathname).toBe(API + '/oauth/authorize');
    expect(destination.searchParams.get('redirect_uri')).toBe(validQuery().redirect_uri);
    const consent = await invoke(authorize, client, Object.fromEntries(destination.searchParams));
    const url = new URL(consent.redirect.mock.calls[0][1]);
    expect(url.origin + url.pathname).toBe('https://app.agentweb.pro/oauth/authorize');
    expect(classifyMcpClient).toHaveBeenCalledWith({
      clientName: 'Zoma (start your plan)', userAgent: client.ua, redirectUri: validQuery().redirect_uri,
    });
    for (const key of ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope']) {
      expect(url.searchParams.get(key)).toBe(destination.searchParams.get(key));
    }
    const signupIntent = url.searchParams.get('mcp_signup_intent');
    expect(hasValidZomaSignupIntent(signupIntent)).toBe(true);
    const signup = await invoke(register, client, {}, { email: 'New.User@gmail.com', password: 'ValidPass123!', signupSource: 'mcp', signupIntent });
    expect(signup.status).toHaveBeenCalledWith(201);
    expect(signup.json.mock.calls[0][0]).toMatchObject({ token: expect.any(String), user: { email: 'new.user@gmail.com' } });
    expect(admitZomaSignup).toHaveBeenCalledWith('new.user@gmail.com');
    expect(userDb.createUser).toHaveBeenCalledTimes(1);
    expect(signup.redirect).not.toHaveBeenCalled();
  });
  it.each([
    ['missing email', { email: '' }, 'Email and password are required'],
    ['missing password', { password: '' }, 'Email and password are required'],
    ['11-character password', { password: '12345678901' }, 'Password must be at least 12 characters long'],
    ['personal email without intent', { signupIntent: undefined }, 'Please use a company email address to sign up.'],
  ])('rejects %s before account creation', async (_label, override, message) => {
    const res = await invoke(register, client, {}, { email: 'user@gmail.com', password: 'ValidPass123!', signupSource: 'mcp', signupIntent: mintZomaSignupIntent(), ...override as object });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ message }));
    expect(userDb.createUser).not.toHaveBeenCalled();
    expect(admitZomaSignup).not.toHaveBeenCalled();
  });
  it.each(['tampered', 'expired'])('rejects %s signup intent without writes', async mode => {
    let signupIntent = mintZomaSignupIntent();
    if (mode === 'tampered') signupIntent += 'x';
    else jest.setSystemTime(NOW + 3600_000);
    const res = await invoke(register, client, {}, { email: 'user@company.test', password: 'ValidPass123!', signupIntent });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'invalid_signup_intent' }));
    expect(userDb.createUser).not.toHaveBeenCalled();
  });
  it('waitlisted signup creates neither an account nor a success redirect', async () => {
    admitZomaSignup.mockResolvedValue('waitlisted');
    const res = await invoke(register, client, {}, { email: 'user@gmail.com', password: 'ValidPass123!', signupIntent: mintZomaSignupIntent() });
    expect(res.status).toHaveBeenCalledWith(202);
    expect(userDb.createUser).not.toHaveBeenCalled();
    expect(res.redirect).not.toHaveBeenCalled();
  });
  it('duplicate signup is refused before admission or a second account write', async () => {
    userDb.getUserByEmail.mockResolvedValue({ userId: 'existing-user' });
    const res = await invoke(register, client, {}, { email: 'user@gmail.com', password: 'ValidPass123!', signupIntent: mintZomaSignupIntent() });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ message: 'User already exists' });
    expect(admitZomaSignup).not.toHaveBeenCalled();
    expect(userDb.createUser).not.toHaveBeenCalled();
  });
  it('round-trips encoded state and falls back only to the registered redirect', async () => {
    const query: Record<string, unknown> = validQuery();
    delete query.redirect_uri;
    const res = await invoke(authorize, client, query);
    const url = new URL(res.redirect.mock.calls[0][1]);
    expect(url.searchParams.get('state')).toBe(validQuery().state);
    expect(url.searchParams.get('redirect_uri')).toBe(validQuery().redirect_uri);
    expect(url.searchParams.has('viewportWidth')).toBe(false);
  });
  it.each([
    ['external redirect', { redirect_uri: 'https://evil.test/steal' }],
    ['protocol-relative redirect', { redirect_uri: '//evil.test/steal' }],
    ['duplicate redirect', { redirect_uri: [validQuery().redirect_uri, 'https://evil.test'] }],
    ['object state', { state: { nested: 'bad' } }],
    ['missing PKCE', { code_challenge: undefined }],
  ])('refuses %s without redirecting', async (_label, override) => {
    const res = await invoke(authorize, client, { ...validQuery(), ...override as object });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.redirect).not.toHaveBeenCalled();
  });
  it('callback redirects only to server checkout and consumes the browser cookie', async () => {
    const deps = planDeps();
    const state = String(NOW / 1000) + '.' + 'a'.repeat(32);
    const res = await invoke(handler(zomaStack(deps), 'get', '/plan/callback'), client,
      { code: 'auth-code', state, redirect_uri: 'https://evil.test' }, {}, 'zoma_plan_state=' + state);
    expect(res.redirect).toHaveBeenCalledWith(302, API + '/api/zoma/billing/checkout/cs_test');
    expect(deps.consumeAuthCode).toHaveBeenCalledWith('auth-code', validQuery().redirect_uri, expect.any(String));
    expect(res.setHeader).toHaveBeenCalledWith('Set-Cookie', expect.stringContaining('Max-Age=0; HttpOnly; SameSite=Lax; Secure'));
    expect(() => handler(zomaStack(), 'get', '/billing/checkout/:id')).not.toThrow();
  });
  it('callback from another browser refuses checkout and links to the expected website retry page', async () => {
    const deps = planDeps();
    const res = await invoke(handler(zomaStack(deps), 'get', '/plan/callback'), client,
      { code: 'auth-code', state: String(NOW / 1000) + '.' + 'a'.repeat(32) });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.send.mock.calls[0][0]).toContain('href="https://zomamcp.com/start"');
    expect(deps.consumeAuthCode).not.toHaveBeenCalled();
    expect(deps.createCheckoutLink).not.toHaveBeenCalled();
    expect(res.redirect).not.toHaveBeenCalled();
  });
  it.each(['cancelled', 'expired'])('%s callback never consumes a code or creates checkout', async mode => {
    const deps = planDeps();
    const state = String(NOW / 1000 - (mode === 'expired' ? 901 : 0)) + '.' + 'a'.repeat(32);
    const res = await invoke(handler(zomaStack(deps), 'get', '/plan/callback'), client,
      { code: 'auth-code', state, ...(mode === 'cancelled' ? { error: 'access_denied' } : {}) }, {}, 'zoma_plan_state=' + state);
    expect(res.status).toHaveBeenCalledWith(mode === 'expired' ? 400 : 200);
    expect(res.send.mock.calls[0][0]).toContain('href="https://zomamcp.com/start"');
    expect(deps.consumeAuthCode).not.toHaveBeenCalled();
    expect(deps.createCheckoutLink).not.toHaveBeenCalled();
    expect(res.redirect).not.toHaveBeenCalled();
  });
});
