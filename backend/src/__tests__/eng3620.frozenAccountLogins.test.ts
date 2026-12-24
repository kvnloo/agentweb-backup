/** ENG-3620: a login that is already open stops when its account is frozen. Real signed tokens and the real login check; only the user lookup is fake. */
const mockUsers: Record<string, any> = {};
const mockRead = jest.fn();
jest.mock('../services/db', () => ({ userDb: { getUserById: (id: string) => mockRead(id) } }));
const mockCreateCode = jest.fn();
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: {
  getClient: async () => ({ clientId: 'c1', clientName: 'native', redirectUris: ['http://127.0.0.1:49152/callback'] }),
  takePendingAuthorization: async () => null,
  createAuthorizationCode: (p: unknown) => mockCreateCode(p),
} }));
jest.mock('../services/mcpUsageEventsService', () => ({ classifyMcpClient: () => 'hermes', recordMcpOAuthAuthorized: async () => true }));

import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { setupMcpOAuth } from '../mcp/oauth/oauthRoutes';
import { authenticateToken, getUserFromToken } from '../middleware/auth';
import { getJwtSecret } from '../config/jwt';
import { mintDelegateToken } from '../services/delegateAccessToken';
import { generateSelfCallToken } from '../mcp/server/httpClient';

const previousSecret = process.env.JWT_SECRET;
beforeAll(() => { process.env.JWT_SECRET = 'unit-test-placeholder'; });
afterAll(() => { process.env.JWT_SECRET = previousSecret; });
beforeEach(() => {
  mockRead.mockReset().mockImplementation(async (id: string) => mockUsers[id]);
  mockUsers.cust = { userId: 'cust', email: 'cust@example.test', isAdmin: false, isActive: true, roles: ['customer'] };
  mockUsers.admin = { userId: 'admin', email: 'admin@example.test', isAdmin: true, isActive: true };
  mockUsers.contractor = { userId: 'contractor', email: 'c@example.test', isAdmin: false, isActive: true, roles: ['contractor'], contractorAssignedUserIds: ['cust'] };
});

const login = () => jwt.sign({ userId: 'cust', email: 'cust@example.test', sv: 0 }, getJwtSecret(), { expiresIn: '90d' });
const req = (token: string) => ({ headers: { authorization: `Bearer ${token}` } }) as any;
const userOf = async (token: string) => (await getUserFromToken(req(token))).user?.userId;

it('refuses the login from the next request, and accepts the same one after an unfreeze', async () => {
  const token = login();
  expect(await userOf(token)).toBe('cust');
  mockUsers.cust.isActive = false;
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const next = jest.fn();
  await authenticateToken(req(token), res, next);
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(401);
  expect(res.json).toHaveBeenCalledWith({ message: 'Invalid token', code: 'session_invalid' });
  mockUsers.cust.isActive = true;
  expect(await userOf(token)).toBe('cust');
});

it('an account without an isActive value keeps working', async () => {
  delete mockUsers.cust.isActive;
  expect(await userOf(login())).toBe('cust');
});

it.each(['admin', 'contractor'])('%s can still open a frozen account', async (who) => {
  mockUsers.cust.isActive = false;
  expect(await userOf(mintDelegateToken(mockUsers[who], mockUsers.cust, '1h'))).toBe('cust');
});

it('a frozen contractor can no longer open a customer account', async () => {
  const token = mintDelegateToken(mockUsers.contractor, mockUsers.cust, '1h');
  expect(await userOf(token)).toBe('cust');
  mockUsers.contractor.isActive = false;
  expect(await userOf(token)).toBeUndefined();
});

it("the backend's own calls are not affected", async () => {
  mockUsers.cust.isActive = false;
  expect(await userOf(generateSelfCallToken(mockUsers.cust))).toBe('cust');
});

it('a failed read answers as before: no user, or the error for a caller that asks for it', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockRead.mockRejectedValue(new Error('throttled'));
  expect(await userOf(login())).toBeUndefined();
  await expect(getUserFromToken(req(login()), { rethrowErrors: true })).rejects.toThrow('throttled');
});

it('an open login of a frozen account cannot approve an agent or a Zoma plan sign-in', async () => {
  const app = express();
  app.use(express.json());
  setupMcpOAuth(app);
  mockCreateCode.mockResolvedValue({ code: 'code-1' });
  const token = login();
  const approve = () => request(app).post('/oauth/authorize/decision').set('Authorization', `Bearer ${token}`)
    .send({ client_id: 'c1', redirect_uri: 'http://127.0.0.1:49152/callback', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', approved: 'true' });
  mockUsers.cust.isActive = false;
  expect((await approve()).status).toBe(401);
  expect(mockCreateCode).not.toHaveBeenCalled();
  mockUsers.cust.isActive = true;
  const approved = await approve();
  expect([approved.status, approved.headers.location]).toEqual([302, 'http://127.0.0.1:49152/callback?code=code-1']);
});
