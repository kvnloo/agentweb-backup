/**
 * ENG-2491: the StackAdapt token is per org and looked up strictly by the caller's org. Uses the real
 * getAccountsWithOwnerIncludingOrgShared (connectedAccountsDb) over an in-memory two-org user store, and real
 * encryption, so org scoping and owner binding are exercised end to end.
 */
const users = new Map<string, any>();
// What a consistent read sees when it differs from the (eventually consistent) index read and member list: a user
// who just left or switched org is still listed under the old org for a while.
const consistent = new Map<string, any>();
jest.mock('../../db', () => ({
  userDb: {
    getUserById: jest.fn(async (id: string) => users.get(id) ?? null),
    getUserByIdConsistent: jest.fn(async (id: string) => consistent.get(id) ?? users.get(id)),
    updateUser: jest.fn(async (id: string, patch: any) => { users.set(id, { ...users.get(id), ...patch }); }),
  },
  orgDb: {
    getOrgMembers: jest.fn(async (orgId: string) => [...users.values()].filter((u) => u.orgId === orgId)),
  },
}));
jest.mock('../../metaPixelsCache', () => ({ invalidateCachedPixels: jest.fn() }));
jest.mock('../../serverSignalEmitter', () => ({ emitAppSignal: jest.fn() }));

import { encryptPassword } from '../../../utils/crypto';
import { createAccount } from '../../connectedAccountsDb';
import { hasStackAdaptConnection, resolveStackAdapt, stackAdaptAccountId, teammateStackAdaptConnections } from '../stackadaptConnection';
import { executeStackAdaptReportingTool } from '../stackadaptTool';

const TOKEN_A = 'sa_ORG_A_secret_token_1111';
const TOKEN_B = 'sa_ORG_B_secret_token_2222';

// Saves a row the way POST /connect does: shared with, and bound to, the connector's org.
async function connect(userId: string, token: string, orgId: string | undefined = users.get(userId)?.orgId) {
  await createAccount(userId, 'stackadapt', {
    account_id: stackAdaptAccountId(userId),
    account_name: 'StackAdapt',
    config: {
      account_type: 'api_key', access_token: encryptPassword(token, userId), token_expires_at: 0, advertiser_count: 1,
      ...(orgId ? { org_id: orgId } : {}),
    } as any,
  }, orgId ? { shareWithOrg: true } : { resetSharing: true });
}

const rowOf = (userId: string) => users.get(userId).connected_accounts.find((a: any) => a.platform === 'stackadapt');

function okFetch() {
  return jest.fn().mockResolvedValue({
    status: 200, ok: true, headers: { get: () => null },
    json: async () => ({ data: { advertisers: { nodes: [{ id: '1', name: 'Adv' }] } } }),
  });
}

beforeEach(async () => {
  users.clear();
  consistent.clear();
  users.set('a-owner', { userId: 'a-owner', orgId: 'org-A', connected_accounts: [] });
  users.set('a-member', { userId: 'a-member', orgId: 'org-A', connected_accounts: [] });
  users.set('b-owner', { userId: 'b-owner', orgId: 'org-B', connected_accounts: [] });
  users.set('b-member', { userId: 'b-member', orgId: 'org-B', connected_accounts: [] });
  users.set('c-member', { userId: 'c-member', orgId: 'org-C', connected_accounts: [] });
  users.set('no-org', { userId: 'no-org', connected_accounts: [] });
  await connect('a-owner', TOKEN_A);
  await connect('b-owner', TOKEN_B);
});

