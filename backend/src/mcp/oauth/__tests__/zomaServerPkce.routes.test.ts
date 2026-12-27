/**
 * Microsoft Copilot's MCP client does not send PKCE. Zoma's own authorization endpoint lets a
 * confidential client omit it: the server mints and holds the verifier, so the code is still bound
 * to a challenge and only a client that proves its secret can redeem it. Everyone else keeps
 * mandatory PKCE.
 */
import crypto from 'crypto';

const mockGetClient = jest.fn();
const mockCreateAuthorizationCode = jest.fn();
const mockConsumeAuthorizationCode = jest.fn();
const mockCreateTokenPair = jest.fn();
const mockValidateClientSecret = jest.fn();
const mockSavePending = jest.fn();
const mockTakePending = jest.fn();

jest.mock('../oauthService', () => ({
  mintServerPkce: jest.requireActual('../oauthService').mintServerPkce,
  mcpOAuthService: {
    getClient: (...args: any[]) => mockGetClient(...args),
    createAuthorizationCode: (...args: any[]) => mockCreateAuthorizationCode(...args),
    consumeAuthorizationCode: (...args: any[]) => mockConsumeAuthorizationCode(...args),
    createTokenPair: (...args: any[]) => mockCreateTokenPair(...args),
    validateClientSecret: (...args: any[]) => mockValidateClientSecret(...args),
    savePendingAuthorization: (...args: any[]) => mockSavePending(...args),
    takePendingAuthorization: (...args: any[]) => mockTakePending(...args),
  },
}));

jest.mock('../../../services/mcpUsageEventsService', () => ({
  classifyMcpClient: jest.fn(() => 'unknown'),
  recordMcpOAuthStarted: jest.fn().mockResolvedValue(true),
  recordMcpOAuthAuthorized: jest.fn().mockResolvedValue(true),
  recordMcpOAuthTokenIssued: jest.fn().mockResolvedValue(true),
}));

jest.mock('../../../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'user-456', email: 'test@example.com', isAdmin: false };
    next();
  },
  getUserFromToken: jest.fn().mockResolvedValue({ user: null }),
}));

jest.mock('../../../services/journeyMilestones', () => ({
  noteProductUse: jest.fn().mockResolvedValue(undefined),
  noteSignup: jest.fn().mockResolvedValue(undefined),
  zomaMilestone: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../services/journeyTracking', () => ({ trackJourney: jest.fn().mockResolvedValue(undefined) }));

jest.mock('aws-sdk', () => ({
  __esModule: true,
  // services/db constructs an S3 client at load; oauthRoutes reaches it through zomaBilling.
  S3: jest.fn(() => ({})),
  default: {
    config: { update: jest.fn() },
    DynamoDB: {
      DocumentClient: jest.fn(() => ({
        put: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) }),
        get: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) }),
        query: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({ Items: [] }) }),
        update: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) }),
      })),
    },
  },
}));

import express from 'express';
import request from 'supertest';
import { setupMcpOAuth, ZOMA_AUTHORIZE_PATH } from '../oauthRoutes';

const CALLBACK = 'https://copilot.example/callback';
const confidential = { clientId: 'ms-client', clientName: 'Copilot Studio', redirectUris: [CALLBACK],
  tokenEndpointAuthMethod: 'client_secret_post', clientSecretHash: 'hash' };
const publicClient = { ...confidential, clientId: 'pub-client', tokenEndpointAuthMethod: 'none', clientSecretHash: undefined };
const s256 = (v: string) => crypto.createHash('sha256').update(v).digest('base64url');

function app() {
  const a = express();
  a.use(express.json());
  a.use(express.urlencoded({ extended: true }));
  setupMcpOAuth(a);
  return a;
}
const authorizeQuery = (clientId: string, extra: Record<string, string> = {}) =>
  ({ response_type: 'code', client_id: clientId, redirect_uri: CALLBACK, scope: 'mcp:tools', state: 'st', ...extra });

