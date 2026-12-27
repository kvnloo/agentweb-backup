jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn(), getUserByEmail: jest.fn() } }));
jest.mock('../services/delegateAccessToken', () => ({ mintDelegateToken: jest.fn() }));
jest.mock('../services/adminAuditLog', () => ({ recordAdminAudit: jest.fn() }));

import { resolveClientScopedContext } from '../mcp/server/adminClientScope';
import { summarizeItemizedUsage } from '../mcp/server/usageBreakdown';
import { userDb } from '../services/db';
import { mintDelegateToken } from '../services/delegateAccessToken';
import { recordAdminAudit } from '../services/adminAuditLog';

const byId = userDb.getUserById as jest.Mock;
const byEmail = userDb.getUserByEmail as jest.Mock;
const mint = mintDelegateToken as jest.Mock;
const audit = recordAdminAudit as jest.Mock;
const admin = { userId: 'admin', email: 'admin@example.com', isAdmin: true };
const customer = (id: string) => ({ userId: id, email: `${id}@example.com`, roles: ['customer'] });

beforeEach(() => jest.resetAllMocks());

describe('ENG-3375 client scope isolation', () => {
  it.each([false, 0, {}, [], '', '  '])('rejects malformed explicit scope %p without token or lookup', async (scope) => {
    await expect(resolveClientScopedContext({ userId: 'admin' }, scope, 'read')).rejects.toThrow('non-blank string');
    expect(byId).not.toHaveBeenCalled();
    expect(mint).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
  it('does not trust caller-supplied admin status over the authenticated agent', async () => {
    byId.mockResolvedValue({ userId: 'agent', isAdmin: false });
    await expect(resolveClientScopedContext({ userId: 'admin', agentUserId: 'agent', isAdmin: true }, 'target', 'read')).rejects.toThrow('admin-only');
    expect(byId.mock.calls).toEqual([['agent']]);
    expect(mint).not.toHaveBeenCalled();
  });
  it.each([undefined, null, { userId: 'deleted' }])('fails closed for missing or non-admin caller record %p', async (caller) => {
    byId.mockResolvedValue(caller);
    await expect(resolveClientScopedContext({ userId: 'caller' }, 'client@example.com', 'read')).rejects.toThrow('admin-only');
    expect(byEmail).not.toHaveBeenCalled();
    expect(mint).not.toHaveBeenCalled();
  });
  it('rejects a requested client with no authenticated context', async () => {
    await expect(resolveClientScopedContext(undefined, 'target', 'read')).rejects.toThrow('authenticated');
    expect(byId).not.toHaveBeenCalled();
  });
  it('does not fall back to self if the target lookup fails', async () => {
    byId.mockResolvedValue(admin);
    byEmail.mockRejectedValue(new Error('lookup unavailable'));
    await expect(resolveClientScopedContext({ userId: 'admin' }, 'target@example.com', 'read')).rejects.toThrow('lookup unavailable');
    expect(mint).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
  it('keeps concurrent targets, delegated tokens and audit identities separate', async () => {
    byId.mockResolvedValue(admin);
    byEmail.mockImplementation(async (email: string) => customer(email.split('@')[0]));
    mint.mockImplementation((_caller, target) => `token-${target.userId}`);
    const context = { userId: 'admin', sessionId: 'session', restrictionProfile: 'restricted' };
    const [a, b] = await Promise.all([' a@example.com ', 'b@example.com'].map((target) => resolveClientScopedContext(context, target, 'read')));
    expect(a.overrideToken).toBe('token-a');
    expect(b.overrideToken).toBe('token-b');
    expect(a.resolvedScope?.target).toEqual({ userId: 'a', email: 'a@example.com' });
    expect(b.resolvedScope?.target).toEqual({ userId: 'b', email: 'b@example.com' });
    expect(a).toMatchObject({ sessionId: 'session', restrictionProfile: 'restricted', userId: 'admin' });
    expect(context).not.toHaveProperty('overrideToken');
    expect(mint).toHaveBeenNthCalledWith(1, { userId: 'admin', email: 'admin@example.com' }, customer('a'), 300);
    expect(mint).toHaveBeenNthCalledWith(2, { userId: 'admin', email: 'admin@example.com' }, customer('b'), 300);
    expect(audit.mock.calls.map(([event]) => event.targetUserId)).toEqual(['a', 'b']);
  });
  it('preserves restriction and session context when scope is omitted', async () => {
    const result = await resolveClientScopedContext({ userId: 'self', sessionId: 's', restrictionProfile: 'read-only' }, undefined, 'read');
    expect(result).toMatchObject({ userId: 'self', sessionId: 's', restrictionProfile: 'read-only' });
    expect(byId).not.toHaveBeenCalled();
    expect(mint).not.toHaveBeenCalled();
  });
});

describe('ENG-3375 usage aggregation', () => {
  it.each([{}, { items: [] }, { items: [{}] }])('returns stable empty/zero structure for %p', (payload) => {
    expect(summarizeItemizedUsage(payload, '2026-12')).toMatchObject({ month: '2026-12', totals: { tokens: 0, calls: 0 }, sessions: { count: 0, exact: true }, precision: 'unknown' });
  });
  it('buckets days, breaks model ties deterministically, deduplicates sessions, and drops dollars', () => {
    const items = [
      { model: 'z', date: '2026-12-02T10:00:00Z', tokens: 3, calls: 1, sessionId: 's1', costMicroUsd: 900 },
      { model: 'a', date: '2026-12-01', tokens: 5, calls: 2, sessionId: 's1' },
      { model: 'z', date: '2026-12-02T11:00:00Z', tokens: 2, calls: 1, sessionId: 's2' },
    ];
    const snapshot = JSON.stringify(items);
    const result = summarizeItemizedUsage({ items, precision: 'per-charge' }, '2026-12');
    expect(result).toEqual({ month: '2026-12', totals: { tokens: 10, calls: 4 }, by_model: [{ model: 'a', tokens: 5, calls: 2 }, { model: 'z', tokens: 5, calls: 2 }], by_day: [{ date: '2026-12-01', tokens: 5, calls: 2 }, { date: '2026-12-02', tokens: 5, calls: 2 }], sessions: { count: 2, exact: true }, precision: 'per-charge' });
    expect(summarizeItemizedUsage({ items: [...items].reverse(), precision: 'per-charge' }, '2026-12')).toEqual(result);
    expect(JSON.stringify(items)).toBe(snapshot);
    expect(JSON.stringify(result)).not.toMatch(/cost|900/);
  });
  it.each([NaN, Infinity, -Infinity, -1, 0])('normalizes invalid/nonpositive numeric totals %p', (value) => {
    const result = summarizeItemizedUsage({ items: [{ tokens: value, calls: value }] }, '2026-12');
    expect(result.totals).toEqual({ tokens: 0, calls: 0 });
    expect(JSON.stringify(result)).not.toContain('null');
  });
  it('handles partial rows without inventing session counts', () => {
    const result = summarizeItemizedUsage({ items: [{ tokens: 4 }, { calls: 2, date: 'invalid' }, { tokens: 0 }] }, '2026-12');
    expect(result.totals).toEqual({ tokens: 4, calls: 2 });
    expect(result.by_model).toEqual([{ model: 'unknown', tokens: 4, calls: 2 }]);
    expect(result.by_day).toEqual([{ date: 'unknown', tokens: 4, calls: 2 }]);
    expect(result.sessions).toEqual({ count: 0, exact: false, note: 'Lower bound: some usage records carry no session id.' });
  });
  it('marks aggregate sessions as a lower bound while counting known sessions', () => {
    expect(summarizeItemizedUsage({ items: [{ tokens: 1, sessionId: 's' }, { tokens: 8, source: 'daily_aggregate' }] }, '2026-12').sessions).toEqual({ count: 1, exact: false, note: 'Lower bound: some usage is stored as daily aggregates without session ids.' });
  });
});
