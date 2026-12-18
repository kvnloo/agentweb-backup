/**
 * ENG-3433 (ENG-2912.bf) — contract tests for the admin cross-account lead add (mcp/server/manageLeadsCrossAccountAdd.ts).
 *
 * The main flows through the tool registry are covered in __tests__/mcp.apiTools.clientScope.test.ts (dry run, the flag,
 * the delegated write, the audit of a bad payload). This file calls the module directly and pins the edges left open:
 *   - who may act and on whom: an unknown, non-customer or blank target and a caller with no identity are refused with
 *     nothing read from the CRM, nothing written and no add audited;
 *   - the flag is on only for the exact value "true";
 *   - a lead that names another owner, tenant or contact status is refused before any write, flag on or off;
 *   - the preview checks the CUSTOMER's access to the list, not the admin's, and answers each refusal by name;
 *   - the list id is escaped in the path, and the audit trail records the lead's email and nothing else from it.
 * A refusal here is a thrown Error with a named reason (the MCP server turns it into the tool error), not a result object.
 * Offline: the REST self-call, the database, the access check and the audit log are mocks.
 */
const mockFetch = jest.fn();
jest.mock('../httpClient', () => ({ mcpFetch: (...a: unknown[]) => mockFetch(...a) }));

const mockGetUserById = jest.fn();
const mockGetUserByEmail = jest.fn();
const mockGetLeadListById = jest.fn();
const mockGetLeadByEmail = jest.fn();
jest.mock('../../../services/db', () => ({
  userDb: {
    getUserById: (...a: unknown[]) => mockGetUserById(...a),
    getUserByEmail: (...a: unknown[]) => mockGetUserByEmail(...a),
  },
  crmDb: {
    getLeadListById: (...a: unknown[]) => mockGetLeadListById(...a),
    getLeadByEmail: (...a: unknown[]) => mockGetLeadByEmail(...a),
  },
}));

const mockCanDestructive = jest.fn();
jest.mock('../../../services/crmAccessControl', () => ({
  canDestructiveCrmList: (...a: unknown[]) => mockCanDestructive(...a),
  CRM_EDITOR_REQUIRED_MESSAGE: 'CRM editor access is required.',
}));

const mockMint = jest.fn();
jest.mock('../../../services/delegateAccessToken', () => ({ mintDelegateToken: (...a: unknown[]) => mockMint(...a) }));

const mockFollowups = jest.fn();
jest.mock('../../../services/leadImportFollowups', () => ({ applyLeadImportFollowups: (...a: unknown[]) => mockFollowups(...a) }));

const mockAudit = jest.fn();
jest.mock('../../../services/adminAuditLog', () => ({ recordAdminAudit: (...a: unknown[]) => mockAudit(...a) }));

import { executeCrossAccountLeadAdd, normalizeAddLeadPayload, previewLeadAdd, resolveDryRunFlag } from '../manageLeadsCrossAccountAdd';

const FLAG = 'MANAGE_LEADS_CROSS_ACCOUNT_ADD_ENABLED';
const ADMIN = { userId: 'admin-1', email: 'admin@agentweb.pro', isAdmin: true, roles: ['customer'] };
const CUSTOMER = { userId: 'cust-1', email: 'owner@acme.co', isAdmin: false, roles: ['customer'] };
const OTHER_CUSTOMER = { userId: 'cust-2', email: 'owner@other.co', isAdmin: false, roles: ['customer'] };
const context = { userId: 'admin-1', agentUserId: 'admin-1' };
const lead = { email: 'New.Lead@Example.com', firstName: 'New' };

const addAudits = () => mockAudit.mock.calls.map((c) => c[0]).filter((e) => e.action === 'manage_leads_cross_account_add');
const posts = () => mockFetch.mock.calls.map((c) => c[0]).filter((o) => o.method !== 'GET');

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env[FLAG];
  const users: Record<string, { email: string }> = { 'admin-1': ADMIN, 'cust-1': CUSTOMER, 'cust-2': OTHER_CUSTOMER };
  mockGetUserById.mockImplementation(async (id: string) => users[id]);
  mockGetUserByEmail.mockImplementation(async (email: string) => Object.values(users).find((u) => u.email === email));
  mockMint.mockReturnValue('delegate-token-for-cust-1');
  mockGetLeadListById.mockResolvedValue({ listId: 'list-1', userId: 'cust-1', name: 'Acme prospects' });
  mockGetLeadByEmail.mockResolvedValue(null);
  mockCanDestructive.mockResolvedValue(true);
  mockFollowups.mockResolvedValue({ inheritedDoNotContact: [], doNotContactCheckFailed: 0 });
  mockFetch.mockImplementation(async ({ method }: { method: string }) => (method === 'GET' ? { userId: 'cust-1' } : { leadId: 'lead-1', email: lead.email }));
});
afterEach(() => {
  delete process.env[FLAG];
});

