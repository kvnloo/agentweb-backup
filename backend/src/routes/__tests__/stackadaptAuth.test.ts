import express from 'express';
import request from 'supertest';

jest.mock('../../middleware/auth', () => ({
  authenticateToken: jest.fn((req: any, _res: any, next: any) => {
    req.user = { userId: req.headers['x-test-user'] || 'user-123' };
    next();
  }),
}));

const mockCreateAccount = jest.fn();
const mockDeleteAccountById = jest.fn();
const mockGetAccountsByUserId = jest.fn();
jest.mock('../../services/connectedAccountsDb', () => ({
  createAccount: (...args: any[]) => mockCreateAccount(...args),
  deleteAccountById: (...args: any[]) => mockDeleteAccountById(...args),
  getAccountsByUserId: (...args: any[]) => mockGetAccountsByUserId(...args),
}));

const mockResolve = jest.fn();
const mockTeammates = jest.fn();
jest.mock('../../services/stackadapt/stackadaptConnection', () => ({
  ...jest.requireActual('../../services/stackadapt/stackadaptConnection'),
  resolveStackAdapt: (...args: any[]) => mockResolve(...args),
  teammateStackAdaptConnections: (...args: any[]) => mockTeammates(...args),
}));

const mockUsers: Record<string, { userId: string; orgId?: string; orgRole?: string }> = {};
const mockOrgs: Record<string, { orgId: string; ownerUserId: string }> = {};
const mockGetUserByIdConsistent = jest.fn(async (id: string) => mockUsers[id]);
const mockGetOrgById = jest.fn(async (id: string) => mockOrgs[id] ?? null);
jest.mock('../../services/db', () => ({
  userDb: { getUserByIdConsistent: (id: string) => mockGetUserByIdConsistent(id) },
  orgDb: { getOrgById: (...args: any[]) => (mockGetOrgById as any)(...args) },
}));

import stackadaptAuthRouter from '../stackadaptAuth';
import { decryptPassword } from '../../utils/crypto';

const TOKEN = 'sa_live_supersecret_token_789';

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/oauth/stackadapt', stackadaptAuthRouter);
  return a;
}

let nextUser = 0;
const user = () => `user-${++nextUser}`;
const reply = (status: number, body: unknown) => ({ status, ok: status < 300, headers: { get: () => null }, json: async () => body });
let fetchSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  fetchSpy = jest.spyOn(global, 'fetch' as any);
  mockTeammates.mockResolvedValue([]);
  mockGetAccountsByUserId.mockResolvedValue([]);
  mockCreateAccount.mockImplementation(async (_u: string, platform: string, input: any, opts: any) => ({
    platform, account_id: input.account_id, account_name: input.account_name, config: input.config, sharedWithOrg: opts?.shareWithOrg === true,
  }));
});
afterEach(() => fetchSpy.mockRestore());

