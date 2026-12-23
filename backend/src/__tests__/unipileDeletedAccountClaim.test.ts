/**
 * ENG-2840: connections and sent invitations stay cached under a Unipile account id after the
 * account is disconnected, so an id we have cached data for must not pass to a new holder. The
 * real routers, cache modules and Unipile SDK run unchanged; the cache tables sit in an
 * in-memory DocumentClient and everything else is replaced as in fixtures/unipileHarness.
 */
import express from 'express';
import request from 'supertest';

jest.mock('aws-sdk', () => {
  const base = jest.requireActual('../__mocks__/aws-sdk');
  const tables: Record<string, Array<Record<string, any>>> = {};
  const faults = { query: false };
  const done = (value: unknown) => ({ promise: async () => value });
  class DocumentClient {
    query(params: any) {
      return {
        promise: async () => {
          if (faults.query) throw new Error('storage unavailable');
          const rows = (tables[params.TableName.replace(/^Dev-/, '')] ?? [])
            .filter((row) => row.accountId === params.ExpressionAttributeValues?.[':aid']);
          const items = params.Limit ? rows.slice(0, params.Limit) : rows;
          return { Items: items, Count: items.length };
        },
      };
    }
    get() { return done({}); }
    put() { return done({}); }
    update() { return done({}); }
    delete() { throw new Error('nothing cached may be deleted'); }
    batchWrite() { throw new Error('nothing cached may be deleted'); }
  }
  return { ...base, DynamoDB: { DocumentClient }, __tables: tables, __faults: faults };
});
jest.mock('../server', () => ({ io: { to: () => ({ emit: () => undefined }), emit: () => undefined }, app: {} }));
jest.mock('../controllers/templates', () => ({
  createTemplate: jest.fn(), getTemplates: jest.fn(), getTemplate: jest.fn(),
  updateTemplate: jest.fn(), deleteTemplate: jest.fn(), publishTemplate: jest.fn(),
}));
jest.mock('../services/db', () => require('./fixtures/unipileHarness').dbModule());
jest.mock('../services/settingsService', () => require('./fixtures/unipileHarness').settingsModule());
jest.mock('../services/linkedInConnectionHealth', () => require('./fixtures/unipileHarness').connectionHealthModule());
jest.mock('../services/serverSignalEmitter', () => ({ emitAppSignal: async () => undefined }));
jest.mock('../utils/secretsManager', () =>
  require('./fixtures/unipileHarness').secretsModule(jest.requireActual('../utils/secretsManager')));
jest.mock('../middleware/auth', () =>
  require('./fixtures/unipileHarness').authModule(jest.requireActual('../middleware/auth')));

import linkedInOutreachAuthRouter from '../routes/linkedInOutreachAuth';
import connectedAccountsRouter from '../routes/connectedAccounts';
import crmRouter from '../routes/crm';
import { authenticateToken } from '../middleware/auth';
import {
  MINUTE, accountIdsOf, addUser, provider, providerAccount, resetWorld, skipRetryDelays, unipileRow,
} from './fixtures/unipileHarness';

const { __tables: tables, __faults: faults } = jest.requireMock('aws-sdk') as any;
const CONNECTIONS = 'AW-UnipileConnections';
const INVITATIONS = 'AW-UnipileSentInvitations';

const app = express();
app.use(express.json());
app.use('/api/oauth/linkedin-outreach', linkedInOutreachAuthRouter);
app.use('/api/oauth', connectedAccountsRouter);
app.use('/api/crm', authenticateToken, crmRouter);

const save = (userId: string, unipileAccountId: string) =>
  request(app).post('/api/oauth/linkedin-outreach/save-account').set('x-test-user', userId).send({ unipileAccountId });
const disconnect = (userId: string, accountId: string) =>
  request(app).delete(`/api/oauth/connected-accounts/unipile/${accountId}`).set('x-test-user', userId);
const sentInvitations = (userId: string, accountId: string) =>
  request(app).get(`/api/crm/linkedin/sent-invitations?accountId=${accountId}`).set('x-test-user', userId);

