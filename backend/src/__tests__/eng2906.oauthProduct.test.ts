// ENG-2781: Databricks exemption is behind the launch flag; these suites test it ON, window closed.
process.env.ZOMA_DATABRICKS_LAUNCH_ENABLED = 'true';
process.env.ZOMA_OPEN_TESTER_UNTIL = '2000-01-01T00:00:00Z';
/**
 * ENG-2906 PR1 — OAuth product capture end to end through the routes:
 *   RFC 8707 `resource` (+ optional `ref`) on /oauth/authorize -> pending row keyed by the PKCE
 *   challenge (the portal consent form does not round-trip extra params) -> auth code ->
 *   token -> usage events + journey. Unknown is allowed and NEVER rejects authorization.
 */
const mockZomaAuthorizationAdmission = jest.fn().mockResolvedValue('approved');
jest.mock('../services/zomaAuthorizationAdmission', () => ({ admitZomaAuthorizationSignup: (...a: unknown[]) => mockZomaAuthorizationAdmission(...a) }));
const mockSvc = {
  getClient: jest.fn(),
  createAuthorizationCode: jest.fn(),
  consumeAuthorizationCode: jest.fn(),
  createTokenPair: jest.fn(),
  refreshTokens: jest.fn(),
  validateClientSecret: jest.fn(),
  savePendingAuthorization: jest.fn(),
  takePendingAuthorization: jest.fn(),
};
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: mockSvc }));

const mockStarted = jest.fn().mockResolvedValue(true);
const mockAuthorized = jest.fn().mockResolvedValue(true);
const mockIssued = jest.fn().mockResolvedValue(true);
jest.mock('../services/mcpUsageEventsService', () => ({
  classifyMcpClient: () => 'claude_code',
  recordMcpOAuthStarted: (...a: any[]) => mockStarted(...a),
  recordMcpOAuthAuthorized: (...a: any[]) => mockAuthorized(...a),
  recordMcpOAuthTokenIssued: (...a: any[]) => mockIssued(...a),
}));

const mockConnection = jest.fn().mockResolvedValue(undefined);
jest.mock('../services/signupAttributionService', () => ({ recordSignupConnection: (...a: any[]) => mockConnection(...a), recordSignupMilestone: jest.fn() }));

const mockJourney = { trackJourney: jest.fn().mockResolvedValue(undefined), identifyJourney: jest.fn().mockResolvedValue(undefined) };
jest.mock('../services/journeyTracking', () => mockJourney);

const mockAttr = {
  recordSignupAttribution: jest.fn().mockResolvedValue(true),
  touchProduct: jest.fn().mockResolvedValue('touched'),
  advanceZomaStage: jest.fn().mockResolvedValue(true),
  markZomaMilestone: jest.fn().mockResolvedValue(true),
};
jest.mock('../services/journeyAttribution', () => ({
  ...jest.requireActual('../services/journeyAttribution'),
  journeyAttribution: mockAttr,
}));

// ENG-3389: the consent decision reads the Zoma device named by `state` for its ref and choice.
const mockGetDevice = jest.fn();
jest.mock('../mcp/zomaDeviceStore', () => ({
  DynamoZomaDeviceStore: jest.fn().mockImplementation(() => ({ getDevice: (...a: unknown[]) => mockGetDevice(...a) })),
}));

jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'user-9', email: 'o@acme.com', isAdmin: false };
    next();
  },
  getUserFromToken: (...a: any[]) => mockGetUserFromToken(...a),
}));
const mockGetUserFromToken = jest.fn();

import { zomaConnectionId } from '../services/zomaConnectionId';
import { signupIntentAdVisitId, signupIntentAiSource, signupIntentChoice } from '../services/zomaSignupIntent';
import express from 'express';
import request from 'supertest';
import { setupMcpOAuth } from '../mcp/oauth/oauthRoutes';
import { buildMcpAuthChallenge } from '../mcp/oauth/authChallenge';
import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  extractWWWAuthenticateParams,
  selectResourceURL,
} from '@modelcontextprotocol/sdk/client/auth.js';

const BASE = 'https://api.agentweb.pro';
function app() {
  const a = express();
  a.use(express.json());
  a.use(express.urlencoded({ extended: true }));
  setupMcpOAuth(a);
  return a;
}
const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  jest.clearAllMocks();
  mockZomaAuthorizationAdmission.mockResolvedValue('approved');
  process.env.BACKEND_URL = BASE;
  mockSvc.getClient.mockResolvedValue({ clientId: 'c1', clientName: 'Claude Code', redirectUris: ['http://localhost:9/cb'], tokenEndpointAuthMethod: 'none' });
  mockSvc.savePendingAuthorization.mockResolvedValue(undefined);
  mockSvc.takePendingAuthorization.mockResolvedValue(null);
  mockSvc.createAuthorizationCode.mockResolvedValue({ code: 'code-1' });
  mockSvc.createTokenPair.mockResolvedValue({ accessToken: 'a', refreshToken: 'r', tokenType: 'Bearer', expiresIn: 3600, scope: 'mcp:tools' });
  mockGetUserFromToken.mockResolvedValue({});
  delete process.env.MCP_OAUTH_SKIP_CONSENT;
});

const authorize = (extra: Record<string, string>) =>
  request(app())
    .get('/oauth/authorize')
    .query({ response_type: 'code', client_id: 'c1', redirect_uri: 'http://localhost:9/cb', code_challenge: 'ch', code_challenge_method: 'S256', ...extra });