describe('POST /api/oauth/stackadapt/connect (ENG-2491)', () => {
  it('requires a token', async () => {
    const res = await request(app()).post('/api/oauth/stackadapt/connect').set('x-test-user', user()).send({});
    expect(res.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('validates by listing advertisers, stores the token encrypted, org-shared and bound to the org, and never returns it', async () => {
    fetchSpy.mockResolvedValue(reply(200, { data: { advertisers: { nodes: [{ id: '1', name: 'A' }, { id: '2', name: 'B' }] } } }));
    const u = user();
    mockUsers[u] = { userId: u, orgId: 'org-x', orgRole: 'member' };
    const res = await request(app()).post('/api/oauth/stackadapt/connect').set('x-test-user', u).send({ api_token: TOKEN });
    expect(res.status).toBe(200);
    expect(res.body.advertiser_count).toBe(2);
    expect(JSON.stringify(res.body)).not.toContain(TOKEN);
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body).query).toContain('advertisers');
    const [owner, platform, input, opts] = mockCreateAccount.mock.calls[0];
    expect([owner, platform, opts]).toEqual([u, 'stackadapt', { shareWithOrg: true }]);
    expect(input.config.org_id).toBe('org-x');
    expect(mockGetUserByIdConsistent).toHaveBeenCalledWith(u);
    expect(input.config.access_token).not.toContain(TOKEN);
    expect(decryptPassword(input.config.access_token)).toMatchObject({ password: TOKEN, userId: u });
    // The stored ciphertext is redacted from the response too, not just the plaintext.
    expect(res.body.account.config.access_token).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain(input.config.access_token);
  });

  it('a connector with no org saves a private connection with no org id', async () => {
    fetchSpy.mockResolvedValue(reply(200, { data: { advertisers: { nodes: [{ id: '1' }] } } }));
    const u = user();
    mockUsers[u] = { userId: u };
    const res = await request(app()).post('/api/oauth/stackadapt/connect').set('x-test-user', u).send({ api_token: TOKEN });
    expect(res.status).toBe(200);
    const [, , input, opts] = mockCreateAccount.mock.calls[0];
    expect(opts).toEqual({ resetSharing: true });
    expect(input.config.org_id).toBeUndefined();
    expect(res.body.account.sharedWithOrg).toBe(false);
  });

  it("answers 409 when a teammate already connected StackAdapt for the org, and stores nothing", async () => {
    const u = user();
    mockUsers[u] = { userId: u, orgId: 'org-x', orgRole: 'member' };
    mockTeammates.mockResolvedValue([{ platform: 'stackadapt', account_id: 'stackadapt-teammate', userId: 'teammate' }]);
    const res = await request(app()).post('/api/oauth/stackadapt/connect').set('x-test-user', u).send({ api_token: TOKEN });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/teammate already connected StackAdapt/);
    expect(mockTeammates).toHaveBeenCalledWith(u);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockCreateAccount).not.toHaveBeenCalled();
  });

  it.each([401, 403])('rejects a token StackAdapt answers %i to and stores nothing', async (status) => {
    fetchSpy.mockResolvedValue(reply(status, {}));
    const res = await request(app()).post('/api/oauth/stackadapt/connect').set('x-test-user', user()).send({ api_token: TOKEN });
    expect(res.status).toBe(422);
    expect(mockCreateAccount).not.toHaveBeenCalled();
  });

  it('passes a StackAdapt rate limit through as 429', async () => {
    fetchSpy.mockResolvedValue(reply(429, {}));
    const res = await request(app()).post('/api/oauth/stackadapt/connect').set('x-test-user', user()).send({ api_token: TOKEN });
    expect(res.status).toBe(429);
  });

  it('answers 502 on a network failure without leaking the token in the response or the log', async () => {
    fetchSpy.mockRejectedValue(new Error(`socket hang up Bearer ${TOKEN}`));
    const res = await request(app()).post('/api/oauth/stackadapt/connect').set('x-test-user', user()).send({ api_token: TOKEN });
    expect(res.status).toBe(502);
    expect(JSON.stringify(res.body)).not.toContain(TOKEN);
    expect(JSON.stringify((console.error as jest.Mock).mock.calls)).not.toContain(TOKEN);
  });
});

describe('POST /api/oauth/stackadapt/validate', () => {
  it('lists advertisers with the org token', async () => {
    const u = user();
    mockResolve.mockResolvedValue({ ok: true, token: TOKEN, ownerUserId: 'teammate', accountId: 'stackadapt-teammate' });
    fetchSpy.mockResolvedValue(reply(200, { data: { advertisers: { nodes: [{ id: '1' }] } } }));
    const res = await request(app()).post('/api/oauth/stackadapt/validate').set('x-test-user', u).send();
    expect(mockResolve).toHaveBeenCalledWith(u);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ valid: true, advertiser_count: 1, shared_by_teammate: true });
  });

  it('answers 404 when the org has no connection, without calling StackAdapt', async () => {
    mockResolve.mockResolvedValue({ ok: false, reason: 'not_connected', message: 'not connected' });
    const res = await request(app()).post('/api/oauth/stackadapt/validate').set('x-test-user', user()).send();
    expect(res.status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reports a revoked token as invalid', async () => {
    mockResolve.mockResolvedValue({ ok: true, token: TOKEN, ownerUserId: 'u', accountId: 'a' });
    fetchSpy.mockResolvedValue(reply(401, {}));
    const res = await request(app()).post('/api/oauth/stackadapt/validate').set('x-test-user', user()).send();
    expect(res.body.valid).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain(TOKEN);
  });
});

