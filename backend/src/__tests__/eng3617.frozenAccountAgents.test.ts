/**
 * ENG-3617: freezing an account (isActive: false) stops the agents already signed in to it: OAuth tokens, aw_ keys and zoma_ tokens.
 * Runs the real services, routes and gateway over in-memory rows.
 */
import { OAuthDynamoFixture } from '../mcp/oauth/__tests__/fixtures/dynamo';
const mockDb = new OAuthDynamoFixture();
let mockKeyRow: any;
jest.mock('aws-sdk', () => ({ __esModule: true, S3: jest.fn(() => ({})),
  default: { config: { update: jest.fn() }, DynamoDB: { DocumentClient: jest.fn(() => ({
    get: (p: any) => (p.TableName.endsWith('AW-AgentApiKeys') ? { promise: async () => ({ Item: mockKeyRow }) } : mockDb.get(p)),
    put: (p: any) => mockDb.put(p),
    update: (p: any) => (p.TableName.endsWith('AW-AgentApiKeys') ? { promise: async () => ({}) } : mockDb.update(p)),
    query: (p: any) => (p.TableName.endsWith('AW-AgentApiKeys') ? { promise: async () => ({ Items: mockKeyRow ? [mockKeyRow] : [] }) } : mockDb.query(p)),
    transactWrite: (p: any) => mockDb.transactWrite(p),
  })) } } }));
const mockGetUserById = jest.fn();
jest.mock('../services/db', () => ({ __esModule: true, userDb: { getUserById: (id: string) => mockGetUserById(id) } }));
const mockRequireActiveEvaluation = jest.fn();
jest.mock('../services/evaluationPolicy', () => ({
  ...jest.requireActual('../services/evaluationPolicy'), requireActiveEvaluation: (id: string) => mockRequireActiveEvaluation(id),
}));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/googleAdsService', () => ({ googleAdsService: {} }));
jest.mock('../emma/impl/adsCrmApis', () => ({}));
jest.mock('../utils/secretsManager', () => ({}));
jest.mock('../middleware/auth', () => ({ authenticateToken: jest.fn(), getUserFromToken: jest.fn() }));
jest.mock('../services/mcpUsageEventsService', () => ({
  classifyMcpClient: () => 'hermes', recordMcpOAuthStarted: async () => true, recordMcpOAuthAuthorized: async () => true, recordMcpOAuthTokenIssued: async () => true,
}));

import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import { setupMcpOAuth } from '../mcp/oauth/oauthRoutes';
import { mcpOAuthService } from '../mcp/oauth/oauthService';
import { agentApiKeyService } from '../services/agentApiKeyService';
import { authenticateMetaToolkitCaller } from '../mcp/metaToolkitGateway';
import { defaultZomaDeviceFlowDeps, validateZomaToken } from '../mcp/zomaDeviceFlow';

const USER = 'user-1';
const app = express();
app.use(express.json());
setupMcpOAuth(app);
app.use((_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(500).json({ error: 'server_error' }); });

const freeze = () => mockGetUserById.mockResolvedValue({ userId: USER, isActive: false });
const unfreeze = () => mockGetUserById.mockResolvedValue({ userId: USER, isActive: true });
const breakStorage = () => mockGetUserById.mockRejectedValue(new Error('throttled'));

let clientId: string;
const signIn = (userId = USER) => mcpOAuthService.createTokenPair({ clientId, userId, scope: 'mcp:tools', product: 'zoma' });
const refresh = (token: string) => request(app).post('/oauth/token').send({ grant_type: 'refresh_token', refresh_token: token, client_id: clientId });
const connect = (token: string) => authenticateMetaToolkitCaller(`Bearer ${token}`);
const RAW_KEY = `aw_${'k'.repeat(64)}`;
const RAW_ZOMA = `zoma_${'z'.repeat(43)}`;
const zomaRow = { tokenHash: crypto.createHash('sha256').update(RAW_ZOMA).digest('hex'), tokenId: 't1', userId: USER, deviceId: 'd1', revoked: false, createdAt: 'x' };
const zomaDeps = { ...defaultZomaDeviceFlowDeps, store: { getToken: async () => zomaRow } as any };