describe('GET /oauth/authorize product capture', () => {
  it('carries a shape-checked optional C-suite code only into Zoma consent', async () => {
    const aim_code = 'aim1.w.0123456789abcdef.123.0123456789abcdef01234567';
    const res = await authorize({ resource: `${BASE}/api/meta-toolkit/mcp`, aim_code });
    expect(new URL(res.headers.location).searchParams.get('aim_code')).toBe(aim_code);
    const invalid = await authorize({ resource: `${BASE}/api/meta-toolkit/mcp`, aim_code: 'private@example.test' });
    expect(new URL(invalid.headers.location).searchParams.has('aim_code')).toBe(false);
  });
  it('adds a signed signup intent only to Zoma consent redirects', async () => {
    const { isZomaSignup } = require('../services/zomaSignupIntent');
    const zomaRequests: Record<string, string>[] = [{ resource: `${BASE}/api/meta-toolkit/mcp` }, { client_id: 'zoma-device-setup' }];
    for (const extra of zomaRequests) {
      const res = await authorize(extra);
      expect(res.status).toBe(302);
      const signupIntent = new URL(res.headers.location).searchParams.get('mcp_signup_intent');
      expect(isZomaSignup({ signupIntent })).toBe(true);
    }
    const emma = await authorize({ resource: `${BASE}/mcp` });
    expect(new URL(emma.headers.location).searchParams.has('mcp_signup_intent')).toBe(false);
  });
  it('persists zoma + ref for the Meta Toolkit resource, keyed by client and PKCE challenge', async () => {
    const res = await authorize({ resource: `${BASE}/api/meta-toolkit/mcp`, ref: 'hn_launch' });
    expect(res.status).toBe(302);
    expect(mockSvc.savePendingAuthorization).toHaveBeenCalledWith('c1', 'ch', { product: 'zoma', confidence: 'explicit', ref: 'hn_launch' });
    await flush();
    expect(mockStarted.mock.calls[0][0]).toMatchObject({ product: 'zoma' });
  });

  it('maps /mcp to emma_mcp and reads ref from the resource query', async () => {
    await authorize({ resource: `${BASE}/mcp?ref=docs` });
    expect(mockSvc.savePendingAuthorization).toHaveBeenCalledWith('c1', 'ch', { product: 'emma_mcp', confidence: 'explicit', ref: 'docs' });
  });

  it('never rejects for an unknown resource or an invalid ref, and stores nothing to remember', async () => {
    const res = await authorize({ resource: 'https://elsewhere.example/x', ref: 'NOT VALID' });
    expect(res.status).toBe(302);
    expect(mockSvc.savePendingAuthorization).not.toHaveBeenCalled();
    await flush();
    expect(mockStarted.mock.calls[0][0]).toMatchObject({ product: 'unknown' });
  });

  it('a failing pending write never blocks authorization', async () => {
    mockSvc.savePendingAuthorization.mockRejectedValue(new Error('dynamo down'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await authorize({ resource: `${BASE}/mcp` });
    expect(res.status).toBe(302);
  });
});

describe('POST /oauth/authorize/decision product propagation', () => {
  const decide = () =>
    request(app())
      .post('/oauth/authorize/decision')
      .type('form')
      .send({ client_id: 'c1', redirect_uri: 'http://localhost:9/cb', code_challenge: 'ch', code_challenge_method: 'S256', approved: 'true' });

  it('blocks a new Zoma account at consent but never consults capacity for Emma', async () => {
    mockZomaAuthorizationAdmission.mockResolvedValue('waitlisted');
    mockSvc.takePendingAuthorization.mockResolvedValue({ product: 'zoma', confidence: 'explicit' });
    expect((await decide()).status).toBe(202);
    expect(mockSvc.createAuthorizationCode).not.toHaveBeenCalled();
    mockZomaAuthorizationAdmission.mockClear();
    mockSvc.takePendingAuthorization.mockResolvedValue({ product: 'emma_mcp', confidence: 'explicit' });
    expect((await decide()).status).toBe(302);
    expect(mockZomaAuthorizationAdmission).not.toHaveBeenCalled();
  });
  it('puts the pending product + ref on the auth code and attributes a consent-page OAuth signup', async () => {
    mockSvc.takePendingAuthorization.mockResolvedValue({ product: 'zoma', confidence: 'explicit', ref: 'hn_launch' });
    const res = await decide();
    expect(res.status).toBe(302);
    expect(mockSvc.takePendingAuthorization).toHaveBeenCalledWith('c1', 'ch', true);
    expect(mockSvc.createAuthorizationCode.mock.calls[0][0]).toMatchObject({ product: 'zoma', attributionConfidence: 'explicit', ref: 'hn_launch' });
    await flush();
    expect(mockAuthorized.mock.calls[0][0]).toMatchObject({ product: 'zoma' });
    expect(mockAttr.recordSignupAttribution).toHaveBeenCalledWith(
      'user-9',
      { product: 'zoma', path: 'oauth_direct', client: 'claude_code', ref: 'hn_launch', confidence: 'explicit' },
      // Only a row register stamped signupSource "mcp" qualifies — never account age.
      { requireSignupSource: 'mcp' },
    );
  });

  it('infers zoma for the first-party Zoma device client and records a zoma_device signup', async () => {
    mockSvc.getClient.mockResolvedValue({ clientId: 'zoma-device-setup', clientName: 'Zoma (agent setup)', redirectUris: ['http://localhost:9/cb'], tokenEndpointAuthMethod: 'none' });
    await request(app())
      .post('/oauth/authorize/decision')
      .type('form')
      .send({ client_id: 'zoma-device-setup', redirect_uri: 'http://localhost:9/cb', code_challenge: 'ch', approved: 'true' });
    expect(mockSvc.createAuthorizationCode.mock.calls[0][0]).toMatchObject({ product: 'zoma', attributionConfidence: 'inferred' });
    await flush();
    expect(mockAttr.recordSignupAttribution.mock.calls[0][1]).toMatchObject({ product: 'zoma', path: 'zoma_device', client: 'zoma_device' });
  });

  describe('ENG-3389 device choice on the first signup write', () => {
    const deviceId = 'b'.repeat(64);
    const verifier = 'device-verifier';
    const challenge = require('crypto').createHash('sha256').update(verifier).digest('base64url');
    const decideDevice = (body: Record<string, string>) => {
      mockSvc.getClient.mockResolvedValue({ clientId: 'zoma-device-setup', clientName: 'Zoma (agent setup)', redirectUris: ['http://localhost:9/cb'], tokenEndpointAuthMethod: 'none' });
      return request(app())
        .post('/oauth/authorize/decision')
        .type('form')
        .send({ client_id: 'zoma-device-setup', redirect_uri: 'http://localhost:9/cb', approved: 'true', ...body });
    };

    it('writes the device ref and choice with the consent signup when state and PKCE challenge match the device', async () => {
      mockGetDevice.mockResolvedValue({ deviceId, pkceVerifier: verifier, ref: 'hn_launch', chose: 'user_named' });
      const res = await decideDevice({ state: deviceId, code_challenge: challenge });
      expect(res.status).toBe(302);
      await flush();
      expect(mockGetDevice).toHaveBeenCalledWith(deviceId);
      expect(mockAttr.recordSignupAttribution).toHaveBeenCalledWith(
        'user-9',
        { product: 'zoma', path: 'zoma_device', client: 'zoma_device', ref: 'hn_launch', choice: 'user_named', confidence: 'inferred' },
        { requireSignupSource: 'mcp' },
      );
    });

    it('writes the signup without a choice when the PKCE challenge is not that device\'s', async () => {
      mockGetDevice.mockResolvedValue({ deviceId, pkceVerifier: verifier, ref: 'hn_launch', chose: 'user_named' });
      await decideDevice({ state: deviceId, code_challenge: 'someone-elses-challenge' });
      await flush();
      const written = mockAttr.recordSignupAttribution.mock.calls[0][1];
      expect(written).toMatchObject({ product: 'zoma', path: 'zoma_device', client: 'zoma_device' });
      expect(written.choice).toBeUndefined();
      expect(written.ref).toBeUndefined();
    });

    it('still writes the signup when the device read fails', async () => {
      mockGetDevice.mockRejectedValue(new Error('dynamo down'));
      const res = await decideDevice({ state: deviceId, code_challenge: challenge });
      expect(res.status).toBe(302);
      await flush();
      await flush();
      const written = mockAttr.recordSignupAttribution.mock.calls[0][1];
      expect(written).toMatchObject({ product: 'zoma', path: 'zoma_device', client: 'zoma_device' });
      expect(written.choice).toBeUndefined();
    });

    it('never reads a device for another client, even with a device-shaped state', async () => {
      await request(app())
        .post('/oauth/authorize/decision')
        .type('form')
        .send({ client_id: 'c1', redirect_uri: 'http://localhost:9/cb', approved: 'true', state: deviceId, code_challenge: challenge });
      await flush();
      expect(mockGetDevice).not.toHaveBeenCalled();
      expect(mockAttr.recordSignupAttribution.mock.calls[0][1].choice).toBeUndefined();
    });
  });

  it('the website plan-start client is not counted as an MCP authorization and records a zoma_web_plan signup', async () => {
    mockSvc.getClient.mockResolvedValue({ clientId: 'zoma-plan-start', clientName: 'Zoma (start your plan)', redirectUris: ['http://localhost:9/cb'], tokenEndpointAuthMethod: 'none' });
    mockSvc.takePendingAuthorization.mockResolvedValue({ product: 'zoma', confidence: 'explicit' });
    const res = await request(app())
      .post('/oauth/authorize/decision')
      .type('form')
      .send({ client_id: 'zoma-plan-start', redirect_uri: 'http://localhost:9/cb', code_challenge: 'ch', approved: 'true' });
    expect(res.status).toBe(302);
    await flush();
    expect(mockAuthorized).not.toHaveBeenCalled();
    expect(mockAttr.recordSignupAttribution.mock.calls[0][1]).toMatchObject({ product: 'zoma', path: 'zoma_web_plan', client: 'zoma_web_plan' });
  });

  it('unknown product still issues a code (attribution is never an authorization restriction)', async () => {
    mockSvc.takePendingAuthorization.mockRejectedValue(new Error('dynamo down'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await decide();
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('code=code-1');
    expect(mockSvc.createAuthorizationCode.mock.calls[0][0]).toMatchObject({ product: 'unknown', attributionConfidence: 'unknown' });
  });
});

describe('GET /oauth/authorize skip-consent fast path', () => {
  it('attributes the consent-page signup with product + ref exactly like the decision path', async () => {
    process.env.MCP_OAUTH_SKIP_CONSENT = 'true';
    mockGetUserFromToken.mockResolvedValue({ user: { userId: 'user-5' } });
    const res = await authorize({ resource: `${BASE}/api/meta-toolkit/mcp?ref=hn_launch` });
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('code=code-1');
    expect(mockSvc.createAuthorizationCode.mock.calls[0][0]).toMatchObject({ userId: 'user-5', product: 'zoma', attributionConfidence: 'explicit', ref: 'hn_launch' });
    await flush();
    expect(mockAttr.recordSignupAttribution).toHaveBeenCalledWith(
      'user-5',
      { product: 'zoma', path: 'oauth_direct', client: 'claude_code', ref: 'hn_launch', confidence: 'explicit' },
      { requireSignupSource: 'mcp' },
    );
  });

  it('falls through to the consent page (no attribution) without an authenticated user', async () => {
    process.env.MCP_OAUTH_SKIP_CONSENT = 'true';
    const res = await authorize({ resource: `${BASE}/mcp` });
    expect(res.headers.location).toContain('/oauth/authorize');
    await flush();
    expect(mockAttr.recordSignupAttribution).not.toHaveBeenCalled();
  });
});

describe('ENG-2781 Databricks-origin OAuth clients and the Zoma seat cap', () => {
  const DATABRICKS_REDIRECT = 'https://dbc-519ea225-682e.cloud.databricks.com/login/oauth/http.html';
  const LOCAL_REDIRECT = 'http://localhost:9/cb';
  const databricksClient = (over: Record<string, unknown> = {}) => ({
    clientId: 'c1', clientName: 'Databricks', redirectUris: [DATABRICKS_REDIRECT], tokenEndpointAuthMethod: 'none', ...over,
  });
  // Seats are full: authorization only passes for a Databricks origin.
  const capFull = (_userId: string, origin?: { databricks?: boolean }) => Promise.resolve(origin?.databricks ? 'approved' : 'waitlisted');
  const decide = (redirectUri = LOCAL_REDIRECT) =>
    request(app())
      .post('/oauth/authorize/decision')
      .type('form')
      .send({ client_id: 'c1', redirect_uri: redirectUri, code_challenge: 'ch', code_challenge_method: 'S256', approved: 'true' });
  const intentFrom = (res: request.Response) => new URL(res.headers.location).searchParams.get('mcp_signup_intent');
  const zoma = { resource: `${BASE}/api/meta-toolkit/mcp` };

  beforeEach(() => {
    mockZomaAuthorizationAdmission.mockImplementation(capFull);
    mockSvc.takePendingAuthorization.mockResolvedValue({ product: 'zoma', confidence: 'explicit' });
    process.env.ZOMA_WAITLIST_ENABLED = 'true';
  });
  afterEach(() => { delete process.env.ZOMA_WAITLIST_ENABLED; });

  describe('authorization', () => {
    it('admits a Databricks client past the full cap, and says so to the admission service', async () => {
      mockSvc.getClient.mockResolvedValue(databricksClient());
      const res = await decide(DATABRICKS_REDIRECT);
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('code=code-1');
      expect(mockZomaAuthorizationAdmission).toHaveBeenCalledWith('user-9', { databricks: true, clientId: 'c1' });
    });

    it('production today (launch flag off): a Databricks client gets the unchanged one-argument admission call', async () => {
      delete process.env.ZOMA_DATABRICKS_LAUNCH_ENABLED;
      try {
        mockSvc.getClient.mockResolvedValue(databricksClient());
        const res = await decide(DATABRICKS_REDIRECT);
        expect(res.status).toBe(202);
        expect(mockZomaAuthorizationAdmission.mock.calls).toEqual([['user-9']]);
      } finally { process.env.ZOMA_DATABRICKS_LAUNCH_ENABLED = 'true'; }
    });

    it('still waitlists a client that is not Databricks-origin, with the admission call unchanged', async () => {
      const res = await decide();
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ code: 'waitlisted' });
      expect(mockSvc.createAuthorizationCode).not.toHaveBeenCalled();
      expect(mockZomaAuthorizationAdmission.mock.calls).toEqual([['user-9']]);
    });

    it('a client that only calls itself Databricks is still waitlisted: the registered redirect URI decides', async () => {
      mockSvc.getClient.mockResolvedValue({ ...databricksClient(), redirectUris: [LOCAL_REDIRECT] });
      const res = await decide();
      expect(res.status).toBe(202);
      expect(mockSvc.createAuthorizationCode).not.toHaveBeenCalled();
      expect(mockZomaAuthorizationAdmission.mock.calls).toEqual([['user-9']]);
    });

    it.each([
      'https://databricks.com.evil.example/login/oauth/http.html',
      'https://evildatabricks.com/login/oauth/http.html',
      'https://example.com/callback?next=https://x.cloud.databricks.com/',
    ])('a lookalike redirect %s is still waitlisted', async (uri) => {
      mockSvc.getClient.mockResolvedValue({ ...databricksClient({ clientName: 'Claude' }), redirectUris: [uri] });
      expect((await decide(uri)).status).toBe(202);
      expect(mockZomaAuthorizationAdmission.mock.calls).toEqual([['user-9']]);
    });

    it("mirrors the gateway's Databricks test: a client with any Databricks redirect URI is Databricks-origin", async () => {
      mockSvc.getClient.mockResolvedValue({ ...databricksClient({ clientName: 'Claude' }), redirectUris: [LOCAL_REDIRECT, DATABRICKS_REDIRECT] });
      expect((await decide(LOCAL_REDIRECT)).status).toBe(302);
      expect(mockZomaAuthorizationAdmission).toHaveBeenCalledWith('user-9', { databricks: true, clientId: 'c1' });
    });

    it('never consults capacity for Emma, Databricks client or not', async () => {
      mockSvc.getClient.mockResolvedValue(databricksClient());
      mockSvc.takePendingAuthorization.mockResolvedValue({ product: 'emma_mcp', confidence: 'explicit' });
      expect((await decide(DATABRICKS_REDIRECT)).status).toBe(302);
      expect(mockZomaAuthorizationAdmission).not.toHaveBeenCalled();
    });

    it('applies on the skip-consent fast path too', async () => {
      process.env.MCP_OAUTH_SKIP_CONSENT = 'true';
      mockGetUserFromToken.mockResolvedValue({ user: { userId: 'user-5' } });
      mockSvc.getClient.mockResolvedValue(databricksClient());
      const ok = await request(app())
        .get('/oauth/authorize')
        .query({ response_type: 'code', client_id: 'c1', redirect_uri: DATABRICKS_REDIRECT, code_challenge: 'ch', code_challenge_method: 'S256', ...zoma });
      expect(ok.status).toBe(302);
      expect(ok.headers.location).toContain('code=code-1');
      expect(mockZomaAuthorizationAdmission).toHaveBeenCalledWith('user-5', { databricks: true, clientId: 'c1' });

      mockZomaAuthorizationAdmission.mockClear();
      mockSvc.getClient.mockResolvedValue({ ...databricksClient(), redirectUris: [LOCAL_REDIRECT] });
      const waitlisted = await authorize(zoma);
      expect(waitlisted.status).toBe(202);
      expect(mockZomaAuthorizationAdmission.mock.calls).toEqual([['user-5']]);
    });

    it('a gate that is off is decided by the admission service as before: nothing Databricks-specific leaks', async () => {
      delete process.env.ZOMA_WAITLIST_ENABLED;
      mockZomaAuthorizationAdmission.mockResolvedValue('approved');
      expect((await decide()).status).toBe(302);
      expect(mockZomaAuthorizationAdmission.mock.calls).toEqual([['user-9']]);
    });

    it('a gate that is off treats a Databricks-redirect client exactly as main does: ordinary intent, one-argument admission call', async () => {
      delete process.env.ZOMA_WAITLIST_ENABLED;
      mockZomaAuthorizationAdmission.mockResolvedValue('approved');
      mockSvc.getClient.mockResolvedValue(databricksClient());
      const { isDatabricksSignupIntent } = require('../services/zomaSignupIntent');
      const consent = await authorize({ ...zoma, redirect_uri: DATABRICKS_REDIRECT });
      const intent = new URL(consent.headers.location).searchParams.get('mcp_signup_intent');
      expect(isDatabricksSignupIntent(intent)).toBe(false);
      expect(intent!.split('.')).toHaveLength(2);
      const res = await decide(DATABRICKS_REDIRECT);
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain('code=code-1');
      expect(mockZomaAuthorizationAdmission.mock.calls).toEqual([['user-9']]);
    });

    it('a refusal for a Databricks client (an admin Reject surfaces as a non-approved decision) is a waitlist response, with no code issued', async () => {
      mockZomaAuthorizationAdmission.mockResolvedValue('rejected');
      mockSvc.getClient.mockResolvedValue(databricksClient());
      const res = await decide(DATABRICKS_REDIRECT);
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ code: 'waitlisted' });
      expect(mockSvc.createAuthorizationCode).not.toHaveBeenCalled();
    });
  });

  describe('signup intent minted for the consent page', () => {
    const { isZomaSignup, isDatabricksSignupIntent } = require('../services/zomaSignupIntent');

    it('marks the intent Databricks-origin for a Databricks client while the gate is on', async () => {
      mockSvc.getClient.mockResolvedValue(databricksClient());
      const intent = intentFrom(await authorize({ ...zoma, redirect_uri: DATABRICKS_REDIRECT }));
      expect(isZomaSignup({ signupIntent: intent })).toBe(true);
      expect(isDatabricksSignupIntent(intent)).toBe(true);
    });

    it('production today (launch flag off): a Databricks client gets the ordinary intent', async () => {
      delete process.env.ZOMA_DATABRICKS_LAUNCH_ENABLED;
      try {
        mockSvc.getClient.mockResolvedValue(databricksClient());
        const intent = intentFrom(await authorize({ ...zoma, redirect_uri: DATABRICKS_REDIRECT }));
        expect(isZomaSignup({ signupIntent: intent })).toBe(true);
        expect(isDatabricksSignupIntent(intent)).toBe(false);
        expect(intent!.split('.')).toHaveLength(2);
      } finally { process.env.ZOMA_DATABRICKS_LAUNCH_ENABLED = 'true'; }
    });

    it('mints the ordinary intent for any other client', async () => {
      const intent = intentFrom(await authorize(zoma));
      expect(isZomaSignup({ signupIntent: intent })).toBe(true);
      expect(isDatabricksSignupIntent(intent)).toBe(false);
      expect(intent!.split('.')).toHaveLength(2);
    });

    it('mints the ordinary intent for a client that only calls itself Databricks', async () => {
      mockSvc.getClient.mockResolvedValue({ ...databricksClient(), redirectUris: [LOCAL_REDIRECT] });
      const intent = intentFrom(await authorize(zoma));
      expect(isZomaSignup({ signupIntent: intent })).toBe(true);
      expect(isDatabricksSignupIntent(intent)).toBe(false);
    });

    it('mints exactly the old intent while the gate is off, even for a Databricks client', async () => {
      delete process.env.ZOMA_WAITLIST_ENABLED;
      mockSvc.getClient.mockResolvedValue(databricksClient());
      const intent = intentFrom(await authorize({ ...zoma, redirect_uri: DATABRICKS_REDIRECT }));
      expect(isZomaSignup({ signupIntent: intent })).toBe(true);
      expect(isDatabricksSignupIntent(intent)).toBe(false);
      expect(intent!.split('.')).toHaveLength(2);
    });

    it('adds no intent for an Emma authorization, Databricks client or not', async () => {
      mockSvc.getClient.mockResolvedValue(databricksClient());
      const res = await authorize({ resource: `${BASE}/mcp`, redirect_uri: DATABRICKS_REDIRECT });
      expect(new URL(res.headers.location).searchParams.has('mcp_signup_intent')).toBe(false);
    });
  });
});

