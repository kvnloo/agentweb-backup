import { validateClientProfile, ClientProfileConfig, PrincipalPolicy } from '../clientProfileValidator';

const good = (): ClientProfileConfig => ({
  clientId: 'gloco',
  orgId: 'org-gloco',
  credentialScopes: ['client:gloco/slack', 'client:gloco/vault'],
  providers: [
    { name: 'anthropic-sub', kind: 'subscription' },
    { name: 'anthropic-api', kind: 'api_key' },
  ],
});
const pol = (): PrincipalPolicy => ({ allowedOrgs: ['org-gloco'] });

describe('validateClientProfile (ENG-3312)', () => {
  it('passes an isolated single-client profile with API-key fallback', () => {
    expect(validateClientProfile(good(), pol())).toEqual({ valid: true, errors: [] });
  });

  it('fails on missing org', () => {
    const r = validateClientProfile({ ...good(), orgId: undefined }, pol());
    expect(r.valid).toBe(false);
    expect(r.errors).toContain('orgId is missing');
  });

  it('fails on missing clientId', () => {
    expect(validateClientProfile({ ...good(), clientId: '' }, pol()).valid).toBe(false);
  });

  it('fails on wildcard org in profile and policy', () => {
    const r = validateClientProfile({ ...good(), orgId: '*' }, { allowedOrgs: ['*'] });
    expect(r.errors).toEqual(
      expect.arrayContaining(['orgId must not be a wildcard', 'principal policy allowedOrgs must not contain a wildcard']),
    );
  });

  it('fails on multi-org profile or policy', () => {
    expect(validateClientProfile({ ...good(), orgId: ['a', 'b'] }, pol()).errors).toContain(
      'orgId must name exactly one org',
    );
    expect(validateClientProfile(good(), { allowedOrgs: ['org-gloco', 'org-neurrea'] }).errors).toContain(
      'principal policy must allow exactly one org',
    );
  });

  it('fails when policy org differs from profile org', () => {
    expect(validateClientProfile(good(), { allowedOrgs: ['org-neurrea'] }).valid).toBe(false);
  });

  it('fails on cross-client and shared admin credential scopes', () => {
    const r = validateClientProfile(
      { ...good(), credentialScopes: ['client:neurrea/slack', 'shared:admin/aws'] },
      pol(),
    );
    expect(r.valid).toBe(false);
    expect(r.errors).toHaveLength(2);
  });

  it('fails when API-key fallback is missing', () => {
    const r = validateClientProfile({ ...good(), providers: [{ name: 'sub', kind: 'subscription' }] }, pol());
    expect(r.errors).toEqual(['API-key fallback provider is missing']);
  });
});