const parse = (result: { content: Array<{ text: string }> }) => JSON.parse(result.content[0].text);

describe('who may act, and on whom', () => {
  beforeEach(() => {
    process.env[FLAG] = 'true';
  });

  it.each([
    ['an unknown customer id', 'cust-404', 'No client account found for "cust-404".'],
    ['an unknown customer email', 'nobody@nowhere.co', 'No client account found for "nobody@nowhere.co".'],
    ['a blank client_id', '   ', 'client_id must be a non-blank string'],
    ['a numeric client_id', 42, 'client_id must be a non-blank string'],
    ['an object client_id', { userId: 'cust-1' }, 'client_id must be a non-blank string'],
  ])('%s is refused: no CRM read, no write, no add audited', async (_name, clientId, message) => {
    for (const dry_run of [true, false]) {
      await expect(executeCrossAccountLeadAdd({ list_id: 'list-1', client_id: clientId, leads: [lead], dry_run }, context)).rejects.toThrow(message);
    }
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockGetLeadListById).not.toHaveBeenCalled();
    expect(mockMint).not.toHaveBeenCalled();
    expect(addAudits()).toEqual([]);
  });

  it('a target that is not a customer account is refused', async () => {
    mockGetUserById.mockImplementation(async (id: string) => (id === 'admin-1' ? ADMIN : { userId: 'staff-1', email: 's@agentweb.pro', roles: ['staff'] }));
    await expect(executeCrossAccountLeadAdd({ list_id: 'list-1', client_id: 'staff-1', leads: [lead] }, context))
      .rejects.toThrow('does not have customer portal access');
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockMint).not.toHaveBeenCalled();
  });

  it.each([
    ['a customer naming another customer', { userId: 'cust-2', agentUserId: 'cust-2' }, 'client_id is admin-only'],
    ['a caller whose account no longer exists', { userId: 'gone-1' }, 'client_id is admin-only'],
    ['a caller with no identity', {}, 'client_id requires an authenticated caller.'],
    ['no context at all', undefined, 'client_id requires an authenticated caller.'],
  ])('%s is refused with the flag on, for a real add and for a preview', async (_name, ctx, message) => {
    for (const dry_run of [true, false]) {
      await expect(executeCrossAccountLeadAdd({ list_id: 'list-1', client_id: 'cust-1', leads: [lead], dry_run }, ctx)).rejects.toThrow(message);
    }
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockGetLeadListById).not.toHaveBeenCalled();
    expect(mockGetLeadByEmail).not.toHaveBeenCalled();
    expect(mockMint).not.toHaveBeenCalled();
    expect(addAudits()).toEqual([]);
  });

  it('the admin check reads the authenticated agent identity, not a userId the context also carries', async () => {
    // agentUserId is the authenticated external caller; a non-admin one must not borrow the admin's userId.
    await expect(executeCrossAccountLeadAdd({ list_id: 'list-1', client_id: 'cust-1', leads: [lead] }, { userId: 'admin-1', agentUserId: 'cust-2' }))
      .rejects.toThrow('client_id is admin-only');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('the flag', () => {
  it.each([undefined, '', 'TRUE', 'True', '1', 'yes', ' true', 'true ', 'false'])('value %j leaves the real add off', async (value) => {
    if (value === undefined) delete process.env[FLAG];
    else process.env[FLAG] = value;
    await expect(executeCrossAccountLeadAdd({ list_id: 'list-1', client_id: 'cust-1', leads: [lead] }, context)).rejects.toThrow(`${FLAG}=true`);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(addAudits().map((e) => e.outcome)).toEqual(['blocked_by_flag']);
  });

  it('a missing dry_run and dry_run:null both mean a real add, so the flag still decides', async () => {
    for (const args of [{}, { dry_run: null }]) {
      await expect(executeCrossAccountLeadAdd({ list_id: 'list-1', client_id: 'cust-1', leads: [lead], ...args }, context)).rejects.toThrow('is disabled');
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('a valid add', () => {
  beforeEach(() => {
    process.env[FLAG] = 'true';
  });

  it('writes one lead to the customer with the delegate token and answers the created lead', async () => {
    const result = await executeCrossAccountLeadAdd(
      { list_id: 'list-1', client_id: 'owner@acme.co', leads: [{ ...lead, company: 'Example', favouriteColour: 'green' }] },
      context,
    );

    expect(parse(result)).toEqual({ leadId: 'lead-1', email: lead.email });
    expect(posts()).toHaveLength(1);
    const post = posts()[0];
    expect(post.path).toBe('/api/crm/lists/list-1/leads');
    expect(post.body).toEqual({ email: lead.email, firstName: 'New', company: 'Example', customFields: { favouriteColour: 'green' } });
    expect(post.context.overrideToken).toBe('delegate-token-for-cust-1');
    expect(post.context.resolvedScope).toEqual({
      caller: { userId: 'admin-1', email: 'admin@agentweb.pro' },
      target: { userId: 'cust-1', email: 'owner@acme.co' },
    });
    // The token is minted for the resolved customer, by the resolved admin.
    expect(mockMint).toHaveBeenCalledTimes(1);
    expect(mockMint.mock.calls[0][0]).toEqual({ userId: 'admin-1', email: 'admin@agentweb.pro' });
    expect(mockMint.mock.calls[0][1]).toBe(CUSTOMER);
    expect(addAudits().map((e) => e.outcome)).toEqual(['planned', 'created']);
    expect(addAudits()[1]).toMatchObject({ actorUserId: 'admin-1', targetUserId: 'cust-1', listId: 'list-1', leadId: 'lead-1', dryRun: false });
  });

  it('the audit trail records the lead email and no other lead field', async () => {
    await executeCrossAccountLeadAdd({ list_id: 'list-1', client_id: 'cust-1', leads: [{ ...lead, phone: '+15550001111', notes: 'private note' }] }, context);
    const trail = JSON.stringify(addAudits());
    expect(trail).toContain(lead.email);
    expect(trail).not.toContain('+15550001111');
    expect(trail).not.toContain('private note');
    expect(trail).not.toContain('delegate-token-for-cust-1');
  });

  it('the list id is escaped in the path', async () => {
    await executeCrossAccountLeadAdd({ list_id: 'list-1/../../admin?x=1', client_id: 'cust-1', leads: [lead] }, context);
    expect(posts()[0].path).toBe('/api/crm/lists/list-1%2F..%2F..%2Fadmin%3Fx%3D1/leads');
  });

  it('a lead that inherits do-not-contact says so; the check runs for the list owner, stamped with the admin', async () => {
    mockFollowups.mockResolvedValue({ inheritedDoNotContact: ['lead-1'], doNotContactCheckFailed: 0 });
    const result = await executeCrossAccountLeadAdd({ list_id: 'list-1', client_id: 'cust-1', leads: [lead] }, context);
    expect(parse(result)).toEqual({ leadId: 'lead-1', email: lead.email, inheritedDoNotContact: true });
    expect(mockFollowups).toHaveBeenCalledWith('list-1', 'cust-1', [{ leadId: 'lead-1', email: lead.email }], { actingUserId: 'admin-1', validate: false });
  });
});

describe('a lead that may not be written is refused before any write, flag on or off', () => {
  it.each([
    ['another owner', { ...lead, userId: 'cust-2' }],
    ['another tenant', { ...lead, tenantId: 'tenant-2' }],
    ['a contact status that un-suppresses', { ...lead, contactStatus: 'active' }],
    ['an unsubscribe flag cleared', { ...lead, unsubscribedFromGroupEmail: false }],
    ['a CRM sync id', { ...lead, hubspot_contact_id: '123' }],
    ['a do-not-contact status on a new lead', { ...lead, status: 'Do Not Contact' }],
    ['no lead', undefined],
    ['two leads', [lead, lead]],
    ['a null lead', [null]],
  ])('%s', async (_name, value) => {
    const leads = Array.isArray(value) || value === undefined ? value : [value];
    for (const flag of ['true', undefined]) {
      if (flag) process.env[FLAG] = flag;
      else delete process.env[FLAG];
      for (const dry_run of [true, false]) {
        await expect(executeCrossAccountLeadAdd({ list_id: 'list-1', client_id: 'cust-1', leads, dry_run }, context)).rejects.toThrow(/manage_leads/);
      }
    }
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockGetLeadListById).not.toHaveBeenCalled();
    expect(addAudits().map((e) => e.outcome)).toEqual(['invalid_payload', 'invalid_payload', 'invalid_payload', 'invalid_payload']);
    expect(addAudits()[0].error).toEqual(expect.any(String));
  });

  it('normalizeAddLeadPayload names the count or type it received', () => {
    expect(() => normalizeAddLeadPayload([])).toThrow('received 0.');
    expect(() => normalizeAddLeadPayload([lead, lead, lead])).toThrow('received 3.');
    expect(() => normalizeAddLeadPayload('a@b.co')).toThrow('received string.');
    expect(() => normalizeAddLeadPayload([['a@b.co']])).toThrow('received an array.');
    expect(() => normalizeAddLeadPayload([7])).toThrow('received number.');
    expect(normalizeAddLeadPayload([lead])).toEqual(lead);
  });

  it('resolveDryRunFlag takes only a real boolean', () => {
    expect(resolveDryRunFlag(undefined)).toBe(false);
    expect(resolveDryRunFlag(null)).toBe(false);
    expect(resolveDryRunFlag(true)).toBe(true);
    expect(resolveDryRunFlag(false)).toBe(false);
    for (const bad of ['true', 'false', 1, 0, {}, []]) {
      expect(() => resolveDryRunFlag(bad)).toThrow('dry_run must be a boolean');
    }
  });
});

describe('the preview', () => {
  it('checks the customer\'s access to the list, not the admin\'s', async () => {
    const result = await executeCrossAccountLeadAdd({ list_id: 'list-1', client_id: 'cust-1', leads: [lead], dry_run: true }, context);
    expect(parse(result)).toEqual({ dryRun: true, wouldSucceed: true, listName: 'Acme prospects' });
    expect(mockCanDestructive).toHaveBeenCalledWith('cust-1', expect.objectContaining({ listId: 'list-1' }));
    expect(mockFetch).not.toHaveBeenCalled();
    expect(addAudits().map((e) => e.outcome)).toEqual(['planned', 'previewed']);
  });

  it('a list the customer cannot edit (another customer\'s list) previews as refused and is never written', async () => {
    mockGetLeadListById.mockResolvedValue({ listId: 'list-9', userId: 'cust-2', name: 'Other co' });
    mockCanDestructive.mockResolvedValue(false);
    const result = await executeCrossAccountLeadAdd({ list_id: 'list-9', client_id: 'cust-1', leads: [lead], dry_run: true }, context);
    expect(parse(result)).toEqual({ dryRun: true, wouldSucceed: false, reason: 'CRM editor access is required.' });
    // The other customer's list name and leads are not read back to the caller.
    expect(JSON.stringify(parse(result))).not.toContain('Other co');
    expect(mockGetLeadByEmail).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(addAudits()[1]).toMatchObject({ outcome: 'previewed', wouldSucceed: false, reason: 'CRM editor access is required.' });
  });

  it('a list that does not exist previews as refused without an access check', async () => {
    mockGetLeadListById.mockResolvedValue(null);
    expect(await previewLeadAdd('cust-1', 'list-404', lead)).toEqual({ wouldSucceed: false, reason: 'Lead list not found' });
    expect(mockCanDestructive).not.toHaveBeenCalled();
    expect(mockGetLeadByEmail).not.toHaveBeenCalled();
  });

  it('an email already in the list is found whatever its case or spacing', async () => {
    mockGetLeadByEmail.mockResolvedValue({ leadId: 'lead-old' });
    expect(await previewLeadAdd('cust-1', 'list-1', { email: '  New.Lead@Example.com ' })).toEqual({
      wouldSucceed: false,
      reason: 'Lead with email "  New.Lead@Example.com " already exists in this list',
      existingLeadId: 'lead-old',
    });
    expect(mockGetLeadByEmail).toHaveBeenCalledWith('list-1', 'new.lead@example.com');
  });

  it.each([[{}], [{ email: '' }], [{ email: 42 }], [{ email: null }]])('a lead without a usable email (%j) skips the duplicate check', async (payload) => {
    expect(await previewLeadAdd('cust-1', 'list-1', payload as Record<string, unknown>)).toEqual({ wouldSucceed: true, listName: 'Acme prospects' });
    expect(mockGetLeadByEmail).not.toHaveBeenCalled();
  });

  it('a preview that fails is audited as failed and rethrown, never answered as a success', async () => {
    mockGetLeadListById.mockRejectedValue(new Error('table read failed'));
    await expect(executeCrossAccountLeadAdd({ list_id: 'list-1', client_id: 'cust-1', leads: [lead], dry_run: true }, context)).rejects.toThrow('table read failed');
    expect(addAudits().map((e) => e.outcome)).toEqual(['planned', 'failed']);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('a write that fails', () => {
  it('is audited as failed and rethrown; the do-not-contact step does not run', async () => {
    process.env[FLAG] = 'true';
    mockFetch.mockRejectedValue(new Error('API POST /api/crm/lists/list-1/leads failed (403): CRM editor access is required.'));
    await expect(executeCrossAccountLeadAdd({ list_id: 'list-1', client_id: 'cust-1', leads: [lead] }, context)).rejects.toThrow('(403)');
    expect(addAudits().map((e) => e.outcome)).toEqual(['planned', 'failed']);
    expect(mockFollowups).not.toHaveBeenCalled();
  });
});