const connectionRow = (accountId: string, memberId = 'member-1') => ({
  accountId, memberId, publicProfileUrl: 'https://www.linkedin.com/in/contact/', connectedAt: 1,
});
const invitationRow = (accountId: string) => ({
  accountId, invitedUserPublicId: 'contact', publicProfileUrl: 'https://www.linkedin.com/in/contact/',
  invitationId: 'inv-1', invitedUserName: 'A Contact', invitationText: 'a private note',
  sentAt: '2026-11-01T00:00:00.000Z', syncedAt: '2026-11-01T00:00:00.000Z',
});

let delays: jest.SpyInstance;

beforeEach(() => {
  resetWorld();
  delays = skipRetryDelays();
  faults.query = false;
  tables[CONNECTIONS] = [];
  tables[INVITATIONS] = [];
  addUser('former', [unipileRow('gone-acc')]);
  addUser('taker');
  provider.accounts.set('gone-acc', providerAccount('gone-acc', 90 * 24 * 60 * MINUTE));
});

afterEach(() => delays.mockRestore());

describe('adding a LinkedIn account that has cached data', () => {
  const caches: Array<[string, () => void]> = [
    ['connections and invitations', () => { tables[CONNECTIONS].push(connectionRow('gone-acc')); tables[INVITATIONS].push(invitationRow('gone-acc')); }],
    ['only connections', () => { tables[CONNECTIONS].push(connectionRow('gone-acc')); }],
    ['only invitations', () => { tables[INVITATIONS].push(invitationRow('gone-acc')); }],
    ['only the sync marker', () => { tables[CONNECTIONS].push(connectionRow('gone-acc', '__fullsync__')); }],
  ];

  it.each(caches)('is refused after its holder disconnected it, with %s cached', async (_label, fill) => {
    fill();
    const before = JSON.stringify(tables);
    expect((await disconnect('former', 'gone-acc')).status).toBe(200);
    provider.accounts.delete('gone-acc'); // the provider no longer knows it

    const res = await save('taker', 'gone-acc');

    expect(res.status).toBe(403);
    expect(accountIdsOf('taker')).toEqual([]);
    expect((await sentInvitations('taker', 'gone-acc')).status).toBe(403);
    expect(JSON.stringify(tables)).toBe(before);
  });

  it('is refused even while the provider still shows it as new', async () => {
    addUser('former');
    provider.accounts.set('gone-acc', providerAccount('gone-acc', 5 * MINUTE));
    tables[INVITATIONS].push(invitationRow('gone-acc'));

    const res = await save('taker', 'gone-acc');

    expect(res.status).toBe(403);
    expect(accountIdsOf('taker')).toEqual([]);
  });

  it('saves nothing when the cache cannot be read', async () => {
    faults.query = true;
    provider.accounts.set('new-acc', providerAccount('new-acc', MINUTE));

    const res = await save('taker', 'new-acc');

    expect(res.status).toBe(500);
    expect(accountIdsOf('taker')).toEqual([]);
  });
});

describe('connections that must keep working', () => {
  it('a new account', async () => {
    provider.accounts.set('new-acc', providerAccount('new-acc', MINUTE));
    tables[CONNECTIONS].push(connectionRow('gone-acc'));

    expect((await save('taker', 'new-acc')).status).toBe(200);
    expect(accountIdsOf('taker')).toEqual(['new-acc']);
  });

  it('a new account the provider does not show yet', async () => {
    expect((await save('taker', 'not-yet-acc')).status).toBe(200);
    expect(accountIdsOf('taker')).toEqual(['not-yet-acc']);
  });

  it('saving an account the caller already holds, whatever is cached', async () => {
    tables[CONNECTIONS].push(connectionRow('gone-acc'));
    tables[INVITATIONS].push(invitationRow('gone-acc'));

    expect((await save('former', 'gone-acc')).status).toBe(200);
    expect((await sentInvitations('former', 'gone-acc')).body.invitations).toHaveLength(1);
  });
});
