/**
 * ENG-3250: minting knowledge keys. generateKey refuses knowledge:write / knowledge:delete together with tools:execute (or any scope
 * other than tools:read) and stores nothing; the owner route and the admin route answer that 400; the admin route records approvedBy
 * (the signed-in admin), clientConsentRef and the customer's orgId; the owner route stamps the owner's orgId and approvedBy (the owner) and
 * refuses a knowledge scope outside an org; an ordinary key is minted exactly as before (no user read, no provenance); the key list never
 * shows approvedBy; and a stored key that is expired or revoked is not usable.
 */
import express from 'express';
import request from 'supertest';

const mockPut = jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) });
const mockGet = jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) });
jest.mock('aws-sdk', () => ({
  __esModule: true,
  default: {
    config: { update: jest.fn() },
    DynamoDB: { DocumentClient: jest.fn(() => ({ put: mockPut, get: mockGet, query: jest.fn(), update: jest.fn() })) },
  },
}));

let currentUser: any = { userId: 'owner-1', email: 'o@x.com', isAdmin: false };
let delegated = false;
jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = currentUser;
    if (delegated) req.delegateInfo = { isDelegated: true, adminUserId: 'admin-1' };
    next();
  },
}));
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn(), getUserByIdConsistent: jest.fn() }, orgDb: { getOrgById: jest.fn() } }));

import { AgentApiKeyService, agentApiKeyService } from '../services/agentApiKeyService';
import { ApiKeyScopeConflictError, knowledgeScopeConflict } from '../mcp/server/apiKeyScopes';
import agentApiRoutes from '../routes/agentApi';
import { createAdminKnowledgeApiKeysRouter } from '../routes/adminKnowledgeApiKeys';
import { isAdmin } from '../middleware/admin';
import { orgDb, userDb } from '../services/db';

// Mint time reads the user consistently (agentApi.ts, adminKnowledgeApiKeys.ts); the index read must not be used.
const mockGetUserById = userDb.getUserByIdConsistent as jest.Mock;
const mockIndexedGetUserById = userDb.getUserById as jest.Mock;
const mockGetOrgById = orgDb.getOrgById as jest.Mock;

const storedItems = () => mockPut.mock.calls.map(([p]) => p?.Item ?? p?.Put?.Item);

beforeEach(() => {
  jest.clearAllMocks();
  currentUser = { userId: 'owner-1', email: 'o@x.com', isAdmin: false };
  delegated = false;
  mockGetUserById.mockResolvedValue({ userId: 'owner-1', orgId: 'org-1', orgRole: 'owner' });
  mockGetOrgById.mockResolvedValue({ orgId: 'org-1', ownerUserId: 'someone-else' });
});

