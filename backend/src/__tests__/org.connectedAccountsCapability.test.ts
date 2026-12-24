/** ENG-3245 — org connected-accounts list reports Meta ads capability status. */
import request from 'supertest';
import express from 'express';
import orgRoutes from '../routes/org';
import { META_ADS_ASSET_ACCESS_MESSAGE, META_ADS_RECONSENT_MESSAGE } from '../utils/metaAdsScope';

// Mutable state shared across mocks
let mockCurrentUser: any = null;
let mockUsers: Record<string, any> = {};
let mockOrgs: Record<string, any> = {};

jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: mockCurrentUser.userId, email: mockCurrentUser.email, isAdmin: false };
    next();
  },
  AuthenticatedRequest: {},
}));

jest.mock('../services/db', () => ({
  userDb: {
    getUserById: jest.fn((userId: string) => Promise.resolve(mockUsers[userId] || null)),
    getUserByEmail: jest.fn((email: string) =>
      Promise.resolve(Object.values(mockUsers).find((u: any) => u.email === email) || null)
    ),
    updateUser: jest.fn((userId: string, updates: any) => {
      if (mockUsers[userId]) Object.assign(mockUsers[userId], updates);
      return Promise.resolve(mockUsers[userId]);
    }),
  },
  orgDb: {
    createOrg: jest.fn((org: any) => { mockOrgs[org.orgId] = org; return Promise.resolve(org); }),
    getOrgById: jest.fn((orgId: string) => Promise.resolve(mockOrgs[orgId] || null)),
    updateOrg: jest.fn((orgId: string, updates: any) => {
      if (mockOrgs[orgId]) Object.assign(mockOrgs[orgId], updates);
      return Promise.resolve(mockOrgs[orgId]);
    }),
    deleteOrg: jest.fn((orgId: string) => { delete mockOrgs[orgId]; return Promise.resolve(); }),
    getOrgMembers: jest.fn((orgId: string) =>
      Promise.resolve(Object.values(mockUsers).filter((u: any) => u.orgId === orgId))
    ),
    getOrgMemberCount: jest.fn((orgId: string) =>
      Promise.resolve(Object.values(mockUsers).filter((u: any) => u.orgId === orgId).length)
    ),
    ORG_MAX_MEMBERS: 5,
  },
}));

jest.mock('../services/emailService', () => ({
  emailService: { sendEmail: jest.fn().mockResolvedValue(undefined) },
}));

let app: express.Application;
const ORG_ID = 'org-abc';
const FAR = 9999999999999;

function metaAccount(tier: 'asset' | 'app') {
  return {
    platform: 'meta',
    account_id: 'act_1',
    account_name: 'Teammate Meta',
    config: {
      account_type: 'ad_account',
      access_token: 'tok',
      token_expires_at: FAR,
      granted_scopes: [],
      ads_scope_revoked_at: '2026-12-01T00:00:00.000Z',
      ...(tier === 'asset' ? { ads_scope_tier: 'asset' } : {}),
    },
    sharedWithOrg: false,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
  };
}

function setup(account: any) {
  mockOrgs = { [ORG_ID]: { orgId: ORG_ID, name: 'Test Org', ownerUserId: 'user-owner', maxMembers: 5, pendingInvites: [], connected_accounts: [] } };
  mockUsers = {
    'user-owner': { userId: 'user-owner', email: 'owner@example.com', displayName: 'Owner', orgId: ORG_ID, orgRole: 'owner', connected_accounts: [] },
    'user-member': { userId: 'user-member', email: 'member@example.com', displayName: 'Member', orgId: ORG_ID, orgRole: 'member', connected_accounts: [account] },
  };
  mockCurrentUser = mockUsers['user-owner'];
  app = express();
  app.use(express.json());
  app.use('/org', orgRoutes);
}