describe('DELETE /api/oauth/stackadapt/disconnect', () => {
  it("removes the caller's own connection", async () => {
    const u = user();
    mockGetAccountsByUserId.mockResolvedValue([{ platform: 'stackadapt', account_id: `stackadapt-${u}` }]);
    const res = await request(app()).delete('/api/oauth/stackadapt/disconnect').set('x-test-user', u);
    expect(res.status).toBe(200);
    expect(mockDeleteAccountById).toHaveBeenCalledWith(u, 'stackadapt', `stackadapt-${u}`);
  });

  it("refuses to remove a teammate's connection", async () => {
    const u = user();
    mockUsers[u] = { userId: u, orgId: 'org-x', orgRole: 'member' };
    mockTeammates.mockResolvedValue([{ platform: 'stackadapt', account_id: 'stackadapt-teammate', userId: 'teammate' }]);
    const res = await request(app()).delete('/api/oauth/stackadapt/disconnect').set('x-test-user', u);
    expect(res.status).toBe(403);
    expect(mockDeleteAccountById).not.toHaveBeenCalled();
  });

  it('answers 404 when there is nothing to remove', async () => {
    const res = await request(app()).delete('/api/oauth/stackadapt/disconnect').set('x-test-user', user());
    expect(res.status).toBe(404);
    expect(mockDeleteAccountById).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/oauth/stackadapt/disconnect — org owner/admin offboarding', () => {
  // A stateful fake of the stored rows: teammates are rows owned by someone else in the caller's org (what connect
  // refuses on), removed by delete.
  let rows: Array<{ userId: string; account_id: string }>;

  beforeEach(() => {
    for (const k of Object.keys(mockUsers)) delete mockUsers[k];
    for (const k of Object.keys(mockOrgs)) delete mockOrgs[k];
    mockOrgs['org-a'] = { orgId: 'org-a', ownerUserId: 'owner-a' };
    mockOrgs['org-b'] = { orgId: 'org-b', ownerUserId: 'owner-b' };
    mockUsers['connector'] = { userId: 'connector', orgId: 'org-a', orgRole: 'member' };
    mockUsers['connector-2'] = { userId: 'connector-2', orgId: 'org-a', orgRole: 'member' };
    mockUsers['owner-a'] = { userId: 'owner-a', orgId: 'org-a', orgRole: 'owner' };
    mockUsers['admin-a'] = { userId: 'admin-a', orgId: 'org-a', orgRole: 'admin' };
    mockUsers['member-a'] = { userId: 'member-a', orgId: 'org-a', orgRole: 'member' };
    mockUsers['owner-b'] = { userId: 'owner-b', orgId: 'org-b', orgRole: 'owner' };
    rows = [{ userId: 'connector', account_id: 'stackadapt-connector' }];
    const teammatesOf = (caller: string) => {
      const orgId = mockUsers[caller]?.orgId;
      return orgId ? rows.filter((r) => r.userId !== caller && mockUsers[r.userId]?.orgId === orgId).map((r) => ({ platform: 'stackadapt', ...r })) : [];
    };
    mockTeammates.mockImplementation(async (caller: string) => teammatesOf(caller));
    mockGetAccountsByUserId.mockImplementation(async (u: string) => rows.filter((r) => r.userId === u).map((r) => ({ platform: 'stackadapt', account_id: r.account_id })));
    mockResolve.mockImplementation(async (caller: string) => {
      const usable = teammatesOf(caller);
      if (usable.length > 1) return { ok: false, reason: 'ambiguous', message: 'ambiguous' };
      return usable.length === 1
        ? { ok: true, token: TOKEN, ownerUserId: usable[0].userId, accountId: usable[0].account_id }
        : { ok: false, reason: 'not_connected', message: 'not connected' };
    });
    mockDeleteAccountById.mockImplementation(async (owner: string, platform: string, accountId: string) => {
      if (platform === 'stackadapt') rows = rows.filter((r) => !(r.userId === owner && r.account_id === accountId));
    });
  });

  const disconnect = (as: string) => request(app()).delete('/api/oauth/stackadapt/disconnect').set('x-test-user', as);

  it('the connector can disconnect', async () => {
    const res = await disconnect('connector');
    expect(res.status).toBe(200);
    expect(rows).toEqual([]);
  });

  it.each(['owner-a', 'admin-a'])('%s (not the connector) can disconnect, and the connection is gone afterwards', async (who) => {
    const res = await disconnect(who);
    expect(res.status).toBe(200);
    expect(mockDeleteAccountById).toHaveBeenCalledWith('connector', 'stackadapt', 'stackadapt-connector');
    expect(rows).toEqual([]);
    expect(mockGetOrgById).toHaveBeenCalledWith('org-a', undefined, true);
    expect(mockGetUserByIdConsistent).toHaveBeenCalledWith(who);
    const after = await request(app()).post('/api/oauth/stackadapt/validate').set('x-test-user', 'member-a').send();
    expect(after.status).toBe(404);
  });

  it('an admin removes every teammate connection when the lookup is ambiguous, and a later connect is not refused', async () => {
    rows.push({ userId: 'connector-2', account_id: 'stackadapt-connector-2' });
    expect((await mockResolve('admin-a')).reason).toBe('ambiguous');
    const res = await disconnect('admin-a');
    expect(res.status).toBe(200);
    expect(rows).toEqual([]);
    fetchSpy.mockResolvedValue(reply(200, { data: { advertisers: { nodes: [{ id: '1' }] } } }));
    const connect = await request(app()).post('/api/oauth/stackadapt/connect').set('x-test-user', 'admin-a').send({ api_token: TOKEN });
    expect(connect.status).toBe(200);
  });

  it("an admin removes a teammate's connection whose token is unreadable, and a later connect is not refused", async () => {
    mockResolve.mockResolvedValue({ ok: false, reason: 'key_unreadable', message: 'unreadable' });
    const res = await disconnect('owner-a');
    expect(res.status).toBe(200);
    expect(rows).toEqual([]);
    fetchSpy.mockResolvedValue(reply(200, { data: { advertisers: { nodes: [{ id: '1' }] } } }));
    const connect = await request(app()).post('/api/oauth/stackadapt/connect').set('x-test-user', 'member-a').send({ api_token: TOKEN });
    expect(connect.status).toBe(200);
  });

  it('a plain member who did not connect it gets 403 and the connection stays, even when the lookup is ambiguous', async () => {
    rows.push({ userId: 'connector-2', account_id: 'stackadapt-connector-2' });
    const res = await disconnect('member-a');
    expect(res.status).toBe(403);
    expect(mockDeleteAccountById).not.toHaveBeenCalled();
    expect(rows).toHaveLength(2);
  });

  it('an owner of a different org has nothing to remove and cannot touch it', async () => {
    const res = await disconnect('owner-b');
    expect(res.status).toBe(404);
    expect(mockDeleteAccountById).not.toHaveBeenCalled();
    expect(rows).toEqual([{ userId: 'connector', account_id: 'stackadapt-connector' }]);
  });
});
