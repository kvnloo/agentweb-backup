import { validateTenantBindings, PrincipalTenantEntry } from '../tenantBindingValidator';

const client = (over: Partial<PrincipalTenantEntry> = {}): PrincipalTenantEntry => ({
  principal: 'U123',
  role: 'client-account-owner',
  orgId: 'org-gloco',
  accountId: 'acct-gloco',
  ...over,
});

describe('validateTenantBindings (ENG-3317)', () => {
  it('passes client entries with explicit non-empty bindings', () => {
    expect(validateTenantBindings([client(), client({ principal: 'U456', orgId: 'org-b', accountId: 'acct-b' })])).toEqual({
      valid: true,
      errors: [],
    });
  });

  it('does not require bindings on non-client roles', () => {
    expect(validateTenantBindings([{ principal: 'U1', role: 'admin' }]).valid).toBe(true);
  });

  it.each([
    ['missing', undefined, 'is missing'],
    ['empty', '  ', 'is empty'],
    ['wildcard', '*', 'must not be a wildcard'],
    ['non-string', 42, 'must be a string'],
  ])('rejects %s orgId deterministically', (_n, orgId, msg) => {
    const r = validateTenantBindings([client({ orgId })]);
    expect(r).toEqual({ valid: false, errors: [`principal "U123": orgId ${msg}`] });
  });

  it('rejects wildcard / missing accountId', () => {
    expect(validateTenantBindings([client({ accountId: 'acct-*' })]).errors).toEqual([
      'principal "U123": accountId must not be a wildcard',
    ]);
    expect(validateTenantBindings([client({ accountId: undefined })]).errors).toEqual([
      'principal "U123": accountId is missing',
    ]);
  });

  it('rejects duplicate principals with conflicting bindings', () => {
    const r = validateTenantBindings([client(), client({ orgId: 'org-other' })]);
    expect(r.valid).toBe(false);
    expect(r.errors).toEqual(['principal "U123": duplicate entry with conflicting tenant binding']);
  });

  it('allows identical duplicate entries', () => {
    expect(validateTenantBindings([client(), client()]).valid).toBe(true);
  });

  it('fails closed on non-array or missing principal', () => {
    expect(validateTenantBindings(undefined as unknown as PrincipalTenantEntry[]).valid).toBe(false);
    expect(validateTenantBindings([client({ principal: '' })]).errors).toContain('entry[0]: principal is missing');
  });
});
