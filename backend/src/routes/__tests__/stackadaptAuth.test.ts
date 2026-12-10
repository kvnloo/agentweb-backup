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
jest.mock('../../services/connectedAccountsDb', () => ({
  createAccount: (...args: any[]) => mockCreateAccount(...args),
  deleteAccountById: (...args: any[]) => mockDeleteAccountById(...args),
}));

const mockResolve = jest.fn();
jest.mock('../../services/stackadapt/stackadaptConnection', () => ({
  ...jest.requireActual('../../services/stackadapt/stackadaptConnection'),
  resolveStackAdapt: (...args: any[]) => mockResolve(...args),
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

  it('validates by listing advertisers, stores the token encrypted and org-shared, and never returns it', async () => {
    fetchSpy.mockResolvedValue(reply(200, { data: { advertisers: { nodes: [{ id: '1', name: 'A' }, { id: '2', name: 'B' }] } } }));
    const u = user();
    const res = await request(app()).post('/api/oauth/stackadapt/connect').set('x-test-user', u).send({ api_token: TOKEN });
    expect(res.status).toBe(200);
    expect(res.body.advertiser_count).toBe(2);
    expect(JSON.stringify(res.body)).not.toContain(TOKEN);
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body).query).toContain('advertisers');
    const [owner, platform, input, opts] = mockCreateAccount.mock.calls[0];
    expect([owner, platform, opts]).toEqual([u, 'stackadapt', { shareWithOrg: true }]);
    expect(input.config.access_token).not.toContain(TOKEN);
    expect(decryptPassword(input.config.access_token)).toMatchObject({ password: TOKEN, userId: u });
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
    mockResolve.mockResolvedValue({ ok: true, token: TOKEN, ownerUserId: u, accountId: `stackadapt-${u}` });
    const res = await request(app()).delete('/api/oauth/stackadapt/disconnect').set('x-test-user', u);
    expect(res.status).toBe(200);
    expect(mockDeleteAccountById).toHaveBeenCalledWith(u, 'stackadapt', `stackadapt-${u}`);
  });

  it("refuses to remove a teammate's connection", async () => {
    mockResolve.mockResolvedValue({ ok: true, token: TOKEN, ownerUserId: 'teammate', accountId: 'stackadapt-teammate' });
    const res = await request(app()).delete('/api/oauth/stackadapt/disconnect').set('x-test-user', user());
    expect(res.status).toBe(403);
    expect(mockDeleteAccountById).not.toHaveBeenCalled();
  });
});
