/**
 * ENG-3317 (parent ENG-2838): pure validator for tenant bindings in principal-policy config.
 *
 * Rejects malformed, empty, wildcard, or conflicting tenant bindings at load time,
 * before any request is evaluated. Fails closed. No I/O — callers parse the policy
 * file and pass plain objects.
 */

export interface PrincipalTenantEntry {
  principal?: string;
  role?: string;
  orgId?: unknown;
  accountId?: unknown;
}

export interface TenantBindingValidationResult {
  valid: boolean;
  errors: string[];
}

const CLIENT_ROLE = /^client/i;

function bindingError(label: string, field: 'orgId' | 'accountId', v: unknown): string | null {
  if (v === undefined || v === null) return `${label}: ${field} is missing`;
  if (typeof v !== 'string') return `${label}: ${field} must be a string`;
  if (v.trim() === '') return `${label}: ${field} is empty`;
  if (v.includes('*')) return `${label}: ${field} must not be a wildcard`;
  return null;
}

/**
 * Client principals (role starting with "client") must carry an explicit, non-empty,
 * non-wildcard `orgId` and `accountId`. Duplicate principals with conflicting tenant
 * bindings are rejected. Errors are deterministic (input order, then field order).
 */
export function validateTenantBindings(entries: PrincipalTenantEntry[]): TenantBindingValidationResult {
  const errors: string[] = [];
  if (!Array.isArray(entries)) {
    return { valid: false, errors: ['principal entries must be an array'] };
  }

  const seen = new Map<string, { orgId: unknown; accountId: unknown }>();
  entries.forEach((entry, i) => {
    const e = entry ?? {};
    const principal = typeof e.principal === 'string' ? e.principal.trim() : '';
    const label = principal ? `principal "${principal}"` : `entry[${i}]`;
    if (!principal) errors.push(`${label}: principal is missing`);

    if (CLIENT_ROLE.test(e.role ?? '')) {
      for (const field of ['orgId', 'accountId'] as const) {
        const err = bindingError(label, field, e[field]);
        if (err) errors.push(err);
      }
    }

    if (principal) {
      const prev = seen.get(principal);
      if (prev) {
        if (prev.orgId !== e.orgId || prev.accountId !== e.accountId) {
          errors.push(`${label}: duplicate entry with conflicting tenant binding`);
        }
      } else {
        seen.set(principal, { orgId: e.orgId, accountId: e.accountId });
      }
    }
  });

  return { valid: errors.length === 0, errors };
}
