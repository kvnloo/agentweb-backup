/** ENG-3889: a login that can't be checked is not a dead login. Real signed tokens and the real login check; only the reads are fake. */
const mockRead = jest.fn();
jest.mock('../services/db', () => ({ userDb: { getUserById: (id: string) => mockRead(id) } }));
const mockEvaluation = jest.fn();
jest.mock('../services/evaluationStore', () => ({ evaluationStore: { get: (id: string) => mockEvaluation(id) } }));

import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { authenticateToken } from '../middleware/auth';
import { getJwtSecret } from '../config/jwt';
import { mintDelegateToken } from '../services/delegateAccessToken';

const previousSecret = process.env.JWT_SECRET;
beforeAll(() => { process.env.JWT_SECRET = 'unit-test-placeholder'; });
afterAll(() => { process.env.JWT_SECRET = previousSecret; });

const customer = { userId: 'cust', email: 'cust@example.test', isAdmin: false, isActive: true, roles: ['customer'], sessionVersion: 1 };
const admin = { userId: 'admin', email: 'admin@example.test', isAdmin: true, isActive: true };
const route = jest.fn((_req: express.Request, res: express.Response) => { res.json({ ok: true }); });
const app = express();
app.get('/private', authenticateToken, route);

const sign = (claims: object, secret = getJwtSecret(), options: jwt.SignOptions = { expiresIn: '1h' }) => jwt.sign(claims, secret, options);
const login = () => sign({ userId: 'cust', email: customer.email, sv: 1 });
const evaluationLogin = () => sign({ userId: 'eval_1', email: 'eval@example.test' });
const call = (token: string) => request(app).get('/private').set('Authorization', `Bearer ${token}`);
const DEAD = { message: 'Invalid token', code: 'session_invalid' };

beforeEach(() => {
  route.mockClear();
  mockEvaluation.mockReset();
  mockRead.mockReset().mockImplementation(async (id: string) => ({ cust: customer, admin } as Record<string, unknown>)[id]);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

async function expectUnavailable(token: string) {
  const res = await call(token);
  expect(res.status).toBe(503);
  expect(res.body.code).toBeUndefined();
  expect(route).not.toHaveBeenCalled();
}

it('a failed read answers 503, and the same login works again afterwards', async () => {
  const token = login();
  mockRead.mockRejectedValueOnce(new Error('throttled'));
  await expectUnavailable(token);
  expect((await call(token)).status).toBe(200);
});

it.each(['admin', 'cust'])('a delegate login answers 503 when the %s record cannot be read', async (unreadable) => {
  const token = mintDelegateToken(admin as any, customer as any, '1h');
  expect((await call(token)).status).toBe(200);
  route.mockClear();
  mockRead.mockImplementation(async (id: string) => {
    if (id === unreadable) throw new Error('throttled');
    return id === 'admin' ? admin : customer;
  });
  await expectUnavailable(token);
});

it('an evaluation login answers 503 when its record cannot be read, and 401 when it is refused', async () => {
  mockEvaluation.mockRejectedValueOnce(new Error('throttled'));
  await expectUnavailable(evaluationLogin());
  mockEvaluation.mockResolvedValue(undefined);
  const refused = await call(evaluationLogin());
  expect([refused.status, refused.body]).toEqual([401, DEAD]);
});

it.each([
  ['expired', () => sign({ userId: 'cust', email: customer.email, sv: 1 }, getJwtSecret(), { expiresIn: -10 })],
  ['forged', () => sign({ userId: 'cust', email: customer.email, sv: 1 }, 'another-secret')],
  ['not a login', () => sign({ userId: 'cust', nonce: 'n' })],
  ['not a token', () => 'garbage'],
])('a token that is %s is still a dead login, also while reads fail', async (_name, token) => {
  mockRead.mockRejectedValue(new Error('throttled'));
  const res = await call(token());
  expect([res.status, res.body]).toEqual([401, DEAD]);
  expect(route).not.toHaveBeenCalled();
});

it.each([
  ['deleted', undefined],
  ['frozen', { ...customer, isActive: false }],
  ['with a newer session', { ...customer, sessionVersion: 2 }],
])('an account that is %s still ends the login', async (_name, record) => {
  mockRead.mockResolvedValue(record);
  const res = await call(login());
  expect([res.status, res.body]).toEqual([401, DEAD]);
});
