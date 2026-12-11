import express from 'express';
import request from 'supertest';
import connectedAccountsRouter from '../connectedAccounts';
import * as connectedAccountsDb from '../../services/connectedAccountsDb';
import { NON_EXPIRING_TOKEN_TIMESTAMP } from '../../utils/tokenUtils';

/**
 * Lemlist in the shared connected-accounts routes. Two things are pinned here:
 *  - the list shows a key Lemlist rejected as "Reconnect required", never as connected;
 *  - removing a Lemlist connection takes AgentWeb's webhooks off the customer's team, and the Lemlist runtime (CRM, alert and e-mail services)
 *    is loaded ONLY then: removing any other connection must not load it, because it is a heavy import that other suites do not mock.
 */

jest.mock('../../middleware/auth', () => ({
  authenticateToken: jest.fn((req: any, _res: any, next: any) => {
    req.user = { userId: 'user-123' };
    next();
  }),
}));

jest.mock('../../services/connectedAccountsDb', () => ({
  createAccount: jest.fn(),
  deleteAccount: jest.fn(),
  deleteAccountById: jest.fn(),
  getAccountsByUserId: jest.fn(),
  getAccountsWithOwnerIncludingOrgShared: jest.fn(),
  getAccountByPlatform: jest.fn(),
  updateAccountConfig: jest.fn(),
}));

jest.mock('../../services/db', () => ({
  userDb: { getUserById: jest.fn().mockResolvedValue({ userId: 'user-123' }) },
  orgDb: { getOrgById: jest.fn() },
  crmDb: { getLeadListById: jest.fn() },
}));

jest.mock('../../services/fathomApiService', () => ({ FathomApiService: jest.fn() }));
jest.mock('../../services/linkedInOutreachService', () => ({
  linkedInOutreachService: { deleteAccount: jest.fn(), getStatusesForAccounts: jest.fn().mockResolvedValue(new Map()) },
}));

const mockSmartleadCleanup = jest.fn();
jest.mock('../../services/smartleadEventCleanup', () => ({
  prepareSmartleadEventCleanup: (...a: any[]) => mockSmartleadCleanup(...a),
}));

// The factory runs when the module is first required, so the counter says whether the Lemlist runtime was ever loaded. It lives on `global`
// because the factory can run while the router is still being imported, before any `let` of this file is initialised.
const loads = () => (global as any).__lemlistRuntimeLoads as number;
const mockPrepareLemlistCleanup = jest.fn(); // removeLemlistWebhooksBeforeDisconnect: takes the webhooks off and waits for it (at most 10 seconds in all)
jest.mock('../../services/lemlistRuntime', () => {
  (global as any).__lemlistRuntimeLoads = ((global as any).__lemlistRuntimeLoads ?? 0) + 1;
  return { removeLemlistWebhooksBeforeDisconnect: (...a: any[]) => mockPrepareLemlistCleanup(...a) };
});

const flush = () => new Promise(resolve => setImmediate(resolve));

const lemlistRow = (config: Record<string, any> = {}) => ({
  platform: 'lemlist',
  account_id: 'lemlist-user-123',
  account_name: 'Lemlist',
  userId: 'user-123',
  config: { account_type: 'api_key', access_token: 'ciphertext', token_expires_at: NON_EXPIRING_TOKEN_TIMESTAMP, team_id: 'tea_1', ...config },
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
});

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/oauth', connectedAccountsRouter);
  return app;
}

// A router loaded into an empty module registry, so what it imports (at load time or later, lazily) is counted from zero. Mock factories run
// again after jest.resetModules(), which is what the load counter relies on.
function loadFreshApp() {
  jest.resetModules();
  (global as any).__lemlistRuntimeLoads = 0;
  const freshRouter = require('../connectedAccounts').default;
  const db = require('../../services/connectedAccountsDb');
  const app = express();
  app.use(express.json());
  app.use('/api/oauth', freshRouter);
  return { app, db };
}

