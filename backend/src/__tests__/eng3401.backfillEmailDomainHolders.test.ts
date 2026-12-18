/**
 * ENG-3401: the one-off that writes holder rows for domains registered before they existed. Only the decision is tested here; the script's main reads and
 * writes with a conditional put that never overwrites a row.
 */
import { planHolderBackfill } from '../scripts/backfill-email-domain-holders';

const entry = (domain: string) => ({ id: `r-${domain}`, domain, status: 'verified', addedAt: '2026-01-01T00:00:00.000Z' });
const plan = (users: any[], { holders = [] as string[], orgs = ['org-1', 'org-2'], claims = {} as Record<string, string> } = {}) =>
  planHolderBackfill(users, new Set(holders), new Set(orgs), new Map(Object.entries(claims)));
const decisionFor = (r: ReturnType<typeof plan>, domain: string) => r.plans.find((p) => p.domain === domain);

describe('planHolderBackfill', () => {
  it('an account alone: held by that account only, also when it is in an organization (its current teammates still may, as today)', () => {
    const r = plan([
      { userId: 'u1', emailDomain: 'Solo.com' },
      { userId: 'u2', orgId: 'org-1', emailDomains: [entry('corp.com')] },
      { userId: 'u3', orgId: 'org-gone', emailDomains: [entry('left.com')] },
    ]);
    expect(decisionFor(r, 'solo.com')).toEqual({ domain: 'solo.com', decision: 'write', holderUserId: 'u1' });
    expect(decisionFor(r, 'corp.com')).toEqual({ domain: 'corp.com', decision: 'write', holderUserId: 'u2' });
    expect(decisionFor(r, 'left.com')).toEqual({ domain: 'left.com', decision: 'write', holderUserId: 'u3' });
    expect(r.shared).toEqual([]);
  });

  it('members of one organization: held by the organization, recorded under the account holding the claim', () => {
    const users = [{ userId: 'u1', orgId: 'org-1', emailDomain: 'corp.com' }, { userId: 'u2', orgId: 'org-1', emailDomains: [entry('corp.com')] }];
    expect(decisionFor(plan(users, { claims: { 'corp.com': 'u2' } }), 'corp.com')).toMatchObject({ decision: 'write', holderUserId: 'u2', orgId: 'org-1' });
    expect(decisionFor(plan(users), 'corp.com')).toMatchObject({ decision: 'write', holderUserId: 'u1', orgId: 'org-1' });
    expect(plan(users).shared).toEqual([{ domain: 'corp.com', accounts: [{ userId: 'u1', orgId: 'org-1' }, { userId: 'u2', orgId: 'org-1' }] }]);
  });

  it.each([
    ['two accounts outside any organization', [{ userId: 'u1', emailDomain: 'x.com' }, { userId: 'u2', emailDomain: 'x.com' }]],
    ['accounts in two organizations', [{ userId: 'u1', orgId: 'org-1', emailDomain: 'x.com' }, { userId: 'u2', orgId: 'org-2', emailDomain: 'x.com' }]],
    ['a member and an account outside', [{ userId: 'u1', orgId: 'org-1', emailDomain: 'x.com' }, { userId: 'u2', emailDomain: 'x.com' }]],
  ])('%s: nothing is written, and it is listed', (_name, users) => {
    const r = plan(users);
    expect(decisionFor(r, 'x.com')).toMatchObject({ decision: 'conflict' });
    expect(r.shared.map((s) => s.domain)).toEqual(['x.com']);
  });

  it('a domain that already has a holder row is left alone, and still listed when shared', () => {
    const r = plan([{ userId: 'u1', emailDomain: 'x.com' }, { userId: 'u2', emailDomain: 'x.com' }], { holders: ['x.com'] });
    expect(r.plans).toEqual([{ domain: 'x.com', decision: 'exists' }]);
    expect(r.shared).toHaveLength(1);
  });

  it('deleted accounts count for nothing; public mail domains and AgentWeb\'s own domain get no holder', () => {
    const r = plan([
      { userId: 'deleted_u9', emailDomain: 'x.com' },
      { userId: 'u1', emailDomain: 'x.com', emailDomains: [entry('agentweb.pro'), entry('gmail.com')] },
    ]);
    expect(r.plans).toEqual([
      { domain: 'agentweb.pro', decision: 'reserved' },
      { domain: 'gmail.com', decision: 'reserved' },
      { domain: 'x.com', decision: 'write', holderUserId: 'u1' },
    ]);
  });

  it('Fathom draft accounts count for nothing, and are listed with how many domains their records name', () => {
    const r = plan([
      { userId: 'f1', orgId: 'org-1', fathomDraftAccount: true, emailDomain: 'corp.com' },
      { userId: 'f2', fathomDraftAccount: true },
      { userId: 'u1', orgId: 'org-2', emailDomain: 'corp.com' },
    ]);
    expect(r.plans).toEqual([{ domain: 'corp.com', decision: 'write', holderUserId: 'u1' }]);
    expect(r.shared).toEqual([]);
    expect(r.fathomDrafts).toEqual([{ userId: 'f1', domains: 1 }]);
  });

  it('a Fathom draft account once activated is decided like any account', () => {
    const r = plan([{ userId: 'f1', fathomDraftAccount: true, isActive: true, emailDomain: 'mine.com' }]);
    expect(r.plans).toEqual([{ domain: 'mine.com', decision: 'write', holderUserId: 'f1' }]);
    expect(r.fathomDrafts).toEqual([]);
  });
});
