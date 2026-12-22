/**
 * ENG-1158 — a Meta ad account that cannot read ads data must not be shown to
 * its owner as a healthy "Connected" account.
 *
 * Production shape (account 922903076601160): the OAuth token is unexpired, so
 * every status signal the Settings page had said "active", while every ads read
 * had been failing since the ads grant was recorded as revoked. Scheduled
 * reporting produced zero data for days and the only surface that knew was the
 * run output. These tests pin the Connected Accounts payload: a connection whose
 * ads grant is authoritatively missing reports as needing reconnection, carries
 * the reason, and — critically — an unprovable legacy record does NOT.
 */
// metaAccountCredentials is mocked below, before any import that would trigger
// it (jest.mock is hoisted above imports). Without this, routes/connectedAccounts.ts
// pulls in the real chain — metaAccountCredentials -> metaTokenRefresh -> metaService
// -> config/integrations -> utils/secretsManager — whose module body constructs a real
// `new AWS.SecretsManager()` at load time. That throws under this project's
// jest/ts-jest combination regardless of whether a test exercises Meta credentials at
// all (same test-harness-only artifact as the @slack/web-api mock in jest.config.js;
// see the identical fix already applied in connectedAccounts.test.ts).
const mockAssertOwnedMetaPixel = jest.fn();
jest.mock('../services/metaAccountCredentials', () => ({
  assertOwnedMetaPixel: (...a: any[]) => mockAssertOwnedMetaPixel(...a),
}));

const mockOrphanTableMethods = {
  put: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) }),
  get: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) }),
  delete: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) }),
};
jest.mock('aws-sdk', () => ({
  config: { update: jest.fn() },
  DynamoDB: {
    DocumentClient: jest.fn(() => mockOrphanTableMethods),
  },
}));

import request from 'supertest';
import express from 'express';
import connectedAccountsRouter from '../routes/connectedAccounts';
import * as connectedAccountsDb from '../services/connectedAccountsDb';
import { getTokenStatus } from '../utils/tokenUtils';
import { META_ADS_RECONSENT_MESSAGE } from '../utils/metaAdsScope';

