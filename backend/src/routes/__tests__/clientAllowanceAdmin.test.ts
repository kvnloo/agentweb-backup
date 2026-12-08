import express from 'express';
import request from 'supertest';

let currentUser: any = { userId: 'admin-1', email: 'admin@example.com', isAdmin: true };
jest.mock('../../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => { req.user = currentUser; next(); },
}));
jest.mock('../../middleware/admin', () => ({
  isAdmin: (req: any, res: any, next: any) => req.user?.isAdmin ? next() : res.status(403).json({ message: 'admin required' }),
}));
jest.mock('../../services/db', () => ({
  userDb: { getUserByEmail: jest.fn(), getUserById: jest.fn() },
}));
jest.mock('../../services/subscriptionService', () => ({ getUserSubscriptionType: jest.fn() }));
jest.mock('../../services/tokenUsageService', () => ({
  checkTokenUsage: jest.fn(), getUserTokenAllowance: jest.fn(), getUserTokenUsage: jest.fn(), resolveBillingUserId: jest.fn(),
}));
jest.mock('../../services/clientAllowanceAdminService', () => {
  class ClientAllowanceError extends Error { constructor(public code: string, message: string) { super(message); } }
  return { ClientAllowanceError, inspectClientAllowance: jest.fn() };
});

import routes from '../clientAllowanceAdmin';
import { ClientAllowanceError, inspectClientAllowance } from '../../services/clientAllowanceAdminService';

describe('client allowance admin routes (read-only)', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', routes);
  const inspect = inspectClientAllowance as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    currentUser = { userId: 'admin-1', email: 'admin@example.com', isAdmin: true };
  });

  it('returns the allowance snapshot to an admin', async () => {
    inspect.mockResolvedValue({ email: 'client@example.com', effectiveAllowance: 125, blocked: false });
    await request(app).get('/api/admin/client-allowance?email=client@example.com').expect(200, {
      email: 'client@example.com', effectiveAllowance: 125, blocked: false,
    });
    expect(inspect).toHaveBeenCalledWith('client@example.com', expect.any(Object));
  });

  it('returns 404 for an unknown email', async () => {
    inspect.mockRejectedValueOnce(new ClientAllowanceError('CLIENT_NOT_FOUND', 'No client exists for that exact email'));
    await request(app).get('/api/admin/client-allowance?email=missing@example.com')
      .expect(404, { message: 'No client exists for that exact email', code: 'CLIENT_NOT_FOUND' });
  });

  it('returns 403 to non-admin callers without reading any account', async () => {
    currentUser = { userId: 'member-1', isAdmin: false };
    await request(app).get('/api/admin/client-allowance?email=client@example.com').expect(403);
    expect(inspect).not.toHaveBeenCalled();
  });

  it('redacts unexpected failures', async () => {
    inspect.mockRejectedValueOnce(new Error('database password should not leak'));
    const response = await request(app).get('/api/admin/client-allowance?email=client@example.com').expect(500);
    expect(response.body).toEqual({ message: 'Client allowance inspection failed' });
  });

  it('exposes no mutation routes', async () => {
    const paths = ['/api/admin/client-allowance', '/api/admin/client-allowance/subscription', '/api/admin/client-allowance/cost-credit'];
    for (const path of paths) {
      for (const method of ['post', 'put', 'patch', 'delete'] as const) {
        await request(app)[method](path).send({ email: 'client@example.com', confirmed: true }).expect(404);
      }
    }
    const stack = (routes as any).stack.filter((layer: any) => layer.route);
    for (const layer of stack) expect(Object.keys(layer.route.methods)).toEqual(['get']);
    expect(inspect).not.toHaveBeenCalled();
  });
});