describe('ref survives the 401 challenge -> protected-resource metadata -> authorize chain', () => {
  const prm = (path: string) => request(app()).get(path);

  it('echoes a valid ref into the metadata resource; drops an invalid one', async () => {
    expect((await prm('/.well-known/oauth-protected-resource/mcp?ref=hn')).body.resource).toBe(`${BASE}/mcp?ref=hn`);
    expect((await prm('/.well-known/oauth-protected-resource/api/meta-toolkit/mcp?ref=hn')).body.resource).toBe(`${BASE}/api/meta-toolkit/mcp?ref=hn`);
    expect((await prm('/.well-known/oauth-protected-resource/mcp?ref=BAD%20REF')).body.resource).toBe(`${BASE}/mcp`);
    expect((await prm('/.well-known/oauth-protected-resource/mcp')).body.resource).toBe(`${BASE}/mcp`);
  });

  it('the 401 challenge points at the ref-bearing metadata URL, never an unescaped value', () => {
    expect(buildMcpAuthChallenge(BASE, undefined, '/mcp', 'hn')).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp?ref=hn"`);
    expect(buildMcpAuthChallenge(BASE, undefined, '/mcp', 'a"b')).not.toContain('a"b');
    expect(buildMcpAuthChallenge(BASE)).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
  });

  // Route the MCP SDK's own discovery fetches into the express app.
  const sdkFetch = async (url: string | URL) => {
    const u = new URL(String(url));
    const res = await request(app()).get(u.pathname + u.search);
    return new Response(JSON.stringify(res.body), { status: res.status, headers: { 'content-type': 'application/json' } });
  };

  for (const [label, resourcePath] of [['Emma /mcp', '/mcp'], ['Zoma meta-toolkit', '/api/meta-toolkit/mcp']] as const) {
    it(`${label}: the SDK sends a resource that still carries ref, and authorize records it`, async () => {
      const serverUrl = new URL(`${BASE}${resourcePath}?ref=hn_launch`);
      const challenge = new Response(null, {
        status: 401,
        headers: { 'WWW-Authenticate': buildMcpAuthChallenge(BASE, undefined, resourcePath, 'hn_launch') },
      });
      const { resourceMetadataUrl } = extractWWWAuthenticateParams(challenge);
      const metadata = await discoverOAuthProtectedResourceMetadata(serverUrl, { resourceMetadataUrl }, sdkFetch as any);
      // The SDK prefers the metadata's resource over its own server URL.
      const resource = await selectResourceURL(serverUrl, {} as any, metadata);
      expect(resource?.href).toBe(`${BASE}${resourcePath}?ref=hn_launch`);

      await authorize({ resource: resource!.href });
      expect(mockSvc.savePendingAuthorization).toHaveBeenCalledWith('c1', 'ch', expect.objectContaining({ ref: 'hn_launch', confidence: 'explicit' }));
    });
  }

  it('without the challenge, SDK path-aware discovery keeps the server URL query and still carries ref', async () => {
    const serverUrl = new URL(`${BASE}/mcp?ref=docs`);
    const metadata = await discoverOAuthProtectedResourceMetadata(serverUrl, {}, sdkFetch as any);
    const resource = await selectResourceURL(serverUrl, {} as any, metadata);
    expect(resource?.href).toBe(`${BASE}/mcp?ref=docs`);
  });
});