jest.mock('axios');
jest.mock('../services/connectedAccountsDb');
jest.mock('../services/db', () => ({
  userDb: { getUserById: jest.fn() },
  orgDb: { getOrgById: jest.fn() },
  crmDb: { getLeadListById: jest.fn() },
}));
jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'test_user_id' };
    next();
  },
}));
jest.mock('../utils/tokenUtils', () => ({
  getTokenStatus: jest.fn().mockReturnValue('active'),
  formatExpiryMessage: jest.fn().mockReturnValue('Expires in 30 days'),
}));
jest.mock('../services/linkedInOutreachService', () => ({
  linkedInOutreachService: {
    getStatusesForAccounts: jest.fn().mockResolvedValue(new Map()),
    deleteAccount: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('../services/fathomApiService', () => ({
  FathomApiService: jest.fn().mockImplementation(() => ({
    validateApiKey: jest.fn().mockResolvedValue(true),
    deleteWebhook: jest.fn().mockResolvedValue(undefined),
  })),
}));
jest.mock('../services/subscriptionService', () => ({
  getAllowedConnectedAccounts: jest.fn().mockResolvedValue([]),
}));
jest.mock('../routes/calendlyAuth', () => ({ refreshCalendlyAccessToken: jest.fn() }));
jest.mock('../services/asyncJobQueue', () => ({
  enqueueJob: jest.fn(),
  updateJobPayload: jest.fn(),
  registerProcessor: jest.fn(),
}));

const app = express();
app.use(express.json());
app.use('/api/oauth', connectedAccountsRouter);

const metaAdAccount = (config: Record<string, unknown>) => ({
  platform: 'meta',
  account_id: '922903076601160',
  account_name: 'AgentWeb',
  userId: 'test_user_id',
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  config: {
    account_type: 'ad_account',
    ad_account_id: '922903076601160',
    access_token: 'token',
    // Unexpired — the whole point: token health says nothing about ads capability.
    token_expires_at: Date.now() + 30 * 24 * 60 * 60 * 1000,
    ...config,
  },
});

const listAccounts = async () => {
  const response = await request(app).get('/api/oauth/connected-accounts');
  expect(response.status).toBe(200);
  return response.body.accounts[0];
};

describe('GET /connected-accounts — Meta Ads capability (ENG-1158)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('marks an ad account whose ads grant was recorded as revoked as needing reconnection', async () => {
    (connectedAccountsDb.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([
      metaAdAccount({ granted_scopes: [], ads_scope_revoked_at: '2026-07-31T07:00:21.688Z' }),
    ]);

    const account = await listAccounts();

    expect(account.status).toBe('disconnected');
    expect(account.expiry_message).toMatch(/reconnect/i);
    expect(account.expiry_message).toMatch(/ads/i);
  });

  it('ENG-3241: an ad-account access refusal does not tell the owner that reconnecting fixes it', async () => {
    (connectedAccountsDb.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([
      metaAdAccount({ granted_scopes: [], ads_scope_revoked_at: '2026-08-14T20:13:02.400Z', ads_scope_tier: 'asset' }),
    ]);

    const account = await listAccounts();

    // Still disconnected, so the row keeps its action (a login that has access can be connected).
    expect(account.status).toBe('disconnected');
    expect(account.expiry_message).toBe('Ad account access needed — ask an admin to add you in Meta Business Settings');
    expect(account.capability_warning).toContain('Reconnecting will not fix this');
    expect(account.ad_account_access_needed).toBe(true);
  });

  it('ENG-3241: an app-permission refusal still asks for a reconnect', async () => {
    (connectedAccountsDb.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([
      metaAdAccount({ granted_scopes: [], ads_scope_revoked_at: '2026-08-14T20:13:02.400Z', ads_scope_tier: 'oauth' }),
    ]);

    const account = await listAccounts();

    expect(account.expiry_message).toBe('Reconnect required — Meta Ads permission not granted');
    expect(account).not.toHaveProperty('ad_account_access_needed');
  });

  it('ENG-3241: declined permissions outrank a recorded asset tier', async () => {
    (connectedAccountsDb.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([
      metaAdAccount({ ads_scope_tier: 'asset', declined_required_permissions: ['ads_read'] }),
    ]);

    const account = await listAccounts();

    expect(account.expiry_message).toBe('Reconnect required — Meta Ads permission not granted');
    expect(account).not.toHaveProperty('ad_account_access_needed');
  });

  it('ENG-3241: an expired token on an asset-tier refusal still says to reconnect', async () => {
    (getTokenStatus as jest.Mock).mockImplementationOnce(jest.requireActual('../utils/tokenUtils').getTokenStatus);
    (connectedAccountsDb.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([
      metaAdAccount({
        granted_scopes: [],
        ads_scope_revoked_at: '2026-08-14T20:13:02.400Z',
        ads_scope_tier: 'asset',
        token_expires_at: Date.now() - 1000,
      }),
    ]);

    const account = await listAccounts();

    expect(account.status).toBe('disconnected');
    expect(account.expiry_message).toBe('Reconnect required — Meta Ads permission not granted');
    expect(account).not.toHaveProperty('ad_account_access_needed');
  });

  it('ENG-3241: a failed permissions check outranks a recorded asset tier', async () => {
    (connectedAccountsDb.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([
      metaAdAccount({
        granted_scopes: [],
        ads_scope_revoked_at: '2026-08-14T20:13:02.400Z',
        ads_scope_tier: 'asset',
        meta_oauth_health_error: 'permissions unavailable',
      }),
    ]);

    const account = await listAccounts();

    expect(account.expiry_message).toBe('Reconnect required — Meta Ads permission not granted');
    expect(account.capability_warning).toContain('permissions unavailable');
    expect(account).not.toHaveProperty('ad_account_access_needed');
  });

  it('carries the actionable reason so the UI can explain what to approve', async () => {
    (connectedAccountsDb.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([
      metaAdAccount({ granted_scopes: ['pages_show_list'] }),
    ]);

    const account = await listAccounts();

    expect(account.ads_capable).toBe(false);
    expect(account.capability_warning).toBe(META_ADS_RECONSENT_MESSAGE);
  });

  it('leaves a capable ad account fully active and unannotated by any warning', async () => {
    (connectedAccountsDb.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([
      metaAdAccount({ granted_scopes: ['ads_read', 'pages_show_list'] }),
    ]);

    const account = await listAccounts();

    expect(account.status).toBe('active');
    expect(account.ads_capable).toBe(true);
    expect(account.capability_warning).toBeUndefined();
  });

  it('never accuses a legacy record we cannot prove either way', async () => {
    // `scopes` holds what we REQUESTED, not what Meta granted — reading it as a
    // capability signal would flag exactly the connections that work fine.
    (connectedAccountsDb.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([
      metaAdAccount({ scopes: ['ads_read', 'ads_management'] }),
    ]);

    const account = await listAccounts();

    expect(account.status).toBe('active');
    expect(account.ads_capable).toBeUndefined();
    expect(account.capability_warning).toBeUndefined();
  });

  it('does not annotate non-ads Meta connections (an Instagram business account)', async () => {
    (connectedAccountsDb.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([
      {
        ...metaAdAccount({ granted_scopes: ['pages_show_list'] }),
        config: {
          account_type: 'instagram_business',
          access_token: 'token',
          token_expires_at: Date.now() + 1000000,
          granted_scopes: ['pages_show_list'],
        },
      },
    ]);

    const account = await listAccounts();

    expect(account.status).toBe('active');
    expect(account.ads_capable).toBeUndefined();
    expect(account.capability_warning).toBeUndefined();
  });

  it('ENG-2822: wrong-Page access keeps a read-capable account connected with the Page-specific reason', async () => {
    // FlatFee 462458168257715: ads scopes granted, nothing declined, but the user
    // cannot access the Page its ads already use. Reads work; only creates need the Page.
    (connectedAccountsDb.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([
      metaAdAccount({
        granted_scopes: ['ads_read', 'ads_management', 'pages_show_list'],
        declined_required_permissions: [],
        has_meta_pages: false,
        existing_ads_page_id: '100335622083559',
      }),
    ]);

    const account = await listAccounts();

    expect(account.status).toBe('active');
    expect(account.ads_capable).toBe(true);
    expect(account.can_create_ads).toBe(false);
    expect(account.expiry_message).toContain('100335622083559');
    expect(account.expiry_message).not.toMatch(/permission not granted/i);
  });

  it('ENG-2822: a Page-gapped account with an expired token still reports expired', async () => {
    (connectedAccountsDb.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([
      metaAdAccount({
        granted_scopes: ['ads_read', 'ads_management'],
        has_meta_pages: false,
        token_expires_at: Date.now() - 24 * 60 * 60 * 1000,
      }),
    ]);
    const { getTokenStatus } = jest.requireMock('../utils/tokenUtils');
    (getTokenStatus as jest.Mock).mockReturnValueOnce('expired').mockReturnValueOnce('expired');

    const account = await listAccounts();

    expect(account.status).toBe('expired');
  });

  it('ENG-2822: unknown ads scope with no Page stays disconnected', async () => {
    (connectedAccountsDb.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([
      metaAdAccount({ has_meta_pages: false }),
    ]);

    const account = await listAccounts();

    expect(account.status).toBe('disconnected');
    expect(account.ads_capable).toBe(false);
    expect(account.expiry_message).toBe('Reconnect required — Meta Ads permission not granted');
  });
});
