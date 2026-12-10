/**
 * ENG-3312 (parent ENG-2850): pure validator for client-scoped Hermes pilot profiles.
 *
 * Enforces the two pilot isolation constraints before a client profile is deployed:
 *  1. One isolated profile per client, scoped to exactly one org and that client's credentials.
 *  2. An API-key fallback provider configured alongside the primary subscription provider.
 *
 * Fails closed: anything missing, wildcard, multi-org, or cross-client is an error.
 * No I/O — callers parse config/policy and pass plain objects.
 */

export interface ProviderEntry {
  name: string;
  kind: 'subscription' | 'api_key' | string;
}

export interface ClientProfileConfig {
  clientId?: string;
  orgId?: string | string[];
  /** Credential / vault scopes the profile may read, e.g. "client:gloco/slack". */
  credentialScopes?: string[];
  providers?: ProviderEntry[];
}

export interface PrincipalPolicy {
  /** Org ids the policy grants access to. Must be exactly [orgId]. */
  allowedOrgs?: string[];
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

const SHARED_ADMIN_SCOPE = /(^|[:/])(admin|shared|global|root)([:/]|$)|\*/i;

function isBlank(v: unknown): boolean {
  return typeof v !== 'string' || v.trim() === '';
}

export function validateClientProfile(
  config: ClientProfileConfig,
  policy: PrincipalPolicy,
): ValidationResult {
  const errors: string[] = [];
  const cfg = config ?? {};
  const pol = policy ?? {};

  // (a) client + org identity
  if (isBlank(cfg.clientId)) errors.push('clientId is missing');
  else if (cfg.clientId!.includes('*')) errors.push('clientId must not be a wildcard');

  let orgId: string | undefined;
  if (Array.isArray(cfg.orgId)) {
    if (cfg.orgId.length !== 1) errors.push('orgId must name exactly one org');
    else orgId = cfg.orgId[0];
  } else {
    orgId = cfg.orgId;
  }
  if (orgId === undefined && !Array.isArray(cfg.orgId)) errors.push('orgId is missing');
  else if (orgId !== undefined) {
    if (isBlank(orgId)) errors.push('orgId is missing');
    else if (orgId.includes('*')) errors.push('orgId must not be a wildcard');
  }

  const allowed = pol.allowedOrgs;
  if (!Array.isArray(allowed) || allowed.length === 0) {
    errors.push('principal policy allowedOrgs is missing');
  } else if (allowed.some((o) => typeof o !== 'string' || o.includes('*'))) {
    errors.push('principal policy allowedOrgs must not contain a wildcard');
  } else if (allowed.length !== 1) {
    errors.push('principal policy must allow exactly one org');
  } else if (orgId && allowed[0] !== orgId) {
    errors.push('principal policy org does not match profile orgId');
  }

  // (b) credential scope
  const scopes = cfg.credentialScopes ?? [];
  const client = isBlank(cfg.clientId) ? undefined : cfg.clientId!.trim();
  for (const scope of scopes) {
    if (SHARED_ADMIN_SCOPE.test(scope)) {
      errors.push(`credential scope "${scope}" is a shared/admin scope`);
      continue;
    }
    const m = /^client:([^/:]+)/i.exec(scope);
    if (!m || !client || m[1] !== client) {
      errors.push(`credential scope "${scope}" is not scoped to client "${client ?? '?'}"`);
    }
  }

  // (c) provider fallback
  const providers = cfg.providers ?? [];
  if (!providers.some((p) => p?.kind === 'subscription')) {
    errors.push('primary subscription provider is missing');
  }
  if (!providers.some((p) => p?.kind === 'api_key' && !isBlank(p.name))) {
    errors.push('API-key fallback provider is missing');
  }

  return { valid: errors.length === 0, errors };
}
