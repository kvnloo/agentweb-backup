/**
 * ENG-2491: the StackAdapt token is per org and looked up strictly by the caller's org. Uses the real
 * getAccountsWithOwnerIncludingOrgShared (connectedAccountsDb) over an in-memory two-org user store, and real
 * encryption, so org scoping and owner binding are exercised end to end.
 */
const users = new Map<string, any>();
jest.mock('../../db', () => ({
  userDb: {
    getUserById: jest.fn(async (id: string) => users.get(id) ?? null),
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
import { hasStackAdaptConnection, resolveStackAdapt, stackAdaptAccountId } from '../stackadaptConnection';
import { executeStackAdaptReportingTool } from '../stackadaptTool';

const TOKEN_A = 'sa_ORG_A_secret_token_1111';
const TOKEN_B = 'sa_ORG_B_secret_token_2222';

async function connect(userId: string, token: string) {
  await createAccount(userId, 'stackadapt', {
    account_id: stackAdaptAccountId(userId),
    account_name: 'StackAdapt',
    config: { account_type: 'api_key', access_token: encryptPassword(token, userId), token_expires_at: 0, advertiser_count: 1 } as any,
  }, { shareWithOrg: true });
}

function okFetch() {
  return jest.fn().mockResolvedValue({
    status: 200, ok: true, headers: { get: () => null },
    json: async () => ({ data: { advertisers: { nodes: [{ id: '1', name: 'Adv' }] } } }),
  });
}

beforeEach(async () => {
  users.clear();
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
  it('stores the token encrypted and shared with the org', () => {
    const row = users.get('a-owner').connected_accounts[0];
    expect(row.platform).toBe('stackadapt');
    expect(row.sharedWithOrg).toBe(true);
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
      config: { account_type: 'api_key', access_token: stolen, token_expires_at: 0 },
    }];
    expect(await resolveStackAdapt('c-member')).toMatchObject({ ok: false, reason: 'key_unreadable' });
  });

  it('maps a rejected token to an unauthorized result without the token in it', async () => {
    const reject = jest.fn().mockResolvedValue({ status: 401, ok: false, headers: { get: () => null }, json: async () => ({}) });
    const out = await executeStackAdaptReportingTool({ action: 'list_advertisers' }, { userId: 'a-member' }, { fetchImpl: reject as any });
    expect(out).toMatchObject({ success: false, error_type: 'unauthorized' });
    expect(JSON.stringify(out)).not.toContain(TOKEN_A);
  });

  it('maps a 429 to rate_limited', async () => {
    const limited = jest.fn().mockResolvedValue({ status: 429, ok: false, headers: { get: () => '12' }, json: async () => ({}) });
    const out = await executeStackAdaptReportingTool({ action: 'list_advertisers' }, { userId: 'a-member' }, { fetchImpl: limited as any });
    expect(out).toMatchObject({ success: false, error_type: 'rate_limited', retry_after_seconds: 12 });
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