// ENG-3245: an org owner must not see a teammate's refused Meta ad account as
// "Active · Connected" — the org row carries the same status the teammate sees.
describe('GET /org/:orgId/connected-accounts — Meta ads capability (ENG-3245)', () => {
  it('asset tier: refused teammate ad account reads as ad-account-access-needed', async () => {
    setup(metaAccount('asset'));
    const res = await request(app).get(`/org/${ORG_ID}/connected-accounts`);
    expect(res.status).toBe(200);
    const row = res.body.data.find((a: any) => a.account_id === 'act_1');
    expect(row).toMatchObject({
      ads_capable: false,
      capability_warning: META_ADS_ASSET_ACCESS_MESSAGE,
      status: 'disconnected',
      ad_account_access_needed: true,
      expiry_message: 'Ad account access needed — ask an admin to add you in Meta Business Settings',
    });
  });

  it('app tier: refused teammate ad account reads as reconnect required', async () => {
    setup(metaAccount('app'));
    const res = await request(app).get(`/org/${ORG_ID}/connected-accounts`);
    const row = res.body.data.find((a: any) => a.account_id === 'act_1');
    expect(row).toMatchObject({
      ads_capable: false,
      capability_warning: META_ADS_RECONSENT_MESSAGE,
      status: 'disconnected',
      expiry_message: 'Reconnect required — Meta Ads permission not granted',
    });
    expect(row.ad_account_access_needed).toBeUndefined();
  });

  it('leaves non-Meta and unprovable rows without a capability status', async () => {
    setup({ ...metaAccount('app'), platform: 'gmail', config: { account_type: 'personal', access_token: 't', token_expires_at: FAR } });
    const res = await request(app).get(`/org/${ORG_ID}/connected-accounts`);
    const row = res.body.data.find((a: any) => a.account_id === 'act_1');
    expect(row.status).toBeUndefined();
    expect(row.ads_capable).toBeUndefined();
  });

  // ENG-3506: the refresh token is still stored, so only the mark says the login is gone.
  it.each([
    ['google_ads', 'Disconnected — please reconnect'],
    ['meta', 'Disconnected — please reconnect'],
    ['hubspot', 'Reconnect required — HubSpot revoked the token'],
    ['twitter', 'Reconnect required — X revoked the token'],
  ])('a revoked %s login reads as disconnected, as it does in Settings', async (platform, expiry_message) => {
    const config = { account_type: 'oauth', access_token: 't', refresh_token: 'r', token_expires_at: FAR };
    setup({ ...metaAccount('app'), platform, config: { ...config, needs_reconnect: true } });
    const marked = await request(app).get(`/org/${ORG_ID}/connected-accounts`);
    expect(marked.body.data.find((a: any) => a.account_id === 'act_1')).toMatchObject({ status: 'disconnected', expiry_message });

    setup({ ...metaAccount('app'), platform, config });
    const healthy = await request(app).get(`/org/${ORG_ID}/connected-accounts`);
    expect(healthy.body.data.find((a: any) => a.account_id === 'act_1').status).toBeUndefined();
  });

  it('ENG-3624: a Meta ad account with a revoked login keeps its missing ads permission in the row', async () => {
    const account = metaAccount('asset');
    setup({ ...account, config: { ...account.config, needs_reconnect: true } });
    const res = await request(app).get(`/org/${ORG_ID}/connected-accounts`);
    const row = res.body.data.find((a: any) => a.account_id === 'act_1');
    expect(row).toMatchObject({ status: 'disconnected', expiry_message: 'Disconnected — please reconnect', ads_capable: false });
    expect(row.ad_account_access_needed).toBeUndefined(); // only a new login helps, not an ad account admin
  });

  it('attio needs_reconnect is a missing webhook permission, not a dead login', async () => {
    setup({ ...metaAccount('app'), platform: 'attio', config: { account_type: 'oauth', access_token: 't', needs_reconnect: true } });
    const res = await request(app).get(`/org/${ORG_ID}/connected-accounts`);
    expect(res.body.data.find((a: any) => a.account_id === 'act_1').status).toBeUndefined();
  });
});