describe('Zoma authorization endpoint: server-held PKCE for confidential clients', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.BACKEND_URL = 'https://api.agentweb.pro';
    process.env.CUSTOMER_FRONTEND_URL = 'https://app.agentweb.pro';
    process.env.JWT_SECRET = 'test-secret';
    delete process.env.MCP_OAUTH_SKIP_CONSENT;
    mockSavePending.mockResolvedValue(undefined);
  });

  it('mints a challenge, holds its verifier, and sends the consent page a normal S256 challenge', async () => {
    mockGetClient.mockResolvedValue(confidential);
    const res = await request(app()).get(ZOMA_AUTHORIZE_PATH).query(authorizeQuery('ms-client')).expect(302);
    const consent = new URL(res.headers.location);
    expect(consent.origin + consent.pathname).toBe('https://app.agentweb.pro/oauth/authorize');
    const challenge = consent.searchParams.get('code_challenge')!;
    expect(consent.searchParams.get('code_challenge_method')).toBe('S256');
    expect(mockSavePending).toHaveBeenCalledTimes(1);
    const [clientId, savedChallenge, pending] = mockSavePending.mock.calls[0];
    expect(clientId).toBe('ms-client');
    expect(savedChallenge).toBe(challenge);
    expect(pending.serverVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s256(pending.serverVerifier)).toBe(challenge);
    // The verifier never leaves the server.
    expect(res.headers.location).not.toContain(pending.serverVerifier);
  });

  it('still requires PKCE from a public client on the Zoma endpoint', async () => {
    mockGetClient.mockResolvedValue(publicClient);
    const res = await request(app()).get(ZOMA_AUTHORIZE_PATH).query(authorizeQuery('pub-client')).expect(400);
    expect(res.body.error).toContain('PKCE mandatory');
    expect(mockSavePending).not.toHaveBeenCalled();
  });

  it('still requires PKCE from a confidential client on the shared (Emma) endpoint', async () => {
    mockGetClient.mockResolvedValue(confidential);
    const res = await request(app()).get('/oauth/authorize').query(authorizeQuery('ms-client')).expect(400);
    expect(res.body.error).toContain('PKCE mandatory');
  });

  it('refuses a method without a challenge rather than inventing one', async () => {
    mockGetClient.mockResolvedValue(confidential);
    await request(app()).get(ZOMA_AUTHORIZE_PATH).query(authorizeQuery('ms-client', { code_challenge_method: 'S256' })).expect(400);
  });

  it('fails closed when the verifier cannot be stored', async () => {
    mockGetClient.mockResolvedValue(confidential);
    mockSavePending.mockRejectedValue(new Error('dynamo down'));
    const res = await request(app()).get(ZOMA_AUTHORIZE_PATH).query(authorizeQuery('ms-client')).expect(500);
    expect(res.body.error).toBe('server_error');
  });

  it('leaves a client-sent challenge untouched (no server verifier)', async () => {
    mockGetClient.mockResolvedValue(confidential);
    const res = await request(app()).get(ZOMA_AUTHORIZE_PATH)
      .query(authorizeQuery('ms-client', { code_challenge: 'client-challenge', code_challenge_method: 'S256' })).expect(302);
    expect(new URL(res.headers.location).searchParams.get('code_challenge')).toBe('client-challenge');
    for (const call of mockSavePending.mock.calls) expect(call[2].serverVerifier).toBeUndefined();
  });

  it('carries the held verifier from the consent decision onto the authorization code', async () => {
    mockGetClient.mockResolvedValue(confidential);
    const verifier = 'v'.repeat(43);
    mockTakePending.mockResolvedValue({ product: 'unknown', confidence: 'unknown', serverVerifier: verifier });
    mockCreateAuthorizationCode.mockResolvedValue({ code: 'code-1' });
    await request(app()).post('/oauth/authorize/decision').send({
      client_id: 'ms-client', redirect_uri: CALLBACK, scope: 'mcp:tools', state: 'st',
      code_challenge: s256(verifier), code_challenge_method: 'S256', approved: true,
    }).expect(302);
    expect(mockCreateAuthorizationCode).toHaveBeenCalledWith(expect.objectContaining({ serverVerifier: verifier }));
  });

  it('tells the code check whether the token endpoint verified the client secret', async () => {
    mockConsumeAuthorizationCode.mockResolvedValue(null);
    mockValidateClientSecret.mockReturnValue(true);
    mockGetClient.mockResolvedValue(confidential);
    await request(app()).post('/oauth/token')
      .send({ grant_type: 'authorization_code', code: 'c', client_id: 'ms-client', client_secret: 's', redirect_uri: CALLBACK })
      .expect(400);
    expect(mockConsumeAuthorizationCode).toHaveBeenLastCalledWith('c', 'ms-client', CALLBACK, undefined, true);

    mockGetClient.mockResolvedValue(publicClient);
    await request(app()).post('/oauth/token')
      .send({ grant_type: 'authorization_code', code: 'c', client_id: 'pub-client', redirect_uri: CALLBACK })
      .expect(400);
    expect(mockConsumeAuthorizationCode).toHaveBeenLastCalledWith('c', 'pub-client', CALLBACK, undefined, false);
  });

  it('rejects a confidential client with a wrong secret before the code is touched', async () => {
    mockValidateClientSecret.mockReturnValue(false);
    mockGetClient.mockResolvedValue(confidential);
    await request(app()).post('/oauth/token')
      .send({ grant_type: 'authorization_code', code: 'c', client_id: 'ms-client', client_secret: 'bad', redirect_uri: CALLBACK })
      .expect(401);
    expect(mockConsumeAuthorizationCode).not.toHaveBeenCalled();
  });
});