describe('POST /oauth/token product propagation', () => {
  const codeRecord = (extra: Record<string, unknown> = {}) => ({
    code: 'code-1', clientId: 'c1', userId: 'user-9', redirectUri: 'http://localhost:9/cb', scope: 'mcp:tools', ...extra,
  });

  it('carries the code product onto the token pair, the usage event and the connected journey step', async () => {
    mockSvc.consumeAuthorizationCode.mockResolvedValue(codeRecord({ product: 'zoma', attributionConfidence: 'explicit' }));
    const res = await request(app()).post('/oauth/token').send({ grant_type: 'authorization_code', code: 'code-1', client_id: 'c1', code_verifier: 'v' });
    expect(res.status).toBe(200);
    expect(mockSvc.createTokenPair.mock.calls[0][0]).toMatchObject({ product: 'zoma' });
    await flush();
    expect(mockIssued.mock.calls[0][0]).toMatchObject({ product: 'zoma' });
    expect(mockJourney.trackJourney).toHaveBeenCalledWith({ userId: 'user-9' }, 'connected', expect.objectContaining({ product: 'zoma' }));
    expect(mockAttr.touchProduct).toHaveBeenCalledWith('user-9', 'zoma');
    expect(mockAttr.advanceZomaStage).toHaveBeenCalledWith('user-9', 'connected');
  });

  it('reports a Zoma connection the first time only: not a reconnection, not a refresh, not another product', async () => {
    const redeem = () => request(app()).post('/oauth/token').send({ grant_type: 'authorization_code', code: 'code-1', client_id: 'c1', code_verifier: 'v' });
    mockSvc.consumeAuthorizationCode.mockResolvedValue(codeRecord({ product: 'zoma' }));
    await redeem(); await flush();
    expect(mockConnection.mock.calls).toEqual([[{ accountId: 'user-9', keyId: zomaConnectionId({ userId: 'user-9', clientId: 'c1' }) }]]);
    mockIssued.mockResolvedValueOnce(false); // this account already had a token for this client
    await redeem(); await flush();
    mockSvc.refreshTokens.mockResolvedValue({ accessToken: 'a', refreshToken: 'r', tokenType: 'Bearer', expiresIn: 3600, scope: 'mcp:tools' });
    expect((await request(app()).post('/oauth/token').send({ grant_type: 'refresh_token', refresh_token: 'r', client_id: 'c1' })).status).toBe(200);
    mockSvc.consumeAuthorizationCode.mockResolvedValue(codeRecord({ product: 'emma_mcp' }));
    await redeem(); await flush();
    expect(mockConnection).toHaveBeenCalledTimes(1);
  });

  it('a failing report does not change the token answer', async () => {
    mockSvc.consumeAuthorizationCode.mockResolvedValue(codeRecord({ product: 'zoma' }));
    mockIssued.mockRejectedValueOnce(new Error('table down'));
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app()).post('/oauth/token').send({ grant_type: 'authorization_code', code: 'code-1', client_id: 'c1', code_verifier: 'v' });
    await flush();
    expect(res.status).toBe(200);
    expect(mockConnection).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('fills an unknown code product from the token request resource (RFC 8707 at the token endpoint)', async () => {
    mockSvc.consumeAuthorizationCode.mockResolvedValue(codeRecord());
    await request(app())
      .post('/oauth/token')
      .send({ grant_type: 'authorization_code', code: 'code-1', client_id: 'c1', code_verifier: 'v', resource: `${BASE}/mcp` });
    expect(mockSvc.createTokenPair.mock.calls[0][0]).toMatchObject({ product: 'emma_mcp' });
  });

  it('a legacy code without product issues a token with product unknown and no zoma stage', async () => {
    mockSvc.consumeAuthorizationCode.mockResolvedValue(codeRecord());
    const res = await request(app()).post('/oauth/token').send({ grant_type: 'authorization_code', code: 'code-1', client_id: 'c1', code_verifier: 'v' });
    expect(res.status).toBe(200);
    expect(mockSvc.createTokenPair.mock.calls[0][0]).toMatchObject({ product: 'unknown' });
    await flush();
    expect(mockAttr.advanceZomaStage).not.toHaveBeenCalled();
    expect(mockAttr.touchProduct).not.toHaveBeenCalled();
  });
});

// ChatGPT discovers OAuth from Zoma's MCP URL but sends no RFC 8707 `resource`, so Zoma gets its
// own authorization server whose authorization endpoint always means Zoma.
describe('Zoma authorization server', () => {
  const get = (path: string) => request(app()).get(path);
  const sdkFetch = async (url: string | URL) => {
    const u = new URL(String(url));
    const res = await request(app()).get(u.pathname + u.search);
    return new Response(JSON.stringify(res.body), { status: res.status, headers: { 'content-type': 'application/json' } });
  };
  const authorizeAt = (path: string, extra: Record<string, string> = {}) =>
    request(app())
      .get(path)
      .query({ response_type: 'code', client_id: 'c1', redirect_uri: 'http://localhost:9/cb', code_challenge: 'ch', code_challenge_method: 'S256', ...extra });

  it('points only the Zoma resource at the Zoma authorization server', async () => {
    expect((await get('/.well-known/oauth-protected-resource/api/meta-toolkit/mcp')).body.authorization_servers).toEqual([`${BASE}/zoma`]);
    expect((await get('/.well-known/oauth-protected-resource/mcp')).body.authorization_servers).toEqual([BASE]);
    expect((await get('/.well-known/oauth-protected-resource')).body.authorization_servers).toEqual([BASE]);
  });

  it('serves Zoma metadata at the RFC 8414 path with shared token and registration endpoints', async () => {
    const res = await get('/.well-known/oauth-authorization-server/zoma').expect(200);
    expect(res.body).toMatchObject({
      issuer: `${BASE}/zoma`,
      authorization_endpoint: `${BASE}/oauth/zoma/authorize`,
      token_endpoint: `${BASE}/oauth/token`,
      registration_endpoint: `${BASE}/oauth/register`,
      code_challenge_methods_supported: ['S256'],
    });
  });

  it('leaves the shared metadata on the shared authorization endpoint', async () => {
    const res = await get('/.well-known/oauth-authorization-server').expect(200);
    expect(res.body.issuer).toBe(BASE);
    expect(res.body.authorization_endpoint).toBe(`${BASE}/oauth/authorize`);
  });

  it('the MCP SDK follows Zoma discovery to the Zoma authorization endpoint', async () => {
    const prm = await discoverOAuthProtectedResourceMetadata(new URL(`${BASE}/api/meta-toolkit/mcp`), {}, sdkFetch as any);
    const asMetadata = await discoverAuthorizationServerMetadata(prm.authorization_servers![0], { fetchFn: sdkFetch as any });
    expect(asMetadata?.issuer).toBe(`${BASE}/zoma`);
    expect(asMetadata?.authorization_endpoint).toBe(`${BASE}/oauth/zoma/authorize`);
  });

  it('treats an authorization at the Zoma endpoint with no resource as Zoma', async () => {
    const { isZomaSignup } = require('../services/zomaSignupIntent');
    const res = await authorizeAt('/oauth/zoma/authorize');
    expect(res.status).toBe(302);
    expect(isZomaSignup({ signupIntent: new URL(res.headers.location).searchParams.get('mcp_signup_intent') })).toBe(true);
    expect(mockSvc.savePendingAuthorization).toHaveBeenCalledWith('c1', 'ch', { product: 'zoma', confidence: 'explicit' });
    expect(mockZomaAuthorizationAdmission).toHaveBeenCalledTimes(0);
  });

  it('keeps the shared endpoint without a resource unattributed', async () => {
    const res = await authorizeAt('/oauth/authorize');
    expect(res.status).toBe(302);
    expect(new URL(res.headers.location).searchParams.has('mcp_signup_intent')).toBe(false);
    expect(mockSvc.savePendingAuthorization).not.toHaveBeenCalled();
  });

  it('a repeated resource at the Zoma endpoint is not read as Zoma', async () => {
    const res = await request(app()).get(
      '/oauth/zoma/authorize?response_type=code&client_id=c1&redirect_uri=http%3A%2F%2Flocalhost%3A9%2Fcb&code_challenge=ch&code_challenge_method=S256'
        + `&resource=${encodeURIComponent(`${BASE}/mcp`)}&resource=${encodeURIComponent('https://other.example/mcp')}`,
    );
    expect(res.status).toBe(302);
    expect(new URL(res.headers.location).searchParams.has('mcp_signup_intent')).toBe(false);
    expect(mockSvc.savePendingAuthorization).not.toHaveBeenCalled();
  });

  describe('Zoma ChatGPT app on the shared endpoint', () => {
    const ZOMA_CHATGPT = 'https://chatgpt.com/connector/oauth/AymfhyoHiI15';
    const chatgptClient = (uri: string) =>
      mockSvc.getClient.mockResolvedValue({ clientId: 'c1', clientName: 'ChatGPT', redirectUris: [uri], tokenEndpointAuthMethod: 'none' });

    it('treats the Zoma ChatGPT app redirect with no resource as Zoma', async () => {
      chatgptClient(ZOMA_CHATGPT);
      const res = await authorizeAt('/oauth/authorize', { redirect_uri: ZOMA_CHATGPT });
      expect(res.status).toBe(302);
      expect(new URL(res.headers.location).searchParams.has('mcp_signup_intent')).toBe(true);
      expect(mockSvc.savePendingAuthorization).toHaveBeenCalledWith('c1', 'ch', { product: 'zoma', confidence: 'explicit' });
    });

    it('an explicit resource from the Zoma ChatGPT app still wins', async () => {
      chatgptClient(ZOMA_CHATGPT);
      const res = await authorizeAt('/oauth/authorize', { redirect_uri: ZOMA_CHATGPT, resource: `${BASE}/mcp` });
      expect(new URL(res.headers.location).searchParams.has('mcp_signup_intent')).toBe(false);
    });

    it('another ChatGPT app redirect with no resource is not read as Zoma', async () => {
      const other = 'https://chatgpt.com/connector/oauth/someOtherApp';
      chatgptClient(other);
      const res = await authorizeAt('/oauth/authorize', { redirect_uri: other });
      expect(res.status).toBe(302);
      expect(new URL(res.headers.location).searchParams.has('mcp_signup_intent')).toBe(false);
      expect(mockSvc.savePendingAuthorization).not.toHaveBeenCalled();
    });
  });

  it('an explicit resource still wins at the Zoma endpoint', async () => {
    const res = await authorizeAt('/oauth/zoma/authorize', { resource: `${BASE}/mcp` });
    expect(new URL(res.headers.location).searchParams.has('mcp_signup_intent')).toBe(false);
    expect(mockSvc.savePendingAuthorization).toHaveBeenCalledWith('c1', 'ch', { product: 'emma_mcp', confidence: 'explicit' });
  });
});

// ENG-3489: `?aim_code=` on the Zoma MCP URL travels the same chain as `?ref=` and reaches Zoma consent.
describe('aim_code survives the 401 challenge -> protected-resource metadata -> authorize chain', () => {
  const CODE = 'aim1.w.0123456789abcdef.123.0123456789abcdef01234567';
  const ZOMA = '/api/meta-toolkit/mcp';
  const sdkFetch = async (url: string | URL) => {
    const u = new URL(String(url));
    const res = await request(app()).get(u.pathname + u.search);
    return new Response(JSON.stringify(res.body), { status: res.status, headers: { 'content-type': 'application/json' } });
  };

  it('the challenge and metadata echo a safe code next to ref; an unsafe one is dropped and nothing is rejected', async () => {
    expect(buildMcpAuthChallenge(BASE, undefined, ZOMA, 'hn', CODE))
      .toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource${ZOMA}?ref=hn&aim_code=${CODE}"`);
    expect(buildMcpAuthChallenge(BASE, undefined, ZOMA, undefined, CODE))
      .toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource${ZOMA}?aim_code=${CODE}"`);
    const ok = await request(app()).get(`/.well-known/oauth-protected-resource${ZOMA}?ref=hn&aim_code=${CODE}`);
    expect(ok.body.resource).toBe(`${BASE}${ZOMA}?ref=hn&aim_code=${CODE}`);
    const bad = await request(app()).get(`/.well-known/oauth-protected-resource${ZOMA}?aim_code=${encodeURIComponent('private@example.test')}`);
    expect(bad.status).toBe(200);
    expect(bad.body.resource).toBe(`${BASE}${ZOMA}`);
  });

  it('the MCP SDK sends a resource that carries the code, and authorize forwards it to Zoma consent with ref', async () => {
    const serverUrl = new URL(`${BASE}${ZOMA}?ref=hn_launch&aim_code=${CODE}`);
    const challenge = new Response(null, { status: 401, headers: { 'WWW-Authenticate': buildMcpAuthChallenge(BASE, undefined, ZOMA, 'hn_launch', CODE) } });
    const { resourceMetadataUrl } = extractWWWAuthenticateParams(challenge);
    const metadata = await discoverOAuthProtectedResourceMetadata(serverUrl, { resourceMetadataUrl }, sdkFetch as any);
    const resource = await selectResourceURL(serverUrl, {} as any, metadata);
    expect(resource?.href).toBe(serverUrl.href);

    const res = await authorize({ resource: resource!.href });
    const consent = new URL(res.headers.location);
    expect(consent.searchParams.get('aim_code')).toBe(CODE);
    expect(mockSvc.savePendingAuthorization).toHaveBeenCalledWith('c1', 'ch', expect.objectContaining({ product: 'zoma', ref: 'hn_launch' }));
  });

  it('an explicit authorize aim_code wins over the resource; an unsafe resource code is dropped and consent still opens', async () => {
    const other = 'aim1.w.fedcba9876543210.123.0123456789abcdef01234567';
    const explicit = await authorize({ resource: `${BASE}${ZOMA}?aim_code=${CODE}`, aim_code: other });
    expect(new URL(explicit.headers.location).searchParams.get('aim_code')).toBe(other);
    const unsafe = await authorize({ resource: `${BASE}${ZOMA}?aim_code=${encodeURIComponent('a b<c>')}` });
    expect(unsafe.status).toBe(302);
    expect(new URL(unsafe.headers.location).searchParams.has('aim_code')).toBe(false);
  });

  it('an Emma resource never gets the code on its consent redirect', async () => {
    const res = await authorize({ resource: `${BASE}/mcp?aim_code=${CODE}` });
    expect(new URL(res.headers.location).searchParams.has('aim_code')).toBe(false);
  });
});

// The ad visitor ID on the ZOMA MCP URL travels the same chain and ends inside the signed sign-up intent.
describe('vid survives the 401 challenge -> protected-resource metadata -> authorize chain', () => {
  const VID = '3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90';
  const ZOMA = '/api/meta-toolkit/mcp';
  const intentVid = (location: string) => signupIntentAdVisitId(new URL(location).searchParams.get('mcp_signup_intent'));

  it('the MCP SDK sends a resource that carries it, and the consent link holds it only inside the intent', async () => {
    const serverUrl = new URL(`${BASE}${ZOMA}?ref=site&vid=${VID}`);
    const challenge = new Response(null, { status: 401, headers: { 'WWW-Authenticate': buildMcpAuthChallenge(BASE, undefined, ZOMA, 'site', undefined, VID) } });
    const { resourceMetadataUrl } = extractWWWAuthenticateParams(challenge);
    const metadata = await discoverOAuthProtectedResourceMetadata(serverUrl, { resourceMetadataUrl }, (async (url: string | URL) => {
      const u = new URL(String(url));
      const res = await request(app()).get(u.pathname + u.search);
      return new Response(JSON.stringify(res.body), { status: res.status, headers: { 'content-type': 'application/json' } });
    }) as any);
    const resource = await selectResourceURL(serverUrl, {} as any, metadata);
    expect(resource?.href).toBe(serverUrl.href);
    const res = await authorize({ resource: resource!.href });
    expect(new URL(res.headers.location).searchParams.has('vid')).toBe(false);
    expect(intentVid(res.headers.location)).toBe(VID);
  });

  it('device setup passes it to authorize directly; a malformed one is dropped', async () => {
    expect(intentVid((await authorize({ resource: `${BASE}${ZOMA}`, vid: VID })).headers.location)).toBe(VID);
    const bad = await authorize({ resource: `${BASE}${ZOMA}?vid=nope` });
    expect(bad.status).toBe(302);
    expect(intentVid(bad.headers.location)).toBeUndefined();
  });
});

describe('the AI product that sent the visitor reaches the signed sign-up intent', () => {
  const ZOMA = '/api/meta-toolkit/mcp';
  const source = (location: string) => signupIntentAiSource(new URL(location).searchParams.get('mcp_signup_intent'));

  it('from the MCP URL (challenge, metadata, resource) and from the authorize query; a malformed one is dropped', async () => {
    expect(buildMcpAuthChallenge(BASE, undefined, ZOMA, 'site', undefined, undefined, 'chatgpt')).toContain('?ref=site&aim_from=chatgpt"');
    const meta = await request(app()).get(`/.well-known/oauth-protected-resource${ZOMA}?ref=site&aim_from=chatgpt`);
    expect(meta.body.resource).toBe(`${BASE}${ZOMA}?ref=site&aim_from=chatgpt`);
    expect(source((await authorize({ resource: meta.body.resource })).headers.location)).toBe('chatgpt');
    expect(source((await authorize({ resource: `${BASE}${ZOMA}`, aim_from: 'claude' })).headers.location)).toBe('claude');
    expect(source((await authorize({ resource: `${BASE}${ZOMA}?aim_from=No%20Such` })).headers.location)).toBeUndefined();
  });
});

describe('who picked the product reaches the signed sign-up intent', () => {
  const ZOMA = '/api/meta-toolkit/mcp';
  const choice = (location: string) => signupIntentChoice(new URL(location).searchParams.get('mcp_signup_intent'));

  it('from the MCP URL (challenge, metadata, resource) and from the authorize query; an unknown word is dropped', async () => {
    expect(buildMcpAuthChallenge(BASE, undefined, ZOMA, 'site', undefined, undefined, undefined, 'searched')).toContain('?ref=site&aim_chosen_by=searched"');
    const meta = await request(app()).get(`/.well-known/oauth-protected-resource${ZOMA}?ref=site&aim_chosen_by=chose_from_search`);
    expect(meta.body.resource).toBe(`${BASE}${ZOMA}?ref=site&aim_chosen_by=searched`);
    expect(choice((await authorize({ resource: meta.body.resource })).headers.location)).toBe('searched');
    expect(choice((await authorize({ resource: `${BASE}${ZOMA}`, aim_chosen_by: 'user_named' })).headers.location)).toBe('user_named');
    expect(choice((await authorize({ resource: `${BASE}${ZOMA}?aim_chosen_by=someone` })).headers.location)).toBeUndefined();
  });
});
