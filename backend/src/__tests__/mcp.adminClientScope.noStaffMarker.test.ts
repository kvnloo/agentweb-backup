/**
 * The delegate token adminClientScope mints for an agent's `client_id` call must never carry the staff-portal marker
 * (`delegateAccess.via = 'staff_portal'`): only the admin route's browser flow sets it, and the company mailing address trusts it.
 * Uses the real minter (mcp.adminClientScope.test.ts mocks it).
 */
import jwt from 'jsonwebtoken';

jest.mock('../services/db', () => ({
  userDb: { getUserById: jest.fn(), getUserByEmail: jest.fn() },
}));
jest.mock('../services/adminAuditLog', () => ({ recordAdminAudit: jest.fn() }));

import { resolveClientScopedContext } from '../mcp/server/adminClientScope';
import { userDb } from '../services/db';

describe('adminClientScope token: no staff-portal marker', () => {
  beforeEach(() => { process.env.JWT_SECRET = 'test-secret'; });
  afterEach(() => { delete process.env.JWT_SECRET; });

  it('mints a delegate token for the target without delegateAccess.via', async () => {
    (userDb.getUserById as jest.Mock).mockImplementation(async (id: string) =>
      id === 'admin-1' ? { userId: 'admin-1', email: 'admin@example.com', isAdmin: true }
        : id === 'target-1' ? { userId: 'target-1', email: 'customer@example.com', roles: ['customer'] } : null);
    const result = await resolveClientScopedContext({ userId: 'admin-1' }, 'target-1', 'list_tasks');
    const decoded = jwt.verify(result.overrideToken as string, 'test-secret') as any;
    expect(decoded.userId).toBe('target-1');
    expect(decoded.delegateAccess).toMatchObject({ adminUserId: 'admin-1', targetUserId: 'target-1' });
    expect(decoded.delegateAccess).not.toHaveProperty('via');
  });
});