describe('StackAdapt token lookup is scoped to the caller org (ENG-2491)', () => {
  it('stores the token encrypted, shared with and bound to the org', () => {
    const row = rowOf('a-owner');
    expect(row.sharedWithOrg).toBe(true);
    expect(row.config.org_id).toBe('org-A');
    expect(JSON.stringify(row)).not.toContain(TOKEN_A);
  });

  it("a member of org A uses org A's token, never org B's", async () => {
    const r = await resolveStackAdapt('a-member');
    expect(r).toMatchObject({ ok: true, token: TOKEN_A, ownerUserId: 'a-owner' });
  });

  it("a member of org B uses org B's token, never org A's", async () => {
    const r = await resolveStackAdapt('b-member');
    expect(r).toMatchObject({ ok: true, token: TOKEN_B, ownerUserId: 'b-owner' });
  });

  it('an org without a connection (and a user with no org) cannot use any other org token', async () => {
    expect(await resolveStackAdapt('c-member')).toMatchObject({ ok: false, reason: 'not_connected' });
    expect(await resolveStackAdapt('no-org')).toMatchObject({ ok: false, reason: 'not_connected' });
    expect(await hasStackAdaptConnection('c-member')).toBe(false);
    expect(await hasStackAdaptConnection('b-member')).toBe(true);
  });

  it('the tool sends org B a request carrying only org B token, and never returns either token', async () => {
    const fetchB = okFetch();
    const out = await executeStackAdaptReportingTool({ action: 'list_advertisers' }, { userId: 'b-member' }, { fetchImpl: fetchB as any });
    expect(out.success).toBe(true);
    expect(fetchB.mock.calls[0][1].headers.Authorization).toBe(`Bearer ${TOKEN_B}`);
    expect(JSON.stringify(fetchB.mock.calls)).not.toContain(TOKEN_A);
    expect(JSON.stringify(out)).not.toContain(TOKEN_B);
  });

  it('a caller in an org with no connection gets not_connected and no request is made', async () => {
    const fetchImpl = okFetch();
    const out = await executeStackAdaptReportingTool({ action: 'list_advertisers' }, { userId: 'c-member' }, { fetchImpl: fetchImpl as any });
    expect(out).toMatchObject({ success: false, error_type: 'not_connected' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("a token copied onto another user's record is refused (the ciphertext is bound to its owner)", async () => {
    const stolen = users.get('b-owner').connected_accounts[0].config.access_token;
    users.get('c-member').connected_accounts = [{
      platform: 'stackadapt', account_id: stackAdaptAccountId('c-member'), account_name: 'StackAdapt', sharedWithOrg: true,
      config: { account_type: 'api_key', access_token: stolen, token_expires_at: 0, org_id: 'org-C' },
    }];
    expect(await resolveStackAdapt('c-member')).toMatchObject({ ok: false, reason: 'key_unreadable' });
  });

  it('maps a rejected token to an unauthorized result without the token in it', async () => {
    const reject = jest.fn().mockResolvedValue({ status: 401, ok: false, headers: { get: () => null }, json: async () => ({}) });
    const out = await executeStackAdaptReportingTool({ action: 'list_advertisers' }, { userId: 'a-member' }, { fetchImpl: reject as any });
    expect(out).toMatchObject({ success: false, error_type: 'unauthorized' });
    expect(JSON.stringify(out)).not.toContain(TOKEN_A);
  });

  it('scrubs the token from any error the tool returns or logs, whatever produced it', async () => {
    const reporting = require('../stackadaptReporting');
    const { StackAdaptError } = require('../stackadaptGraphqlClient');
    const spy = jest.spyOn(reporting, 'runStackAdaptAction');
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      spy.mockRejectedValueOnce(new StackAdaptError(`upstream echoed ${TOKEN_A}`, 'api_error'));
      const known = await executeStackAdaptReportingTool({ action: 'list_advertisers' }, { userId: 'a-member' });
      expect(known).toMatchObject({ success: false, error_type: 'api_error' });
      expect(JSON.stringify(known)).not.toContain(TOKEN_A);

      spy.mockRejectedValueOnce(new Error(`socket closed for ${TOKEN_A}`));
      const unknown = await executeStackAdaptReportingTool({ action: 'list_advertisers' }, { userId: 'a-member' });
      expect(unknown).toMatchObject({ success: false, error_type: 'api_error' });
      expect(JSON.stringify(unknown)).not.toContain(TOKEN_A);
      expect(log).toHaveBeenCalled();
      expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN_A);
    } finally {
      spy.mockRestore();
      log.mockRestore();
    }
  });

  it('maps a 429 to rate_limited', async () => {
    const limited = jest.fn().mockResolvedValue({ status: 429, ok: false, headers: { get: () => '12' }, json: async () => ({}) });
    const out = await executeStackAdaptReportingTool({ action: 'list_advertisers' }, { userId: 'a-member' }, { fetchImpl: limited as any });
    expect(out).toMatchObject({ success: false, error_type: 'rate_limited', retry_after_seconds: 12 });
  });
});

describe('StackAdapt sharing is bound to the org it was connected for', () => {
  it('when the connector leaves the org, no one can use it any more, the connector included', async () => {
    // The member list may still show them for a while; the consistent read is what counts.
    consistent.set('a-owner', { userId: 'a-owner', connected_accounts: users.get('a-owner').connected_accounts });
    expect(await resolveStackAdapt('a-member')).toMatchObject({ ok: false, reason: 'not_connected' });
    expect(await hasStackAdaptConnection('a-member')).toBe(false);
    expect(await resolveStackAdapt('a-owner')).toMatchObject({ ok: false, reason: 'not_connected' });
    expect(await hasStackAdaptConnection('a-owner')).toBe(false);
  });

  it('when the connector switches org, neither the old org, the new one, nor the connector can use it', async () => {
    users.set('a-owner', { ...users.get('a-owner'), orgId: 'org-C' });
    expect(await resolveStackAdapt('a-member')).toMatchObject({ ok: false, reason: 'not_connected' });
    expect(await resolveStackAdapt('c-member')).toMatchObject({ ok: false, reason: 'not_connected' });
    expect(await resolveStackAdapt('a-owner')).toMatchObject({ ok: false, reason: 'not_connected' });
  });

  it("a connector who switched org uses the new org's connection, not their old org's row", async () => {
    users.set('b-owner', { ...users.get('b-owner'), orgId: 'org-A' });
    expect(await resolveStackAdapt('b-owner')).toMatchObject({ ok: true, token: TOKEN_A, ownerUserId: 'a-owner' });
  });

  it('a caller with no org never gets a teammate connection, even an unbound one whose owner has no org either', async () => {
    // Both are still listed under org-D by the eventually consistent read, but neither is in an org any more.
    users.set('x-owner', { userId: 'x-owner', connected_accounts: [] });
    await connect('x-owner', TOKEN_B);
    expect(rowOf('x-owner').config.org_id).toBeUndefined();
    rowOf('x-owner').sharedWithOrg = true;
    users.set('x-owner', { ...users.get('x-owner'), orgId: 'org-D' });
    users.set('x-member', { userId: 'x-member', orgId: 'org-D', connected_accounts: [] });
    consistent.set('x-owner', { userId: 'x-owner', connected_accounts: users.get('x-owner').connected_accounts });
    consistent.set('x-member', { userId: 'x-member', connected_accounts: [] });
    expect(await teammateStackAdaptConnections('x-member')).toEqual([]);
    expect(await resolveStackAdapt('x-member')).toMatchObject({ ok: false, reason: 'not_connected' });
  });

  it('a caller who just left the org cannot use it, even while still listed as a member', async () => {
    consistent.set('a-member', { userId: 'a-member', connected_accounts: [] });
    expect(await resolveStackAdapt('a-member')).toMatchObject({ ok: false, reason: 'not_connected' });
  });

  it('a row with no org id is used only by its owner, and only while the owner has no org', async () => {
    users.set('no-org-2', { userId: 'no-org-2', connected_accounts: [] });
    await connect('no-org-2', TOKEN_A, undefined);
    expect(rowOf('no-org-2').sharedWithOrg).toBe(false);
    expect(await resolveStackAdapt('no-org-2')).toMatchObject({ ok: true, token: TOKEN_A });
    // Even if the row ends up shared and its owner joins an org, it is not bound to that org.
    rowOf('no-org-2').sharedWithOrg = true;
    users.set('no-org-2', { ...users.get('no-org-2'), orgId: 'org-C' });
    expect(await resolveStackAdapt('c-member')).toMatchObject({ ok: false, reason: 'not_connected' });
    expect(await resolveStackAdapt('no-org-2')).toMatchObject({ ok: false, reason: 'not_connected' });
  });

  it('a row bound to a different org is not used in the org its owner is in now', async () => {
    rowOf('b-owner').config.org_id = 'org-C';
    expect(await resolveStackAdapt('b-member')).toMatchObject({ ok: false, reason: 'not_connected' });
  });

  it('a row that is not shared with the org is not used by teammates', async () => {
    rowOf('a-owner').sharedWithOrg = false;
    expect(await resolveStackAdapt('a-member')).toMatchObject({ ok: false, reason: 'not_connected' });
  });

  it('two usable teammate connections are refused as ambiguous, without picking one', async () => {
    users.set('a-other', { userId: 'a-other', orgId: 'org-A', connected_accounts: [] });
    await connect('a-other', TOKEN_B);
    const r = await resolveStackAdapt('a-member');
    expect(r).toMatchObject({ ok: false, reason: 'ambiguous' });
    expect(JSON.stringify(r)).not.toContain(TOKEN_A);
    expect(JSON.stringify(r)).not.toContain(TOKEN_B);
  });

  it('teammateStackAdaptConnections lists only connections usable in the caller org (what connect refuses on)', async () => {
    expect((await teammateStackAdaptConnections('a-member')).map((a) => a.userId)).toEqual(['a-owner']);
    expect(await teammateStackAdaptConnections('a-owner')).toEqual([]);
    expect(await teammateStackAdaptConnections('c-member')).toEqual([]);
    expect(await teammateStackAdaptConnections('no-org')).toEqual([]);
  });

  it("the caller's own connection wins over a teammate's", async () => {
    await connect('a-member', TOKEN_B);
    expect(await resolveStackAdapt('a-member')).toMatchObject({ ok: true, token: TOKEN_B, ownerUserId: 'a-member' });
  });
});

describe("Emma's registration (ENG-2491)", () => {
  it('registers call_stackadapt_reporting_api read-only with the shared definition', async () => {
    await import('../../../emma/stackadaptTools');
    const { emmaToolRegistry } = await import('../../../emma/registry');
    const tool = emmaToolRegistry.getTool('call_stackadapt_reporting_api');
    expect(tool?.readOnly).toBe(true);
    expect(tool?.definition.inputSchema.properties.action.enum).toEqual(
      ['list_advertisers', 'list_campaigns', 'campaign_stats', 'line_item_stats', 'creative_stats'],
    );
  });
});