beforeEach(async () => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockDb.rows.clear();
  mockGetUserById.mockReset();
  mockRequireActiveEvaluation.mockReset().mockResolvedValue({});
  unfreeze();
  mockKeyRow = { keyId: 'k1', userId: USER, keyHash: 'h', status: 'active', scopes: ['tools:read'], rateLimitPerMin: 60 };
  clientId = (await mcpOAuthService.registerClient({ clientName: 'native', redirectUris: ['http://127.0.0.1:49152/callback'] })).clientId;
});
afterEach(() => jest.restoreAllMocks());

describe('OAuth sign-in', () => {
  it('is refused from the next call while frozen, and works again after an unfreeze', async () => {
    const tokens = await signIn();
    expect(await connect(tokens.accessToken)).toMatchObject({ userId: USER, authMethod: 'oauth' });
    freeze();
    await expect(connect(tokens.accessToken)).rejects.toMatchObject({ status: 401 });
    const refused = await refresh(tokens.refreshToken);
    expect([refused.status, refused.body.error]).toEqual([400, 'invalid_grant']);
    unfreeze();
    expect(await connect(tokens.accessToken)).toMatchObject({ userId: USER });
    expect((await refresh(tokens.refreshToken)).status).toBe(200);
  });

  it('a refresh inside the replay grace does not get new tokens for a frozen account', async () => {
    const tokens = await signIn();
    expect((await refresh(tokens.refreshToken)).status).toBe(200);
    freeze();
    expect((await refresh(tokens.refreshToken)).status).toBe(400);
  });

  it('an account that cannot be read gets a retryable error, and the sign-in survives', async () => {
    const tokens = await signIn();
    breakStorage();
    await expect(connect(tokens.accessToken)).rejects.toMatchObject({ status: 503, retryAfterSeconds: 5 });
    await expect(mcpOAuthService.validateAccessToken(tokens.accessToken)).rejects.toThrow('throttled');
    expect((await refresh(tokens.refreshToken)).status).toBe(500);
    unfreeze();
    expect((await refresh(tokens.refreshToken)).status).toBe(200);
  });

  it.each([['no isActive value', { userId: USER }], ['no row in the index yet', undefined]])('an account with %s keeps working', async (_name, user) => {
    const tokens = await signIn();
    mockGetUserById.mockResolvedValue(user);
    expect(await connect(tokens.accessToken)).toMatchObject({ userId: USER });
  });

  it('an evaluation account keeps its own check', async () => {
    freeze();
    const row = { ...(await signIn()) };
    const stored = [...mockDb.rows.values()].find((r) => r.tokenHash === crypto.createHash('sha256').update(row.accessToken).digest('hex'));
    stored.userId = 'eval_1';
    expect(await mcpOAuthService.validateAccessToken(row.accessToken)).toMatchObject({ userId: 'eval_1' });
    expect(mockRequireActiveEvaluation).toHaveBeenCalledWith('eval_1');
    expect(mockGetUserById).not.toHaveBeenCalled();
  });
});

describe('aw_ API key', () => {
  it('is refused while frozen, and works again after an unfreeze', async () => {
    expect(await connect(RAW_KEY)).toMatchObject({ userId: USER, authMethod: 'api_key' });
    freeze();
    await expect(connect(RAW_KEY)).rejects.toMatchObject({ status: 401 });
    expect(await agentApiKeyService.getUsableKey('k1', USER)).toBeNull();
    expect(await agentApiKeyService.keyStillHoldsScope('k1', USER, 'tools:read')).toBe(false);
    unfreeze();
    expect(await connect(RAW_KEY)).toMatchObject({ userId: USER });
    expect(await agentApiKeyService.keyStillHoldsScope('k1', USER, 'tools:read')).toBe(true);
  });

  it('an account that cannot be read gets a retryable error', async () => {
    breakStorage();
    await expect(connect(RAW_KEY)).rejects.toMatchObject({ status: 503 });
    await expect(agentApiKeyService.getUsableKey('k1', USER)).rejects.toThrow('throttled');
  });
});

describe('zoma_ token from the device setup', () => {
  it('is refused while frozen, works again after an unfreeze, and a storage error is thrown', async () => {
    expect(await validateZomaToken(RAW_ZOMA, zomaDeps)).toEqual({ userId: USER, tokenId: 't1' });
    freeze();
    expect(await validateZomaToken(RAW_ZOMA, zomaDeps)).toBeNull();
    unfreeze();
    expect(await validateZomaToken(RAW_ZOMA, zomaDeps)).toEqual({ userId: USER, tokenId: 't1' });
    breakStorage();
    await expect(validateZomaToken(RAW_ZOMA, zomaDeps)).rejects.toThrow('throttled');
  });
});
