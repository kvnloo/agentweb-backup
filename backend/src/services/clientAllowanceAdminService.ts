/**
 * The narrow business boundary for cross-account allowance administration.
 *
 * This service deliberately does not know about HTTP and is READ-ONLY: it
 * resolves a client by exact email and reports their allowance state through
 * the existing subscription/token-usage services. Allowance mutations (tier
 * change, credit grant) are gated on a production data-plane decision
 * (ENG-528) and intentionally do not exist here.
 */

import { getLlmUsageCreditAdjustment, type MonthlyLlmUsageCredits } from './llmUsageCreditService';

export type ClientAllowanceSnapshot = {
  userId: string;
  email: string;
  billingUserId: string;
  subscriptionType: string;
  currentMonthUsage: { tokens: number; costUsd: number };
  baseAllowance: number | null;
  bonusAllowance: number;
  effectiveAllowance: number | null;
  costAllowance: number | null;
  ledgerReconciliation: {
    legacyCostUsd: number;
    migrationOffsetUsd: number;
    effectivePolicyCostUsd: number;
    purchasedCreditUsd: number;
    adminCreditUsd: number;
  };
  resetMonth: string;
  /** ISO timestamp (UTC) at which the current usage month rolls over. */
  resetDate: string;
  blocked: boolean;
};

// The DynamoDB repository exposes AttributeMap, whose runtime shape is wider
// than this service needs. Keep that persistence type at the boundary and
// validate the required identity fields before using them.
type User = Record<string, unknown> & { userId?: string; email?: string; llmUsageCredits?: MonthlyLlmUsageCredits };
type Deps = {
  // DynamoDB's repository returns `undefined` for a missing item.  Accept it
  // at this boundary and normalize it alongside `null` in the service.
  getUserByEmail(email: string): Promise<User | null | undefined>;
  getUserById(userId: string): Promise<User | null | undefined>;
  resolveBillingUserId(userId: string): Promise<string>;
  getUserSubscriptionType(userId: string): Promise<string>;
  getUserTokenUsage(userId: string): Promise<{ month: string; totalTokens: number; totalCost: number; bonus: number }>;
  getUserTokenAllowance(userId: string): Promise<{ allowance: number | null; bonus: number; effectiveAllowance: number | null; costAllowance: number | null }>;
  checkTokenUsage(userId: string): Promise<{ allowed: boolean }>;
};

export class ClientAllowanceError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

function normalizeEmail(email: string): string {
  const normalized = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!normalized || !normalized.includes('@')) throw new ClientAllowanceError('INVALID_EMAIL', 'A valid exact email is required');
  return normalized;
}

function nextMonthStart(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) throw new Error(`Unexpected usage month format: ${month}`);
  return new Date(Date.UTC(Number(match[1]), Number(match[2]), 1)).toISOString();
}

function requireUserIdentity(user: User, field: 'userId' | 'email'): string {
  const value = user[field];
  if (typeof value !== 'string' || !value) {
    throw new ClientAllowanceError('CLIENT_NOT_FOUND', 'The client record is missing required identity data');
  }
  return value;
}

export async function inspectClientAllowance(email: string, deps: Deps): Promise<ClientAllowanceSnapshot> {
  const client = await deps.getUserByEmail(normalizeEmail(email));
  if (!client) throw new ClientAllowanceError('CLIENT_NOT_FOUND', 'No client exists for that exact email');

  const clientUserId = requireUserIdentity(client, 'userId');
  const clientEmail = requireUserIdentity(client, 'email');
  const billingUserId = await deps.resolveBillingUserId(clientUserId);
  const [subscriptionType, usage, allowance, status, billingUser] = await Promise.all([
    deps.getUserSubscriptionType(billingUserId),
    deps.getUserTokenUsage(billingUserId),
    deps.getUserTokenAllowance(billingUserId),
    deps.checkTokenUsage(billingUserId),
    deps.getUserById(billingUserId),
  ]);
  if (!billingUser) throw new ClientAllowanceError('CLIENT_NOT_FOUND', 'The client billing account no longer exists');
  const adjustment = getLlmUsageCreditAdjustment(billingUser.llmUsageCredits as MonthlyLlmUsageCredits | undefined, usage.month);

  return {
    userId: clientUserId,
    email: clientEmail,
    billingUserId,
    subscriptionType,
    currentMonthUsage: { tokens: usage.totalTokens, costUsd: usage.totalCost },
    baseAllowance: allowance.allowance,
    bonusAllowance: allowance.bonus,
    effectiveAllowance: allowance.effectiveAllowance,
    costAllowance: allowance.costAllowance,
    ledgerReconciliation: {
      legacyCostUsd: usage.totalCost,
      migrationOffsetUsd: adjustment.migrationOffsetMicroUsd / 1_000_000,
      effectivePolicyCostUsd: Math.max(0, usage.totalCost - adjustment.migrationOffsetMicroUsd / 1_000_000),
      purchasedCreditUsd: adjustment.purchasedMicroUsd / 1_000_000,
      adminCreditUsd: adjustment.adminGrantedMicroUsd / 1_000_000,
    },
    resetMonth: usage.month,
    resetDate: nextMonthStart(usage.month),
    blocked: !status.allowed,
  };
}
