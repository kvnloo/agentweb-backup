import { validatePilotMcpFallbackConfig } from '../services/pilotMcpFallbackValidator';

const valid = () => ({
  clientId: 'client-a',
  orgId: 'org-a',
  mcpEndpointUrl: 'https://mcp.agentweb.pro/mcp',
  credentialRef: { clientId: 'client-a', orgId: 'org-a', secretRef: 'secrets/client-a/mcp' },
  fallbackMode: 'enabled',
});
const codes = (c: any) => validatePilotMcpFallbackConfig(c).errors.map((e) => e.code);

describe('ENG-3323 pilot fallback-to-Emma-MCP validator', () => {
  it('accepts a valid enabled config and marks it ready', () => {
    expect(validatePilotMcpFallbackConfig(valid())).toEqual({ valid: true, readyForCutover: true, errors: [] });
  });

  it('accepts disabled mode as valid but not ready for cutover', () => {
    const r = validatePilotMcpFallbackConfig({ ...valid(), fallbackMode: 'disabled' });
    expect(r.valid).toBe(true);
    expect(r.readyForCutover).toBe(false);
  });

  it('rejects cross-client credential references', () => {
    expect(codes({ ...valid(), credentialRef: { ...valid().credentialRef, clientId: 'client-b' } })).toEqual(['CREDENTIAL_CLIENT_MISMATCH']);
    expect(codes({ ...valid(), credentialRef: { ...valid().credentialRef, orgId: 'org-b' } })).toEqual(['CREDENTIAL_ORG_MISMATCH']);
  });

  it('fails closed when credential scope is absent', () => {
    expect(codes({ ...valid(), credentialRef: { secretRef: 'x' } })).toEqual(['CREDENTIAL_CLIENT_MISMATCH', 'CREDENTIAL_ORG_MISMATCH']);
  });

  it('rejects non-https, malformed, and credentialed URLs', () => {
    expect(codes({ ...valid(), mcpEndpointUrl: 'http://mcp.agentweb.pro' })).toEqual(['MCP_ENDPOINT_NOT_HTTPS']);
    expect(codes({ ...valid(), mcpEndpointUrl: 'not a url' })).toEqual(['MCP_ENDPOINT_INVALID_URL']);
    expect(codes({ ...valid(), mcpEndpointUrl: 'https://u:p@mcp.agentweb.pro' })).toEqual(['MCP_ENDPOINT_HAS_CREDENTIALS']);
  });

  it('rejects missing fields with specific codes', () => {
    expect(codes(null)).toEqual(['CONFIG_MISSING']);
    expect(codes({})).toEqual([
      'CLIENT_ID_MISSING', 'ORG_ID_MISSING', 'MCP_ENDPOINT_MISSING', 'CREDENTIAL_REF_MISSING', 'FALLBACK_MODE_MISSING',
    ]);
    expect(codes({ ...valid(), fallbackMode: 'auto' })).toEqual(['FALLBACK_MODE_INVALID']);
    expect(codes({ ...valid(), credentialRef: { ...valid().credentialRef, secretRef: ' ' } })).toEqual(['CREDENTIAL_SECRET_REF_MISSING']);
  });
});
