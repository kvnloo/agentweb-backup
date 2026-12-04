/**
 * ENG-2840: every Unipile call runs under the platform API key, so a caller may only disconnect,
 * bind or reconnect an account that is theirs. Real routers, outreach service and SDK; only
 * storage and outgoing HTTP are replaced (see fixtures/unipileHarness).
 */
import express from 'express';
import request from 'supertest';

jest.mock('../services/db', () => require('./fixtures/unipileHarness').dbModule());
jest.mock('../services/settingsService', () => require('./fixtures/unipileHarness').settingsModule());
jest.mock('../services/linkedInConnectionHealth', () => require('./fixtures/unipileHarness').connectionHealthModule());
jest.mock('../services/serverSignalEmitter', () => ({ emitAppSignal: async () => undefined }));
jest.mock('../utils/secretsManager', () =>
  require('./fixtures/unipileHarness').secretsModule(jest.requireActual('../utils/secretsManager')));
jest.mock('../middleware/auth', () =>
  require('./fixtures/unipileHarness').authModule(jest.requireActual('../middleware/auth')));
jest.mock('../middleware/admin', () => ({ isAdmin: (_req: any, _res: any, next: any) => next() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import connectedAccountsRouter from '../routes/connectedAccounts';
import linkedInOutreachAuthRouter from '../routes/linkedInOutreachAuth';
import adminRouter from '../routes/admin';
import { emmaToolRegistry } from '../emma/registry';
import '../emma/linkedInAccountRevokeTools';
import {
  MINUTE, accountIdsOf, accountsOf, addUser, provider, providerAccount, requestLines, resetWorld,
  setSitePool, skipRetryDelays, store, unipileRow,
} from './fixtures/unipileHarness';

const app = express();
app.use(express.json());
app.use('/api/oauth/linkedin-outreach', linkedInOutreachAuthRouter);
app.use('/api/oauth', connectedAccountsRouter);
app.use('/api/admin', adminRouter);

const OLD = 90 * 24 * 60 * MINUTE;
const NEW = 1 * MINUTE;

const disconnect = (userId: string, accountId: string) =>
  request(app).delete(`/api/oauth/connected-accounts/unipile/${encodeURIComponent(accountId)}`).set('x-test-user', userId);
const save = (userId: string, unipileAccountId: string) =>
  request(app).post('/api/oauth/linkedin-outreach/save-account').set('x-test-user', userId).send({ unipileAccountId });
const reconnect = (userId: string, unipileAccountId: string) =>
  request(app).post('/api/oauth/linkedin-outreach/reconnect').set('x-test-user', userId).send({ unipileAccountId });

let delays: jest.SpyInstance;

beforeEach(() => {
  resetWorld();
  delays = skipRetryDelays();
  store.orgs.set('org-1', { orgId: 'org-1', ownerUserId: 'olivia' });
  addUser('victim', [unipileRow('victim-acc')]);
  addUser('mallory', [unipileRow('mallory-acc')]);
  addUser('newbie', []);
  addUser('olivia', [unipileRow('olivia-shared', { sharedWithOrg: true })], { orgId: 'org-1', orgRole: 'owner' });
  addUser('bob', [unipileRow('bob-shared', { sharedWithOrg: true }), unipileRow('bob-private')], { orgId: 'org-1', orgRole: 'member' });
  addUser('carol', [unipileRow('carol-acc')], { orgId: 'org-1', orgRole: 'member' });
  for (const id of ['victim-acc', 'mallory-acc', 'olivia-shared', 'bob-shared', 'bob-private', 'carol-acc', 'pool-acc']) {
    provider.accounts.set(id, providerAccount(id, OLD));
  }
});

afterEach(() => delays.mockRestore());

describe('DELETE /api/oauth/connected-accounts/unipile/:accountId', () => {
  it("refuses another customer's account and sends nothing to the provider", async () => {
    const res = await disconnect('mallory', 'victim-acc');

    expect(res.status).toBe(404);
    expect(provider.requests).toEqual([]);
    expect(accountIdsOf('victim')).toEqual(['victim-acc']);
  });

  it('sends nothing to the provider for an id shaped like a path to another endpoint', async () => {
    const res = await disconnect('mallory', '../webhooks/wh-1');

    expect(res.status).toBe(404);
    expect(provider.requests).toEqual([]);
  });

  it("lets the caller remove a malformed row from their own record without it reaching the provider", async () => {
    addUser('mallory', [unipileRow('../webhooks/wh-1')]);

    const res = await disconnect('mallory', '../webhooks/wh-1');

    expect(res.status).toBe(200);
    expect(provider.requests).toEqual([]);
    expect(accountIdsOf('mallory')).toEqual([]);
  });

  it("refuses a teammate's org-shared account on the personal route", async () => {
    const res = await disconnect('carol', 'bob-shared');

    expect(res.status).toBe(404);
    expect(provider.requests).toEqual([]);
    expect(accountIdsOf('bob')).toContain('bob-shared');
  });

  it("disconnects the caller's own account at the provider and locally", async () => {
    const res = await disconnect('mallory', 'mallory-acc');

    expect(res.status).toBe(200);
    expect(requestLines()).toEqual(['DELETE /api/v1/accounts/mallory-acc']);
    expect(accountIdsOf('mallory')).toEqual([]);
  });

  it("lets an admin delegate disconnect the delegated customer's own account", async () => {
    const res = await disconnect('victim', 'victim-acc').set('x-test-delegate', 'admin-1');

    expect(res.status).toBe(200);
    expect(requestLines()).toEqual(['DELETE /api/v1/accounts/victim-acc']);
    expect(accountIdsOf('victim')).toEqual([]);
  });

  it('still stops a member from disconnecting an account they shared with the org', async () => {
    const res = await disconnect('bob', 'bob-shared');

    expect(res.status).toBe(403);
    expect(provider.requests).toEqual([]);
    expect(accountIdsOf('bob')).toContain('bob-shared');
  });

  it('still lets the org owner disconnect their own org-shared account', async () => {
    const res = await disconnect('olivia', 'olivia-shared');

    expect(res.status).toBe(200);
    expect(requestLines()).toEqual(['DELETE /api/v1/accounts/olivia-shared']);
  });

  it.each(['stored-id', 'provider-id'])('disconnects a legacy row named by its %s, revoking the provider id', async (named) => {
    addUser('mallory', [unipileRow('stored-id', { config: { unipile_account_id: 'provider-id' } })]);

    const res = await disconnect('mallory', named);

    expect(res.status).toBe(200);
    expect(requestLines()).toEqual(['DELETE /api/v1/accounts/provider-id']);
    expect(accountIdsOf('mallory')).toEqual([]);
  });

  it('removes a stale legacy duplicate without revoking the account the current row uses', async () => {
    addUser('mallory', [unipileRow('stored-id', { config: { unipile_account_id: 'provider-id' } }), unipileRow('provider-id')]);

    const res = await disconnect('mallory', 'stored-id');

    expect(res.status).toBe(200);
    expect(provider.requests).toEqual([]);
    expect(accountIdsOf('mallory')).toEqual(['provider-id']);
  });

  it('applies the org-share guard when a shared legacy row is named by its provider id', async () => {
    addUser('bob', [unipileRow('stored-id', { sharedWithOrg: true, config: { unipile_account_id: 'provider-id' } })], { orgId: 'org-1', orgRole: 'member' });

    const res = await disconnect('bob', 'provider-id');

    expect(res.status).toBe(403);
    expect(provider.requests).toEqual([]);
  });
});

// A reconnect of a legacy row adds a current row, so two rows can name one Unipile account.
const legacyRow = (over: Record<string, unknown> = {}) =>
  unipileRow('stored-id', { ...over, config: { unipile_account_id: 'provider-id' } });
const currentRow = (over: Record<string, unknown> = {}) => unipileRow('provider-id', over);
const asMember = (userId: string, rows: Array<Record<string, any>>) => addUser(userId, rows, { orgId: 'org-1', orgRole: 'member' });

describe('disconnecting one of several rows that name the same Unipile account', () => {
  it('does not let a member revoke an account a shared legacy row names, through the unshared current row', async () => {
    asMember('bob', [legacyRow({ sharedWithOrg: true }), currentRow()]);

    const res = await disconnect('bob', 'provider-id');

    expect(res.status).toBe(403);
    expect(provider.requests).toEqual([]);
    expect(accountIdsOf('bob')).toEqual(['stored-id', 'provider-id']);
  });

  it('does not let a member revoke it through another unshared legacy row either', async () => {
    asMember('bob', [legacyRow({ sharedWithOrg: true }), unipileRow('other-stored-id', { config: { unipile_account_id: 'provider-id' } })]);

    const res = await disconnect('bob', 'other-stored-id');

    expect(res.status).toBe(403);
    expect(provider.requests).toEqual([]);
  });

  it('lets the org owner do the same', async () => {
    addUser('olivia', [legacyRow({ sharedWithOrg: true }), currentRow()], { orgId: 'org-1', orgRole: 'owner' });

    const res = await disconnect('olivia', 'provider-id');

    expect(res.status).toBe(200);
    expect(requestLines()).toEqual(['DELETE /api/v1/accounts/provider-id']);
  });

  it('lets a member remove an unshared legacy row beside a shared current one, revoking nothing', async () => {
    asMember('bob', [legacyRow(), currentRow({ sharedWithOrg: true })]);

    const res = await disconnect('bob', 'stored-id');

    expect(res.status).toBe(200);
    expect(provider.requests).toEqual([]);
    expect(accountIdsOf('bob')).toEqual(['provider-id']);
  });
});

describe("Emma's revoke_linkedin_account", () => {
  const revoke = (userId: string, accountId: string) =>
    emmaToolRegistry.execute('revoke_linkedin_account', { account_id: accountId, confirm: true }, { userId });
  const queue = (userId: string, ...accountIds: string[]) => {
    for (const accountId of accountIds) {
      store.schedules.push({
        userId, scheduleId: `queued-${accountId}`, type: 'social_engagement_action', status: 'active',
        variableValues: { engagingAccountId: accountId, ownerAccountId: accountId },
      });
    }
  };
  const paused = () => store.schedules.filter((s) => s.status === 'paused').map((s) => s.scheduleId);

  it("disconnects the caller's own account and pauses what it had queued", async () => {
    queue('mallory', 'mallory-acc');

    const result = await revoke('mallory', 'mallory-acc');

    expect(result.revoked).toBe(true);
    expect(requestLines()).toEqual(['DELETE /api/v1/accounts/mallory-acc']);
    expect(paused()).toEqual(['queued-mallory-acc']);
    expect(accountIdsOf('mallory')).toEqual([]);
  });

  it("revokes Unipile's id for a legacy row and pauses what is queued under either id", async () => {
    addUser('mallory', [legacyRow()]);
    queue('mallory', 'stored-id', 'provider-id', 'unrelated');

    const result = await revoke('mallory', 'stored-id');

    expect(result.revoked).toBe(true);
    expect(requestLines()).toEqual(['DELETE /api/v1/accounts/provider-id']);
    expect(paused()).toEqual(['queued-stored-id', 'queued-provider-id']);
    expect(accountIdsOf('mallory')).toEqual([]);
  });

  it('removes a replaced legacy row without revoking what the current row uses', async () => {
    addUser('mallory', [legacyRow(), currentRow()]);
    queue('mallory', 'stored-id', 'provider-id');

    const result = await revoke('mallory', 'stored-id');

    expect(result).toEqual(expect.objectContaining({ revoked: false, providerRevoked: false, removedFromAgentWeb: true }));
    expect(result.providerKept).toMatch(/still uses/);
    expect(provider.requests).toEqual([]);
    expect(paused()).toEqual(['queued-stored-id']);
    expect(accountIdsOf('mallory')).toEqual(['provider-id']);
  });

  it('refuses a member an account that a shared legacy row also names', async () => {
    asMember('bob', [legacyRow({ sharedWithOrg: true }), currentRow()]);
    queue('bob', 'provider-id');

    const result = await revoke('bob', 'provider-id');

    expect(result.revoked).toBe(false);
    expect(result.error).toMatch(/org owner/);
    expect(provider.requests).toEqual([]);
    expect(paused()).toEqual([]);
    expect(accountIdsOf('bob')).toEqual(['stored-id', 'provider-id']);
  });
});

describe('POST /api/oauth/linkedin-outreach/save-account', () => {
  const expectRefused = (res: request.Response, status: number, userId: string, id: string) => {
    expect(res.status).toBe(status);
    expect(typeof res.body.error).toBe('string');
    expect(accountIdsOf(userId)).not.toContain(id);
  };

  it("refuses another customer's existing account", async () => {
    expectRefused(await save('mallory', 'victim-acc'), 403, 'mallory', 'victim-acc');
  });

  it('refuses when the provider cannot confirm the account', async () => {
    provider.accountFailures.set('victim-acc', 502);

    expectRefused(await save('mallory', 'victim-acc'), 503, 'mallory', 'victim-acc');
  });

  it('refuses a site-wide pool account, however recently it was connected', async () => {
    provider.accounts.set('pool-acc', providerAccount('pool-acc', NEW));
    setSitePool([{ account_id: 'pool-acc' }]);

    expectRefused(await save('mallory', 'pool-acc'), 403, 'mallory', 'pool-acc');
  });

  it("refuses a teammate's account, however recently it was connected", async () => {
    provider.accounts.set('bob-private', providerAccount('bob-private', NEW));

    expectRefused(await save('carol', 'bob-private'), 403, 'carol', 'bob-private');
  });

  it('refuses a malformed id without calling the provider', async () => {
    expectRefused(await save('mallory', '../accounts'), 400, 'mallory', '../accounts');
    expect(provider.requests).toEqual([]);
  });

  it('refuses an existing account of another provider type', async () => {
    provider.accounts.set('mail-acc', providerAccount('mail-acc', OLD, { type: 'GOOGLE_OAUTH' }));

    expectRefused(await save('mallory', 'mail-acc'), 403, 'mallory', 'mail-acc');
  });

  it('refuses a provider record that does not say when it was created', async () => {
    provider.accounts.set('undated-acc', providerAccount('undated-acc', NEW, { created_at: undefined }));

    expectRefused(await save('mallory', 'undated-acc'), 403, 'mallory', 'undated-acc');
  });

  it('saves a first-time connection', async () => {
    provider.accounts.set('fresh-acc', providerAccount('fresh-acc', NEW));

    const res = await save('newbie', 'fresh-acc');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(accountsOf('newbie')).toEqual([expect.objectContaining({ account_id: 'fresh-acc', account_name: 'Name of fresh-acc' })]);
  });

  it('saves a first-time connection for a member of an org', async () => {
    provider.accounts.set('fresh-acc', providerAccount('fresh-acc', NEW));

    const res = await save('carol', 'fresh-acc');

    expect(res.status).toBe(200);
    expect(accountIdsOf('carol')).toEqual(['carol-acc', 'fresh-acc']);
  });

  it("saves a first-time connection made by an admin delegate on the customer's record", async () => {
    provider.accounts.set('fresh-acc', providerAccount('fresh-acc', NEW));

    const res = await save('newbie', 'fresh-acc').set('x-test-delegate', 'admin-1');

    expect(res.status).toBe(200);
    expect(accountIdsOf('newbie')).toEqual(['fresh-acc']);
  });

  it('saves a placeholder while the provider does not show the new account yet', async () => {
    const res = await save('newbie', 'pending-acc');

    expect(res.status).toBe(200);
    expect(accountsOf('newbie')).toEqual([expect.objectContaining({ account_id: 'pending-acc', account_name: 'LinkedIn Account' })]);
    expect(requestLines()).toEqual(Array(3).fill('GET /api/v1/accounts/pending-acc'));
  });

  it('saves a placeholder while a new account is still being set up', async () => {
    provider.accounts.set('pending-acc', providerAccount('pending-acc', NEW, { type: 'CONNECTING', name: '' }));

    const res = await save('newbie', 'pending-acc');

    expect(res.status).toBe(200);
    expect(accountsOf('newbie')).toEqual([expect.objectContaining({ account_name: 'LinkedIn Account' })]);
  });

  it("saves the caller's own account again after a reconnect and keeps it shared", async () => {
    const res = await save('bob', 'bob-shared');

    expect(res.status).toBe(200);
    expect(accountsOf('bob').find((a) => a.account_id === 'bob-shared')).toEqual(
      expect.objectContaining({ sharedWithOrg: true, account_name: 'Name of bob-shared' }),
    );
    expect(accountIdsOf('bob')).toEqual(['bob-shared', 'bob-private']);
  });

  it("keeps saving the caller's own account while the provider is failing", async () => {
    provider.accountFailures.set('mallory-acc', 502);

    const res = await save('mallory', 'mallory-acc');

    expect(res.status).toBe(200);
    expect(accountIdsOf('mallory')).toEqual(['mallory-acc']);
  });
});

describe('POST /api/oauth/linkedin-outreach/reconnect', () => {
  it("refuses a link for another customer's account", async () => {
    const res = await reconnect('mallory', 'victim-acc');

    expect(res.status).toBe(403);
    expect(res.body.url).toBeUndefined();
    expect(provider.requests).toEqual([]);
  });

  it("refuses a link for a teammate's org-shared account", async () => {
    const res = await reconnect('carol', 'bob-shared');

    expect(res.status).toBe(403);
    expect(provider.requests).toEqual([]);
  });

  it("issues a link for the caller's own account", async () => {
    const res = await reconnect('mallory', 'mallory-acc');

    expect(res.status).toBe(200);
    expect(res.body.url).toBe('https://account.unipile.test.invalid/link');
    expect(provider.requests.map((r) => r.body?.reconnect_account)).toEqual(['mallory-acc']);
  });

  it('asks the provider to reconnect its own id for a legacy row', async () => {
    addUser('mallory', [unipileRow('stored-id', { config: { unipile_account_id: 'provider-id' } })]);

    const res = await reconnect('mallory', 'stored-id');

    expect(res.status).toBe(200);
    expect(provider.requests.map((r) => r.body?.reconnect_account)).toEqual(['provider-id']);
  });
});

describe('admin Unipile account routes', () => {
  const adminDelete = (accountId: string) =>
    request(app).delete(`/api/admin/unipile-accounts/${encodeURIComponent(accountId)}`).set('x-test-user', 'admin-1').set('x-test-admin', '1');
  const assign = (accountId: string, email: string) =>
    request(app).post(`/api/admin/unipile-accounts/${encodeURIComponent(accountId)}/assign`).set('x-test-user', 'admin-1').set('x-test-admin', '1').send({ email });

  it('cannot force-delete through to another provider endpoint', async () => {
    await adminDelete('../webhooks/wh-1');

    expect(provider.requests).toEqual([]);
  });

  it('still force-deletes an orphan account', async () => {
    const res = await adminDelete('orphan-acc');

    expect(res.status).toBe(200);
    expect(requestLines()).toEqual(['DELETE /api/v1/accounts/orphan-acc']);
  });

  it('refuses to assign a malformed id', async () => {
    const res = await assign('../accounts', 'newbie@example.com');

    expect(res.status).toBe(400);
    expect(provider.requests).toEqual([]);
    expect(accountIdsOf('newbie')).toEqual([]);
  });

  it('still assigns an old orphan account to a user', async () => {
    provider.accounts.set('orphan-acc', providerAccount('orphan-acc', OLD));

    const res = await assign('orphan-acc', 'newbie@example.com');

    expect(res.status).toBe(200);
    expect(accountIdsOf('newbie')).toEqual(['orphan-acc']);
  });
});
