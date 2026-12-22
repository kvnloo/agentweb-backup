/**
 * ENG-2840: the Stripe Connect callback has no session, so the signed state alone says whose account the grant is stored on. The login secret
 * signs the state of every other connect link too; only a state this flow issued may be accepted.
 */
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const mockExchange = jest.fn(async () => ({ stripe_user_id: 'acct_new' }));
const mockPersist = jest.fn(async () => ({}));

jest.mock('../middleware/auth', () => ({ authenticateToken: (_req: any, _res: any, next: any) => next() }));
jest.mock('../services/db', () => ({ userDb: {} }));
jest.mock('../services/contactSyncService', () => ({ syncContact: jest.fn() }));
jest.mock('../services/stripeConnectService', () => ({
  buildAuthorizeUrl: jest.fn(),
  exchangeCodeForTokens: () => mockExchange(),
  persistTokensForUser: (...a: any[]) => (mockPersist as any)(...a),
  deauthorize: jest.fn(),
}));

import router, { signState } from '../routes/stripeConnect';
import { getJwtSecret } from '../config/jwt';

const app = express();
app.use('/stripe', router);

const previousSecret = process.env.JWT_SECRET;
beforeAll(() => { process.env.JWT_SECRET = 'unit-test-placeholder'; });
afterAll(() => { process.env.JWT_SECRET = previousSecret; });
beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const callback = (state: string) => request(app).get('/stripe/callback').query({ code: 'code', state });
const sign = (claims: object) => jwt.sign(claims, getJwtSecret(), { expiresIn: '10m' });

describe('the Stripe Connect callback', () => {
  it('stores the grant for the user its own state names', async () => {
    const res = await callback(signState('user-1'));
    expect(res.headers.location).toContain('stripe_connect=success');
    expect(mockPersist).toHaveBeenCalledWith('user-1', expect.anything());
  });

  it.each([
    ['another integration\'s state', { userId: 'user-1', nonce: 'n' }],
    ['a Meta connect state', { userId: 'user-1', nonce: 'n', flow: 'marketing' }],
    ['a login token', { userId: 'user-1', email: 'u@example.test', isAdmin: false }],
    ['a state naming another integration', { userId: 'user-1', nonce: 'n', integration: 'other' }],
    ['a state naming nobody', { nonce: 'n', integration: 'stripe-connect' }],
  ])('refuses %s and exchanges nothing', async (_label, claims) => {
    const res = await callback(sign(claims));
    expect(res.headers.location).toContain('stripe_connect=invalid_state');
    expect(mockExchange).not.toHaveBeenCalled();
    expect(mockPersist).not.toHaveBeenCalled();
  });
});
