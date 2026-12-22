/**
 * ENG-3323 (child of ENG-2850): pure validator for a pilot client's
 * fallback-to-Emma-MCP configuration. Fails closed: any missing scope,
 * non-HTTPS endpoint, or cross-client credential reference is rejected.
 * No network, no DB.
 */

export type FallbackMode = 'enabled' | 'disabled';

export interface PilotMcpFallbackConfig {
  clientId?: unknown;
  orgId?: unknown;
  mcpEndpointUrl?: unknown;
  credentialRef?: {
    clientId?: unknown;
    orgId?: unknown;
    secretRef?: unknown;
  } | null;
  fallbackMode?: unknown;
}

export type PilotMcpFallbackErrorCode =
  | 'CONFIG_MISSING'
  | 'CLIENT_ID_MISSING'
  | 'ORG_ID_MISSING'
  | 'MCP_ENDPOINT_MISSING'
  | 'MCP_ENDPOINT_INVALID_URL'
  | 'MCP_ENDPOINT_NOT_HTTPS'
  | 'MCP_ENDPOINT_HAS_CREDENTIALS'
  | 'CREDENTIAL_REF_MISSING'
  | 'CREDENTIAL_SECRET_REF_MISSING'
  | 'CREDENTIAL_CLIENT_MISMATCH'
  | 'CREDENTIAL_ORG_MISMATCH'
  | 'FALLBACK_MODE_MISSING'
  | 'FALLBACK_MODE_INVALID';

export interface PilotMcpFallbackError {
  code: PilotMcpFallbackErrorCode;
  field: string;
  message: string;
}

export interface PilotMcpFallbackResult {
  valid: boolean;
  /** True only when valid and fallback mode is explicitly enabled. */
  readyForCutover: boolean;
  errors: PilotMcpFallbackError[];
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

export function validatePilotMcpFallbackConfig(
  config: PilotMcpFallbackConfig | null | undefined,
): PilotMcpFallbackResult {
  const errors: PilotMcpFallbackError[] = [];
  const add = (code: PilotMcpFallbackErrorCode, field: string, message: string) =>
    errors.push({ code, field, message });

  if (!config || typeof config !== 'object') {
    add('CONFIG_MISSING', 'config', 'Provide a fallback config object for the pilot client.');
    return { valid: false, readyForCutover: false, errors };
  }

  const clientOk = nonEmpty(config.clientId);
  const orgOk = nonEmpty(config.orgId);
  if (!clientOk) add('CLIENT_ID_MISSING', 'clientId', 'Set clientId to the pilot client scope ID.');
  if (!orgOk) add('ORG_ID_MISSING', 'orgId', 'Set orgId to the pilot organization ID.');

  if (!nonEmpty(config.mcpEndpointUrl)) {
    add('MCP_ENDPOINT_MISSING', 'mcpEndpointUrl', 'Set mcpEndpointUrl to the Emma MCP endpoint.');
  } else {
    let url: URL | null = null;
    try {
      url = new URL(config.mcpEndpointUrl.trim());
    } catch {
      add('MCP_ENDPOINT_INVALID_URL', 'mcpEndpointUrl', 'mcpEndpointUrl is not a valid absolute URL.');
    }
    if (url) {
      if (url.protocol !== 'https:') {
        add('MCP_ENDPOINT_NOT_HTTPS', 'mcpEndpointUrl', 'mcpEndpointUrl must use https://.');
      }
      if (url.username || url.password) {
        add('MCP_ENDPOINT_HAS_CREDENTIALS', 'mcpEndpointUrl', 'Remove inline credentials from mcpEndpointUrl; use credentialRef.');
      }
    }
  }

  const cred = config.credentialRef;
  if (!cred || typeof cred !== 'object') {
    add('CREDENTIAL_REF_MISSING', 'credentialRef', 'Set credentialRef scoped to this client.');
  } else {
    if (!nonEmpty(cred.secretRef)) {
      add('CREDENTIAL_SECRET_REF_MISSING', 'credentialRef.secretRef', 'Set credentialRef.secretRef.');
    }
    // Fail closed: a credential with no/other client scope is a cross-client reference.
    if (!nonEmpty(cred.clientId) || !clientOk || cred.clientId !== config.clientId) {
      add('CREDENTIAL_CLIENT_MISMATCH', 'credentialRef.clientId', 'credentialRef.clientId must equal clientId.');
    }
    if (!nonEmpty(cred.orgId) || !orgOk || cred.orgId !== config.orgId) {
      add('CREDENTIAL_ORG_MISMATCH', 'credentialRef.orgId', 'credentialRef.orgId must equal orgId.');
    }
  }

  if (config.fallbackMode === undefined || config.fallbackMode === null || config.fallbackMode === '') {
    add('FALLBACK_MODE_MISSING', 'fallbackMode', "Set fallbackMode explicitly to 'enabled' or 'disabled'.");
  } else if (config.fallbackMode !== 'enabled' && config.fallbackMode !== 'disabled') {
    add('FALLBACK_MODE_INVALID', 'fallbackMode', "fallbackMode must be 'enabled' or 'disabled'.");
  }

  const valid = errors.length === 0;
  return { valid, readyForCutover: valid && config.fallbackMode === 'enabled', errors };
}
