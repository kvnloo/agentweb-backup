import * as service from '../clientAllowanceAdminService';
import { inspectClientAllowance } from '../clientAllowanceAdminService';

const user = {
  userId: 'client-1', email: 'client@example.com', subscriptionType: 'Starter',
  tokenAllowanceBonus: 25, password: 'hashed-secret', apiKey: 'sk-live-secret', mfaSecret: 'totp-secret',
};

function makeDeps(overrides: Record<string, any> = {}) {
  return {
    getUserByEmail: jest.fn().mockResolvedValue(user),
    getUserById: jest.fn().mockResolvedValue({ ...user, llmUsageCredits: {
      month: '2026-08', totalPurchasedMicroUsd: 1_000_000, totalAdminGrantedMicroUsd: 2_000_000,
      totalMigrationOffsetMicroUsd: 500_000, grantIds: [], grants: [],
    } }),
    resolveBillingUserId: jest.fn().mockResolvedValue('billing-1'),
    getUserSubscriptionType: jest.fn().mockResolvedValue('Starter'),
    getUserTokenUsage: jest.fn().mockResolvedValue({ month: '2026-08', totalTokens: 75, totalCost: 1.25, bonus: 25 }),
    getUserTokenAllowance: jest.fn().mockResolvedValue({ allowance: 100, bonus: 25, effectiveAllowance: 125, costAllowance: 5 }),
    checkTokenUsage: jest.fn().mockResolvedValue({ allowed: true }),
    ...overrides,
  };
}

describe('clientAllowanceAdminService (read-only)', () => {
  it('returns tier, usage, base/bonus/effective allowance, reset date and blocked state for an exact email', async () => {
    const deps = makeDeps();

    await expect(inspectClientAllowance('  CLIENT@example.com ', deps)).resolves.toEqual(expect.objectContaining({
      email: 'client@example.com', billingUserId: 'billing-1', subscriptionType: 'Starter',
      currentMonthUsage: { tokens: 75, costUsd: 1.25 },
      baseAllowance: 100, bonusAllowance: 25, effectiveAllowance: 125,
      resetMonth: '2026-08', resetDate: '2026-09-01T00:00:00.000Z', blocked: false,
      ledgerReconciliation: expect.objectContaining({
        legacyCostUsd: 1.25, migrationOffsetUsd: 0.5, effectivePolicyCostUsd: 0.75,
        purchasedCreditUsd: 1, adminCreditUsd: 2,
      }),
    }));
    expect(deps.getUserByEmail).toHaveBeenCalledWith('client@example.com');
    // Usage is read for the billing account (org owner), not the member.
    expect(deps.checkTokenUsage).toHaveBeenCalledWith('billing-1');
  });

  it('reports a blocked account and rolls the reset date over the year boundary', async () => {
    const deps = makeDeps({
      checkTokenUsage: jest.fn().mockResolvedValue({ allowed: false }),
      getUserTokenUsage: jest.fn().mockResolvedValue({ month: '2026-12', totalTokens: 1, totalCost: 9, bonus: 0 }),
    });
    await expect(inspectClientAllowance('client@example.com', deps)).resolves.toMatchObject({
      blocked: true, resetDate: '2027-01-01T00:00:00.000Z',
    });
  });

  it('never returns secret or raw persisted user fields', async () => {
    const snapshot = await inspectClientAllowance('client@example.com', makeDeps());
    const serialized = JSON.stringify(snapshot);
    for (const secret of ['hashed-secret', 'sk-live-secret', 'totp-secret']) expect(serialized).not.toContain(secret);
    expect(Object.keys(snapshot).sort()).toEqual([
      'baseAllowance', 'billingUserId', 'blocked', 'bonusAllowance', 'costAllowance', 'currentMonthUsage',
      'effectiveAllowance', 'email', 'ledgerReconciliation', 'resetDate', 'resetMonth', 'subscriptionType', 'userId',
    ]);
  });

  it('rejects an unknown email with CLIENT_NOT_FOUND', async () => {
    const deps = makeDeps({ getUserByEmail: jest.fn().mockResolvedValue(undefined) });
    await expect(inspectClientAllowance('nobody@example.com', deps)).rejects.toMatchObject({ code: 'CLIENT_NOT_FOUND' });
    expect(deps.getUserTokenUsage).not.toHaveBeenCalled();
  });

  it('rejects a malformed email before any lookup', async () => {
    const deps = makeDeps();
    await expect(inspectClientAllowance('not-an-email', deps)).rejects.toMatchObject({ code: 'INVALID_EMAIL' });
    expect(deps.getUserByEmail).not.toHaveBeenCalled();
  });

  it('exposes no mutation entry points', () => {
    expect(Object.keys(service).sort()).toEqual(['ClientAllowanceError', 'inspectClientAllowance']);
  });
});
