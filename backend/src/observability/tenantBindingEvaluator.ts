/**
 * ENG-3316 (parent ENG-2838): pure tenant-binding evaluator for principal-policy.
 *
 * Client principals are bound to exactly one org (and optionally one account). A request is
 * allowed only when it targets that bound org/account; anything missing, blank, wildcard or
 * cross-tenant fails closed. Non-client (internal/admin) principals are not tenant-restricted:
 * the evaluator defers to the caller's existing role capability decision unchanged.
 * No I/O — callers pass plain objects.
 */

export interface TenantPrincipal {
  kind: 'client' | 'internal' | 'admin' | string;
  /** Org the client principal is bound to. Required for client principals. */
  boundOrgId?: string;
  /** Optional account binding inside the org (e.g. an ad account). */
  boundAccountId?: string;
}

export interface TenantRequest {
  orgId?: string;
  accountId?: string;
}

export type TenantDecision =
  | { allowed: true; reason: 'tenant_match' | 'role_capability' }
  | { allowed: false; reason: string };

function clean(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t === '' ? undefined : t;
}

/**
 * @param roleAllows the pre-existing role capability verdict for this action. It is required
 *   for every principal: tenant binding only ever narrows, never widens, access.
 */
export function evaluateTenantBinding(
  principal: TenantPrincipal | undefined,
  request: TenantRequest | undefined,
  roleAllows: boolean,
): TenantDecision {
  if (!roleAllows) return { allowed: false, reason: 'role capability denied' };
  if (!principal) return { allowed: false, reason: 'principal is missing' };

  if (principal.kind !== 'client') return { allowed: true, reason: 'role_capability' };

  const bound = clean(principal.boundOrgId);
  if (!bound || bound.includes('*')) {
    return { allowed: false, reason: 'client principal has no valid org binding' };
  }
  const target = clean(request?.orgId);
  if (!target) return { allowed: false, reason: 'request orgId is missing' };
  if (target !== bound) {
    return { allowed: false, reason: `cross-tenant: principal bound to org ${bound}, request targets org ${target}` };
  }

  const boundAccount = clean(principal.boundAccountId);
  if (principal.boundAccountId !== undefined) {
    if (!boundAccount || boundAccount.includes('*')) {
      return { allowed: false, reason: 'client principal has an invalid account binding' };
    }
    const targetAccount = clean(request?.accountId);
    if (!targetAccount) return { allowed: false, reason: 'request accountId is missing' };
    if (targetAccount !== boundAccount) {
      return {
        allowed: false,
        reason: `cross-tenant: principal bound to account ${boundAccount}, request targets account ${targetAccount}`,
      };
    }
  }

  return { allowed: true, reason: 'tenant_match' };
}