describe('GET /api/oauth/connected-accounts for Lemlist', () => {
  beforeEach(() => jest.clearAllMocks());

  it('shows a working key as connected, with no secret in the row', async () => {
    (connectedAccountsDb.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([lemlistRow()]);
    const res = await request(makeApp()).get('/api/oauth/connected-accounts');
    expect(res.status).toBe(200);
    const row = res.body.accounts.find((a: any) => a.platform === 'lemlist');
    expect(row).toMatchObject({ status: 'active', owned: true });
    expect(JSON.stringify(res.body)).not.toContain('ciphertext');
  });

  it('shows a key Lemlist rejected as needing reconnect, never as connected', async () => {
    (connectedAccountsDb.getAccountsWithOwnerIncludingOrgShared as jest.Mock).mockResolvedValue([lemlistRow({ needs_reconnect: true })]);
    const res = await request(makeApp()).get('/api/oauth/connected-accounts');
    const row = res.body.accounts.find((a: any) => a.platform === 'lemlist');
    expect(row.status).toBe('disconnected');
    expect(row.expiryMessage ?? JSON.stringify(row)).toMatch(/Reconnect required .* Lemlist rejected the API key/);
    expect(JSON.stringify(res.body)).not.toContain('ciphertext');
  });
});

describe('removing a connection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('removing the Lemlist connection takes the webhooks off FIRST (waited for) and only then deletes the stored row', async () => {
    const order: string[] = [];
    mockPrepareLemlistCleanup.mockImplementation(async () => { order.push('webhooks'); return 'done'; });
    (connectedAccountsDb.deleteAccount as jest.Mock).mockImplementation(async () => { order.push('delete'); });

    const res = await request(makeApp()).delete('/api/oauth/connected-accounts/lemlist');

    expect(res.status).toBe(200);
    expect(mockPrepareLemlistCleanup).toHaveBeenCalledWith('user-123', 'lemlist-user-123');
    expect(connectedAccountsDb.deleteAccount).toHaveBeenCalledWith('user-123', 'lemlist');
    expect(order).toEqual(['webhooks', 'delete']);
    expect(mockSmartleadCleanup).not.toHaveBeenCalled();
  });

  it('removing the Lemlist connection by id does the same, for the caller\'s own connection', async () => {
    const order: string[] = [];
    mockPrepareLemlistCleanup.mockImplementation(async () => { order.push('webhooks'); return 'done'; });
    (connectedAccountsDb.deleteAccountById as jest.Mock).mockImplementation(async () => { order.push('delete'); });

    const res = await request(makeApp()).delete('/api/oauth/connected-accounts/lemlist/lemlist-user-123');

    expect(res.status).toBe(200);
    expect(mockPrepareLemlistCleanup).toHaveBeenCalledWith('user-123', 'lemlist-user-123');
    expect(connectedAccountsDb.deleteAccountById).toHaveBeenCalledWith('user-123', 'lemlist', 'lemlist-user-123');
    expect(order).toEqual(['webhooks', 'delete']);
  });

  it('a Lemlist connection id that is not the caller\'s own is removed (or not) without touching anyone\'s webhooks', async () => {
    const res = await request(makeApp()).delete('/api/oauth/connected-accounts/lemlist/lemlist-someone-else');
    await flush();

    expect(res.status).toBe(200);
    expect(mockPrepareLemlistCleanup).not.toHaveBeenCalled();
    expect(connectedAccountsDb.deleteAccountById).toHaveBeenCalledWith('user-123', 'lemlist', 'lemlist-someone-else');
  });

  it.each(['timeout', 'skipped'])('removal still succeeds when the webhook cleanup %s (the record is deleted whatever happened there)', async outcome => {
    mockPrepareLemlistCleanup.mockResolvedValue(outcome);
    const all = await request(makeApp()).delete('/api/oauth/connected-accounts/lemlist');
    const one = await request(makeApp()).delete('/api/oauth/connected-accounts/lemlist/lemlist-user-123');
    expect(all.status).toBe(200);
    expect(one.status).toBe(200);
    expect(connectedAccountsDb.deleteAccount).toHaveBeenCalledWith('user-123', 'lemlist');
    expect(connectedAccountsDb.deleteAccountById).toHaveBeenCalledWith('user-123', 'lemlist', 'lemlist-user-123');
  });

  it('removing a Smartlead connection never loads the Lemlist runtime', async () => {
    const { app, db } = loadFreshApp();
    mockSmartleadCleanup.mockResolvedValue({ run: jest.fn().mockResolvedValue(undefined) });

    const all = await request(app).delete('/api/oauth/connected-accounts/smartlead');
    const one = await request(app).delete('/api/oauth/connected-accounts/smartlead/smartlead-user-123');
    await flush();

    expect(all.status).toBe(200);
    expect(one.status).toBe(200);
    expect(db.deleteAccount).toHaveBeenCalledWith('user-123', 'smartlead');
    expect(db.deleteAccountById).toHaveBeenCalledWith('user-123', 'smartlead', 'smartlead-user-123');
    expect(mockSmartleadCleanup).toHaveBeenCalledTimes(2);
    expect(mockPrepareLemlistCleanup).not.toHaveBeenCalled();
    expect(loads()).toBe(0);
  });

  it('removing any other platform never loads the Lemlist runtime', async () => {
    const { app, db } = loadFreshApp();
    await request(app).delete('/api/oauth/connected-accounts/hubspot');
    await request(app).delete('/api/oauth/connected-accounts/gmail/some-account');
    await flush();

    expect(db.deleteAccount).toHaveBeenCalledWith('user-123', 'hubspot');
    expect(db.deleteAccountById).toHaveBeenCalledWith('user-123', 'gmail', 'some-account');
    expect(loads()).toBe(0);
  });

  it('the Lemlist runtime is loaded the first time a Lemlist connection is removed, and not before', async () => {
    const { app } = loadFreshApp();
    expect(loads()).toBe(0);
    mockPrepareLemlistCleanup.mockResolvedValue('skipped');
    await request(app).delete('/api/oauth/connected-accounts/lemlist');
    expect(loads()).toBe(1);
  });
});
