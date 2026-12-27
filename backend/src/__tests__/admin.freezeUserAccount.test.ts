import request from 'supertest';
import express from 'express';
import adminRoutes from '../routes/admin';

jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'admin-user-1', email: 'admin@example.com', isAdmin: true };
    next();
  },
}));

jest.mock('../middleware/admin', () => ({
  isAdmin: (_req: any, _res: any, next: any) => next(),
}));

jest.mock('../services/db', () => ({
  userDb: {
    getUserById: jest.fn(),
    deactivateUser: jest.fn(),
    reactivateUser: jest.fn(),
    deleteUserById: jest.fn(),
  },
}));
// ENG-3401: the account's own reply-stop rows go with it.
const mockDeleteScopeStops = jest.fn();
jest.mock('../services/outreachStopStore', () => ({ deleteScopeStops: (...a: any[]) => mockDeleteScopeStops(...a) }));

const mockDropSockets = jest.fn();
jest.mock('../services/sessionSockets', () => ({ disconnectStaleUserSockets: (...a: any[]) => mockDropSockets(...a) }));

import { userDb } from '../services/db';
const mockUserDb = userDb as jest.Mocked<typeof userDb>;

let app: express.Application;

beforeEach(() => {
  jest.clearAllMocks();
  app = express();
  app.use(express.json());
  app.use('/api/admin', adminRoutes);
});

describe('POST /api/admin/users/:userId/deactivate', () => {
  it('returns 404 when user not found', async () => {
    mockUserDb.getUserById.mockResolvedValue(null as any);
    const res = await request(app).post('/api/admin/users/missing-id/deactivate');
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('User not found');
  });

  it('returns 403 when attempting to deactivate an admin user', async () => {
    mockUserDb.getUserById.mockResolvedValue({ userId: 'admin-id', isAdmin: true, isActive: true } as any);
    const res = await request(app).post('/api/admin/users/admin-id/deactivate');
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Cannot deactivate admin users');
  });

  it('returns 400 when user is already deactivated', async () => {
    mockUserDb.getUserById.mockResolvedValue({ userId: 'user-1', isAdmin: false, isActive: false } as any);
    const res = await request(app).post('/api/admin/users/user-1/deactivate');
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('User is already deactivated');
  });

  it('deactivates an active user successfully', async () => {
    const updatedUser = { userId: 'user-1', email: 'bot@example.com', isActive: false };
    mockUserDb.getUserById.mockResolvedValue({ userId: 'user-1', isAdmin: false, isActive: true } as any);
    mockUserDb.deactivateUser.mockResolvedValue(updatedUser as any);
    const res = await request(app).post('/api/admin/users/user-1/deactivate');
    expect(res.status).toBe(200);
    expect(res.body.isActive).toBe(false);
    expect(mockUserDb.deactivateUser).toHaveBeenCalledWith('user-1');
    // ENG-3620: after the freeze is stored, so a reconnect is refused.
    expect(mockDropSockets).toHaveBeenCalledWith('user-1', Infinity);
    expect(mockDropSockets.mock.invocationCallOrder[0]).toBeGreaterThan(mockUserDb.deactivateUser.mock.invocationCallOrder[0]);
  });
});

describe('POST /api/admin/users/:userId/reactivate', () => {
  it('returns 404 when user not found', async () => {
    mockUserDb.getUserById.mockResolvedValue(null as any);
    const res = await request(app).post('/api/admin/users/missing-id/reactivate');
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('User not found');
  });

  it('returns 400 when user is already active', async () => {
    mockUserDb.getUserById.mockResolvedValue({ userId: 'user-1', isActive: true } as any);
    const res = await request(app).post('/api/admin/users/user-1/reactivate');
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('User is already active');
  });

  it('reactivates a deactivated user successfully', async () => {
    const updatedUser = { userId: 'user-1', email: 'bot@example.com', isActive: true };
    mockUserDb.getUserById.mockResolvedValue({ userId: 'user-1', isActive: false } as any);
    mockUserDb.reactivateUser.mockResolvedValue(updatedUser as any);
    const res = await request(app).post('/api/admin/users/user-1/reactivate');
    expect(res.status).toBe(200);
    expect(res.body.isActive).toBe(true);
    expect(mockUserDb.reactivateUser).toHaveBeenCalledWith('user-1');
  });
});

describe('DELETE /api/admin/users/:userId: the account\'s own reply-stop rows go with it (ENG-3401)', () => {
  it('deleted: its own scope\'s stop rows are deleted too; a failure there is logged and the deletion still answers 200', async () => {
    mockUserDb.getUserById.mockResolvedValue({ userId: 'user-1', isAdmin: false } as any);
    (mockUserDb as any).deleteUserById.mockResolvedValue({ success: true });
    mockDeleteScopeStops.mockResolvedValue(2);
    expect((await request(app).delete('/api/admin/users/user-1')).status).toBe(200);
    expect(mockDeleteScopeStops).toHaveBeenCalledWith('user:user-1');
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockDeleteScopeStops.mockRejectedValue(new Error('down'));
    expect((await request(app).delete('/api/admin/users/user-1')).status).toBe(200);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
  it('not deleted: nothing else is touched', async () => {
    mockUserDb.getUserById.mockResolvedValue({ userId: 'user-1', isAdmin: false } as any);
    (mockUserDb as any).deleteUserById.mockResolvedValue({ success: false });
    await request(app).delete('/api/admin/users/user-1');
    mockUserDb.getUserById.mockResolvedValue({ userId: 'admin-1', isAdmin: true } as any);
    await request(app).delete('/api/admin/users/admin-1');
    expect(mockDeleteScopeStops).not.toHaveBeenCalled();
  });
});
