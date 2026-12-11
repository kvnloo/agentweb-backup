import { evaluateTenantBinding, TenantPrincipal } from '../tenantBindingEvaluator';

const client = (extra: Partial<TenantPrincipal> = {}): TenantPrincipal => ({ kind: 'client', boundOrgId: 'A', ...extra });

describe('evaluateTenantBinding (ENG-3316)', () => {
  it('allows a client bound to org A targeting org A', () => {
    expect(evaluateTenantBinding(client(), { orgId: 'A' }, true)).toEqual({ allowed: true, reason: 'tenant_match' });
  });

  it('denies cross-tenant requests with an explicit reason', () => {
    const r = evaluateTenantBinding(client(), { orgId: 'B' }, true);
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/^cross-tenant/);
  });

  it.each([undefined, '', '   '])('fails closed when request orgId is %p', (orgId) => {
    expect(evaluateTenantBinding(client(), { orgId }, true)).toEqual({ allowed: false, reason: 'request orgId is missing' });
    expect(evaluateTenantBinding(client(), undefined, true).allowed).toBe(false);
  });

  it('fails closed when the client has no or a wildcard binding', () => {
    expect(evaluateTenantBinding(client({ boundOrgId: undefined }), { orgId: 'A' }, true).allowed).toBe(false);
    expect(evaluateTenantBinding(client({ boundOrgId: '*' }), { orgId: '*' }, true).allowed).toBe(false);
  });

  it('enforces account binding when present', () => {
    const p = client({ boundAccountId: 'act-1' });
    expect(evaluateTenantBinding(p, { orgId: 'A', accountId: 'act-1' }, true).allowed).toBe(true);
    expect(evaluateTenantBinding(p, { orgId: 'A', accountId: 'act-2' }, true).reason).toMatch(/^cross-tenant/);
    expect(evaluateTenantBinding(p, { orgId: 'A' }, true).allowed).toBe(false);
    expect(evaluateTenantBinding(client({ boundAccountId: '' }), { orgId: 'A', accountId: '' }, true).allowed).toBe(false);
  });

  it('leaves internal/admin principals to the existing role capability check', () => {
    for (const kind of ['internal', 'admin']) {
      expect(evaluateTenantBinding({ kind }, { orgId: 'B' }, true)).toEqual({ allowed: true, reason: 'role_capability' });
      expect(evaluateTenantBinding({ kind }, {}, false).allowed).toBe(false);
    }
  });

  it('never widens a role denial for clients and fails closed on missing principal', () => {
    expect(evaluateTenantBinding(client(), { orgId: 'A' }, false).allowed).toBe(false);
    expect(evaluateTenantBinding(undefined, { orgId: 'A' }, true).allowed).toBe(false);
  });
});