describe('generateKey refuses a knowledge key that can reach an Emma run', () => {
  const service = new AgentApiKeyService();

  it.each([
    [['knowledge:write', 'tools:execute']],
    [['knowledge:delete', 'tools:execute']],
    [['knowledge:write', 'tools:read', 'tools:execute']],
    [['knowledge:write', 'memory:org']],
    [['knowledge:delete', 'gtm:email']],
    [['knowledge:write', 'content:publish']],
  ])('%j is refused and nothing is stored', async (scopes) => {
    await expect(service.generateKey('owner-1', 'k', scopes)).rejects.toBeInstanceOf(ApiKeyScopeConflictError);
    expect(mockPut).not.toHaveBeenCalled();
  });

  it.each([
    [['knowledge:write']],
    [['knowledge:delete']],
    [['knowledge:write', 'knowledge:delete', 'tools:read']],
  ])('%j is allowed', async (scopes) => {
    const { keyRecord } = await service.generateKey('owner-1', 'k', scopes);
    expect(keyRecord.scopes).toEqual(scopes);
  });

  it('an empty-string scope beside a knowledge scope is a conflict, not skipped', async () => {
    expect(knowledgeScopeConflict(['knowledge:write', ''])).toBe('');
    await expect(service.generateKey('owner-1', 'k', ['knowledge:write', ''])).rejects.toBeInstanceOf(ApiKeyScopeConflictError);
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('keys without a knowledge scope are unaffected (defaults included)', () => {
    expect(knowledgeScopeConflict(undefined)).toBeNull();
    expect(knowledgeScopeConflict(['tools:read', 'tools:execute', 'memory:org'])).toBeNull();
  });

  it('stores approvedBy, clientConsentRef and orgId when given', async () => {
    const { keyRecord } = await service.generateKey('owner-1', 'k', ['knowledge:write'], 60, undefined, {
      approvedBy: 'admin-1', clientConsentRef: 'https://slack.example/p1', orgId: 'org-1',
    });
    expect(keyRecord).toMatchObject({ approvedBy: 'admin-1', clientConsentRef: 'https://slack.example/p1', orgId: 'org-1' });
    expect(storedItems()[0]).toMatchObject({ approvedBy: 'admin-1', clientConsentRef: 'https://slack.example/p1', orgId: 'org-1' });
  });
});

describe('getUsableKey: an expired or revoked key is not usable', () => {
  const service = new AgentApiKeyService();
  const stored = (item: any) => mockGet.mockReturnValueOnce({ promise: jest.fn().mockResolvedValue({ Item: item }) });
  const base = { keyId: 'k1', userId: 'owner-1', status: 'active', scopes: ['knowledge:write'] };

  it('active and unexpired: returned', async () => {
    stored({ ...base, expiresAt: new Date(Date.now() + 60_000).toISOString(), orgId: 'org-1' });
    expect(await service.getUsableKey('k1', 'owner-1')).toMatchObject({ orgId: 'org-1' });
  });
  it('expired: null', async () => {
    stored({ ...base, expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(await service.getUsableKey('k1', 'owner-1')).toBeNull();
  });
  it('revoked: null', async () => {
    stored({ ...base, status: 'revoked' });
    expect(await service.getUsableKey('k1', 'owner-1')).toBeNull();
  });
  it('another user\'s key: null', async () => {
    stored(base);
    expect(await service.getUsableKey('k1', 'someone-else')).toBeNull();
  });
});

describe('keyStillHoldsScope: the stored key must still hold the scope, not merely exist', () => {
  const service = new AgentApiKeyService();
  const stored = (item: any) => mockGet.mockReturnValueOnce({ promise: jest.fn().mockResolvedValue({ Item: item }) });
  const base = { keyId: 'k1', userId: 'owner-1', status: 'active' };

  it('true when the active key holds the scope', async () => {
    stored({ ...base, scopes: ['knowledge:write'] });
    expect(await service.keyStillHoldsScope('k1', 'owner-1', 'knowledge:write')).toBe(true);
  });
  it('false when the active key no longer holds it', async () => {
    stored({ ...base, scopes: ['tools:read'] });
    expect(await service.keyStillHoldsScope('k1', 'owner-1', 'knowledge:write')).toBe(false);
  });
  it('false when the active key has no stored scopes', async () => {
    stored({ ...base });
    expect(await service.keyStillHoldsScope('k1', 'owner-1', 'knowledge:write')).toBe(false);
  });
  it('false when the key is not usable', async () => {
    stored({ ...base, status: 'revoked', scopes: ['knowledge:write'] });
    expect(await service.keyStillHoldsScope('k1', 'owner-1', 'knowledge:write')).toBe(false);
  });
});

describe('owner route POST /api/v1/agent/api-keys', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/agent', agentApiRoutes);

  it('refuses knowledge:write with tools:execute (400) and stores nothing', async () => {
    const res = await request(app).post('/api/v1/agent/api-keys').send({ keyName: 'k', scopes: ['knowledge:write', 'tools:execute'] });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/knowledge:write/);
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('mints a knowledge-only key for the account owner, stamped with their org and approvedBy = the owner', async () => {
    const res = await request(app).post('/api/v1/agent/api-keys').send({ keyName: 'k', scopes: ['knowledge:write', 'tools:read'], approvedBy: 'forged', orgId: 'forged' });
    expect(res.status).toBe(201);
    expect(res.body.key).toMatchObject({ scopes: ['knowledge:write', 'tools:read'], orgId: 'org-1', approvedBy: 'owner-1' });
    expect(res.body.key.clientConsentRef).toBeUndefined();
    expect(storedItems()[0]).toMatchObject({ orgId: 'org-1', approvedBy: 'owner-1' });
    expect(storedItems()[0]).not.toHaveProperty('clientConsentRef');
  });

  it('stores clientConsentRef when given (trimmed), and nothing for a blank one', async () => {
    const withRef = await request(app).post('/api/v1/agent/api-keys').send({ keyName: 'k', scopes: ['knowledge:delete'], clientConsentRef: '  https://slack.example/p9  ' });
    expect(withRef.status).toBe(201);
    expect(storedItems()[0]).toMatchObject({ clientConsentRef: 'https://slack.example/p9', orgId: 'org-1', approvedBy: 'owner-1' });
    const blank = await request(app).post('/api/v1/agent/api-keys').send({ keyName: 'k', scopes: ['knowledge:write'], clientConsentRef: '   ' });
    expect(blank.status).toBe(201);
    expect(storedItems()[1]).not.toHaveProperty('clientConsentRef');
  });

  it.each([
    ['too long', 'x'.repeat(501)],
    ['not text', 42],
  ])('refuses a %s clientConsentRef (400) and stores nothing', async (_label, ref) => {
    const res = await request(app).post('/api/v1/agent/api-keys').send({ keyName: 'k', scopes: ['knowledge:write'], clientConsentRef: ref });
    expect(res.status).toBe(400);
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('accepts a clientConsentRef of exactly 500 characters', async () => {
    const res = await request(app).post('/api/v1/agent/api-keys').send({ keyName: 'k', scopes: ['knowledge:write'], clientConsentRef: 'r'.repeat(500) });
    expect(res.status).toBe(201);
  });

  it('reads the user and the org consistently', async () => {
    const res = await request(app).post('/api/v1/agent/api-keys').send({ keyName: 'k', scopes: ['knowledge:write'] });
    expect(res.status).toBe(201);
    expect(mockGetUserById).toHaveBeenCalledWith('owner-1');
    expect(mockIndexedGetUserById).not.toHaveBeenCalled();
    expect(mockGetOrgById).toHaveBeenCalledWith('org-1', undefined, true);
  });

  it.each([
    ['a member', { orgRole: 'member' }],
    ['an admin', { orgRole: 'admin' }],
    ['a user with no role', {}],
  ])('refuses a knowledge scope to %s of the org (403) and stores nothing', async (_label, role) => {
    mockGetUserById.mockResolvedValue({ userId: 'owner-1', orgId: 'org-1', ...role });
    for (const scope of ['knowledge:write', 'knowledge:delete']) {
      const res = await request(app).post('/api/v1/agent/api-keys').send({ keyName: 'k', scopes: [scope] });
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/owner/);
    }
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('allows the org\'s primary owner (ownerUserId) even with a cleared orgRole', async () => {
    mockGetUserById.mockResolvedValue({ userId: 'owner-1', orgId: 'org-1' });
    mockGetOrgById.mockResolvedValue({ orgId: 'org-1', ownerUserId: 'owner-1' });
    const res = await request(app).post('/api/v1/agent/api-keys').send({ keyName: 'k', scopes: ['knowledge:write'] });
    expect(res.status).toBe(201);
  });

  it('refuses (403) when the org record cannot be found, and stores nothing', async () => {
    mockGetOrgById.mockResolvedValue(null);
    const res = await request(app).post('/api/v1/agent/api-keys').send({ keyName: 'k', scopes: ['knowledge:write'] });
    expect(res.status).toBe(403);
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('a member may still mint an ordinary key', async () => {
    mockGetUserById.mockResolvedValue({ userId: 'owner-1', orgId: 'org-1', orgRole: 'member' });
    expect((await request(app).post('/api/v1/agent/api-keys').send({ keyName: 'k', scopes: ['tools:read'] })).status).toBe(201);
  });

  it.each([['knowledge:write'], ['knowledge:delete']])('refuses %s to an owner outside any org (400) and stores nothing', async (scope) => {
    mockGetUserById.mockResolvedValue({ userId: 'owner-1' });
    const res = await request(app).post('/api/v1/agent/api-keys').send({ keyName: 'k', scopes: [scope, 'tools:read'] });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/organization/);
    expect(mockPut).not.toHaveBeenCalled();
  });

  it.each([
    ['the default scopes', undefined],
    ['tools:read', ['tools:read']],
    ['an opt-in scope', ['tools:read', 'tools:execute', 'memory:org']],
  ])('an ordinary key (%s) reads no user and stores no provenance, exactly as before', async (_label, scopes) => {
    const generate = jest.spyOn(agentApiKeyService, 'generateKey');
    const res = await request(app).post('/api/v1/agent/api-keys').send({ keyName: 'k', ...(scopes && { scopes }), clientConsentRef: 42 });
    expect(res.status).toBe(201);
    expect(mockGetUserById).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalledWith('owner-1', 'k', scopes, undefined, undefined);
    expect(generate.mock.calls[0]).toHaveLength(5);
    for (const field of ['approvedBy', 'orgId', 'clientConsentRef']) expect(storedItems()[0]).not.toHaveProperty(field);
    generate.mockRestore();
  });

  it('an ordinary key is minted even when the user read would throw', async () => {
    mockGetUserById.mockRejectedValue(new Error('dynamo down'));
    const res = await request(app).post('/api/v1/agent/api-keys').send({ keyName: 'k' });
    expect(res.status).toBe(201);
    expect(mockGetUserById).not.toHaveBeenCalled();
    expect(mockPut).toHaveBeenCalledTimes(1);
  });

  it('fails closed (500, nothing stored) when the owner cannot be read', async () => {
    mockGetUserById.mockRejectedValue(new Error('dynamo down'));
    const res = await request(app).post('/api/v1/agent/api-keys').send({ keyName: 'k', scopes: ['knowledge:write'] });
    expect(res.status).toBe(500);
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('a delegated session cannot grant a knowledge scope', async () => {
    delegated = true;
    const res = await request(app).post('/api/v1/agent/api-keys').send({ keyName: 'k', scopes: ['knowledge:delete'] });
    expect(res.status).toBe(403);
    expect(mockPut).not.toHaveBeenCalled();
  });
});

describe('owner route GET /api/v1/agent/api-keys', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/agent', agentApiRoutes);

  it('returns clientConsentRef but never approvedBy or the hash', async () => {
    jest.spyOn(agentApiKeyService, 'getKeysByUserId').mockResolvedValueOnce([{
      keyId: 'k1', userId: 'owner-1', keyHash: 'h', maskedKey: 'aw_...abcd', keyName: 'k', scopes: ['knowledge:write'], rateLimitPerMin: 60,
      createdAt: '2026-12-01T00:00:00Z', status: 'active', approvedBy: 'admin-1', clientConsentRef: 'https://slack.example/p1', orgId: 'org-1',
    }]);
    const res = await request(app).get('/api/v1/agent/api-keys');
    expect(res.status).toBe(200);
    expect(res.body.keys).toHaveLength(1);
    expect(res.body.keys[0]).toMatchObject({ keyId: 'k1', clientConsentRef: 'https://slack.example/p1', orgId: 'org-1' });
    expect(res.body.keys[0]).not.toHaveProperty('approvedBy');
    expect(res.body.keys[0]).not.toHaveProperty('keyHash');
  });
});

describe('admin route mounted with its default auth (authenticateToken + the real isAdmin)', () => {
  const app = express();
  app.use('/api/admin', createAdminKnowledgeApiKeysRouter({ getUserById: async () => ({ userId: 'cust-1', orgId: 'org-1' }) }));
  const body = { keyName: 'Agent X', scopes: ['knowledge:write'], clientConsentRef: 'https://slack.example/p2' };

  it('refuses a signed-in non-admin with 403 and mints nothing', async () => {
    const res = await request(app).post('/api/admin/users/cust-1/knowledge-api-keys').send(body);
    expect(res.status).toBe(403);
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('lets an admin through', async () => {
    currentUser = { userId: 'admin-1', email: 'a@agentweb.pro', isAdmin: true };
    const res = await request(app).post('/api/admin/users/cust-1/knowledge-api-keys').send(body);
    expect(res.status).toBe(201);
    expect(res.body.key).toMatchObject({ userId: 'cust-1', approvedBy: 'admin-1' });
  });
});

describe('admin route with its default user read', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminKnowledgeApiKeysRouter({
    auth: [(req: any, _res: any, next: any) => { req.user = { userId: 'admin-1', isAdmin: true }; next(); }],
  }));

  it('reads the customer consistently, and an admin still mints for a member (the owner check is the owner route\'s only)', async () => {
    mockGetUserById.mockResolvedValue({ userId: 'cust-1', orgId: 'org-1', orgRole: 'member' });
    const res = await request(app).post('/api/admin/users/cust-1/knowledge-api-keys')
      .send({ keyName: 'Agent X', scopes: ['knowledge:write'], clientConsentRef: 'https://slack.example/p3' });
    expect(res.status).toBe(201);
    expect(res.body.key).toMatchObject({ userId: 'cust-1', orgId: 'org-1', approvedBy: 'admin-1' });
    expect(mockGetUserById).toHaveBeenCalledWith('cust-1');
    expect(mockIndexedGetUserById).not.toHaveBeenCalled();
    expect(mockGetOrgById).not.toHaveBeenCalled();
  });
});

describe('admin route POST /api/admin/users/:userId/knowledge-api-keys', () => {
  const users: Record<string, any> = { 'cust-1': { userId: 'cust-1', orgId: 'org-1' }, 'loner': { userId: 'loner' } };
  const generateKey = jest.fn((...args: any[]) => (agentApiKeyService.generateKey as any)(...args));
  const app = express();
  app.use(express.json());
  // The real isAdmin behind the mocked authenticateToken.
  app.use('/api/admin', createAdminKnowledgeApiKeysRouter({
    auth: [(req: any, res: any, next: any) => { req.user = currentUser; if (delegated) req.delegateInfo = { isDelegated: true }; if (currentUser.selfCall) req.isSelfCall = true; next(); }, isAdmin as any],
    generateKey: generateKey as any,
    getUserById: async (id) => users[id] ?? null,
  }));
  const body = { keyName: 'Agent X', scopes: ['knowledge:write', 'tools:read'], clientConsentRef: 'https://slack.example/archives/C1/p2' };
  const asAdmin = () => { currentUser = { userId: 'admin-1', email: 'a@agentweb.pro', isAdmin: true }; };

  it('mints a key for the customer and records approvedBy, clientConsentRef and orgId', async () => {
    asAdmin();
    const res = await request(app).post('/api/admin/users/cust-1/knowledge-api-keys').send({ ...body, approvedBy: 'forged' });
    expect(res.status).toBe(201);
    expect(res.body.rawKey).toMatch(/^aw_/);
    expect(res.body.key).toMatchObject({ userId: 'cust-1', approvedBy: 'admin-1', clientConsentRef: body.clientConsentRef, orgId: 'org-1', scopes: body.scopes });
    expect(res.body.key.keyHash).toBeUndefined();
  });

  it('a non-admin is refused', async () => {
    const res = await request(app).post('/api/admin/users/cust-1/knowledge-api-keys').send(body);
    expect(res.status).toBe(403);
    expect(generateKey).not.toHaveBeenCalled();
  });

  it('a delegated session is refused', async () => {
    asAdmin();
    delegated = true;
    expect((await request(app).post('/api/admin/users/cust-1/knowledge-api-keys').send(body)).status).toBe(403);
  });

  it('a self-call (an MCP tool on an admin key) is refused', async () => {
    currentUser = { userId: 'admin-1', email: 'a@agentweb.pro', isAdmin: true, selfCall: true };
    expect((await request(app).post('/api/admin/users/cust-1/knowledge-api-keys').send(body)).status).toBe(403);
    expect(generateKey).not.toHaveBeenCalled();
  });

  it.each([
    ['tools:execute', { scopes: ['knowledge:write', 'tools:execute'] }],
    ['no knowledge scope', { scopes: ['tools:read'] }],
    ['missing clientConsentRef', { clientConsentRef: undefined }],
    ['blank clientConsentRef', { clientConsentRef: '  ' }],
    ['past expiresAt', { expiresAt: '2020-01-01T00:00:00Z' }],
  ])('refuses %s with 400 and mints nothing', async (_label, override) => {
    asAdmin();
    const res = await request(app).post('/api/admin/users/cust-1/knowledge-api-keys').send({ ...body, ...override });
    expect(res.status).toBe(400);
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('refuses a user outside any org (400) and an unknown user (404)', async () => {
    asAdmin();
    expect((await request(app).post('/api/admin/users/loner/knowledge-api-keys').send(body)).status).toBe(400);
    expect((await request(app).post('/api/admin/users/nobody/knowledge-api-keys').send(body)).status).toBe(404);
    expect(mockPut).not.toHaveBeenCalled();
  });
});
