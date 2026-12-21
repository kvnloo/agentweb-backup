/**
 * ENG-2840: the LinkedIn account assigned to a CRM list is judged each time it is used. The list
 * can change hands (member removal) with the assignment still stored on it. Reads and drafts may then
 * use another account; a send may not quietly do so. The real routers, Emma tools, connection
 * cron and Unipile SDK run unchanged; only storage and outgoing HTTP are replaced (see
 * fixtures/unipileHarness).
 */
import express from 'express';
import request from 'supertest';

// ENG-3401: the account-level outreach pause is off here (it is tested in services/__tests__/outreachPause*.test.ts).
jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null), carryOrgPauseToMembers: jest.fn(async () => []) }));
jest.mock('../server', () => ({ io: { to: () => ({ emit: () => undefined }), emit: () => undefined }, app: {} }));
jest.mock('../controllers/templates', () => ({
  createTemplate: jest.fn(), getTemplates: jest.fn(), getTemplate: jest.fn(),
  updateTemplate: jest.fn(), deleteTemplate: jest.fn(), publishTemplate: jest.fn(),
}));
jest.mock('../services/db', () => require('./fixtures/unipileHarness').dbModule());
jest.mock('../services/settingsService', () => require('./fixtures/unipileHarness').settingsModule());
jest.mock('../services/unipileConnectionsDb', () => require('./fixtures/unipileHarness').connectionsDbModule());
jest.mock('../services/unipileSentInvitationsDb', () => require('./fixtures/unipileHarness').sentInvitationsDbModule());
jest.mock('../services/emailEventsDb', () => require('./fixtures/unipileHarness').emailEventsDbModule());
jest.mock('../services/linkedInConnectionHealth', () => require('./fixtures/unipileHarness').connectionHealthModule());
jest.mock('../services/serverSignalEmitter', () => ({ emitAppSignal: async () => undefined }));
jest.mock('../services/leadListAlertService', () => ({
  leadListAlertService: { notifyLinkedInConnectionAccepted: jest.fn() },
}));
// The removal route also moves other kinds of work; only the CRM transfer is exercised here.
jest.mock('../routes/org', () => ({
  billingRootMayDepart: async () => ({ ok: true }),
  carryOrgPauseOrRefuse: async () => true, // ENG-3401: the outreach pause has its own tests
  reassignBillingRootOnDeparture: async () => true,
}));
jest.mock('../utils/secretsManager', () =>
  require('./fixtures/unipileHarness').secretsModule(jest.requireActual('../utils/secretsManager')));
jest.mock('../middleware/auth', () =>
  require('./fixtures/unipileHarness').authModule(jest.requireActual('../middleware/auth')));

import crmRouter from '../routes/crm';
import orgMemberRemovalRouter from '../routes/orgMemberRemoval';
import { authenticateToken } from '../middleware/auth';
import { getLeadConversationStatuses, getLeadDetails, getLeadsNeedingFollowup } from '../emma/impl/leads';
import { linkedinOutreach } from '../emma/impl/linkedin';
import { notifyNewConnections } from '../cron/linkedInConnectionSyncCron';
import { leadListAlertService } from '../services/leadListAlertService';
import { OWNED_FEATURES } from '../services/orgShareService';
import { orgDb } from '../services/db';
import {
  MINUTE, accountsOf, addUser, provider, providerAccount, requestsNaming, resetWorld, setSitePool, store, unipileRow,
} from './fixtures/unipileHarness';

const app = express();
app.use(express.json());
app.use('/api/crm', authenticateToken, crmRouter);
app.use('/api/orgs/me/members', authenticateToken, orgMemberRemovalRouter);

const OLD = 90 * 24 * 60 * MINUTE;
const PROSPECT = 'https://www.linkedin.com/in/prospect';
const alerts = leadListAlertService.notifyLinkedInConnectionAccepted as jest.Mock;

const as = (userId: string) => ({
  get: (path: string) => request(app).get(path).set('x-test-user', userId),
  post: (path: string, body: object = {}) => request(app).post(path).set('x-test-user', userId).send(body),
  put: (path: string, body: object) => request(app).put(path).set('x-test-user', userId).send(body),
});

function addList(listId: string, userId: string, linkedInAccountId: string | null): void {
  store.lists.set(listId, { listId, userId, name: listId, linkedInAccountId });
  store.leads.set(`${listId}/lead-1`, { listId, leadId: 'lead-1', linkedin: PROSPECT, messageDraft: { content: 'kept' } });
}

function connect(accountId: string): void {
  store.connections.push({ accountId, publicProfileUrl: `${PROSPECT}/`, connectedAt: Date.parse('2026-11-01T00:00:00Z') });
}

const syncMessages = (userId: string, listId: string) =>
  as(userId).post(`/api/crm/lists/${listId}/leads/lead-1/sync-linkedin-messages`);
const syncConnection = (userId: string, listId: string) =>
  as(userId).post(`/api/crm/lists/${listId}/leads/lead-1/sync-linkedin-connection`);
const assign = (userId: string, listId: string, linkedInAccountId: string | null) =>
  as(userId).put(`/api/crm/lists/${listId}`, { linkedInAccountId });
const listCheck = (userId: string, listId: string) =>
  as(userId).post(`/api/crm/lists/${listId}/check-linkedin-connections`, { urls: [PROSPECT] });
const crossListCheck = (userId: string, listId?: string) =>
  as(userId).post('/api/crm/check-linkedin-connections', { urls: [PROSPECT], ...(listId ? { listId } : {}) });
const invite = (userId: string, listId: string, body: object = {}) =>
  as(userId).post(`/api/crm/lists/${listId}/leads/lead-1/send-linkedin-invite`, body);
const message = (userId: string, listId: string, body: object = {}) =>
  as(userId).post(`/api/crm/lists/${listId}/leads/lead-1/send-linkedin-message`, { message: 'hello', ...body });
const noLLM = (async () => { throw new Error('no model call expected'); }) as any;
const emma = (userId: string, args: Record<string, unknown>) =>
  linkedinOutreach(noLLM, userId, { profile_url: PROSPECT, message: 'hello', subject: 'hi', ...args })
    .catch((err: any) => ({ success: false, error: String(err?.message ?? err) }));
const invitesSent = () => provider.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/users/invite');
const senderOf = (r: { body: any }) => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
const chatsStarted = () => provider.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/chats');
const chatSenders = () => chatsStarted().map((r) => (r.body as FormData).get('account_id'));
const sentAnything = () => [...invitesSent(), ...chatsStarted()];
const UNAVAILABLE = /no longer available, so nothing was sent\. Choose another account in the list settings\./;
const UNAVAILABLE_CODE = 'list_linkedin_account_unavailable';
const expectRefused = (res: request.Response) => {
  expect(res.status).toBe(400);
  expect(res.body).toEqual({ message: expect.stringMatching(UNAVAILABLE), code: UNAVAILABLE_CODE });
  expect(sentAnything()).toEqual([]);
};
const readsBy = (accountId: string) => provider.requests.filter((r) => r.query.get('account_id') === accountId);

/** The removal an org owner or admin performs in the portal, handing the member's lists to themselves. */
const removeMember = (callerId: string, targetId: string, crm: 'transfer' | 'leave' = 'transfer') =>
  as(callerId).post(`/api/orgs/me/members/${targetId}/remove`, {
    confirm: true,
    decisions: Object.fromEntries(OWNED_FEATURES.map((f) => [f, f === 'crm' ? crm : 'leave'])),
  });

beforeAll(() => { process.env.LINKEDIN_CONNECTION_NOTIFY = 'true'; });
afterAll(() => { delete process.env.LINKEDIN_CONNECTION_NOTIFY; });

beforeEach(() => {
  resetWorld();
  alerts.mockClear();
  store.orgs.set('org-1', { orgId: 'org-1', ownerUserId: 'olivia', shareSettings: { crm: { enabled: true, editors: ['erin'] } } });
  const member = (userId: string, orgRole: string, rows: Array<Record<string, any>>) => addUser(userId, rows, { orgId: 'org-1', orgRole });
  member('olivia', 'owner', [unipileRow('olivia-acc')]);
  member('ada', 'admin', [unipileRow('ada-acc')]);
  member('dave', 'member', [unipileRow('dave-private'), unipileRow('dave-shared', { sharedWithOrg: true })]);
  member('erin', 'member', [unipileRow('erin-acc')]);
  member('carol', 'member', [unipileRow('carol-acc')]);
  member('bob', 'member', [unipileRow('bob-shared', { sharedWithOrg: true })]);
  member('lena', 'member', [unipileRow('lena-stored', { config: { unipile_account_id: 'lena-provider' } })]);
  addUser('victim', [unipileRow('victim-acc')]);
  for (const id of ['olivia-acc', 'ada-acc', 'dave-private', 'dave-shared', 'erin-acc', 'carol-acc', 'bob-shared', 'lena-provider', 'victim-acc', 'pool-acc']) {
    provider.accounts.set(id, providerAccount(id, OLD));
  }
  setSitePool([{ account_id: 'pool-acc' }]);
  provider.messages.push({ id: 'm1', provider_id: 'm1', is_sender: 1, text: 'a private note', timestamp: '2026-11-02T00:00:00Z' });
  addList('dave-list', 'dave', 'dave-private');
  addList('dave-shared-list', 'dave', 'dave-shared');
  addList('carol-list', 'carol', null);
  connect('dave-private');
  connect('dave-shared');
});

describe("a list handed on when its owner is removed from the org", () => {
  beforeEach(async () => {
    const removed = await removeMember('ada', 'dave');
    expect(removed.status).toBe(200);
    expect(removed.body.summary.crm).toEqual({ updated: 2, deleted: 0, errors: [] });
    expect(store.lists.get('dave-list')).toEqual(expect.objectContaining({ userId: 'ada', linkedInAccountId: 'dave-private' }));
    expect(store.users.get('dave')!.orgId).toBeUndefined();
  });

  it.each([['dave-list', 'dave-private'], ['dave-shared-list', 'dave-shared']])(
    "message sync on %s reads nothing through the departed member's account", async (listId, departed) => {
      const res = await syncMessages('ada', listId);

      expect(res.body).toEqual(expect.objectContaining({ synced: 0, connected: false }));
      expect(readsBy(departed)).toEqual([]);
      expect(store.emailEvents).toEqual([]);
    });

  it("message sync uses the new owner's own account", async () => {
    connect('ada-acc');

    const res = await syncMessages('ada', 'dave-list');

    expect(res.body).toEqual(expect.objectContaining({ synced: 1, connected: true }));
    expect(readsBy('ada-acc').length).toBeGreaterThan(0);
    expect(requestsNaming('dave-private')).toEqual([]);
  });

  it('connection sync is refused until an account is assigned again', async () => {
    const res = await syncConnection('ada', 'dave-list');

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/no longer available/);
    expect(requestsNaming('dave-private')).toEqual([]);
  });

  it("the connection check falls back to the caller's own account", async () => {
    const res = await listCheck('ada', 'dave-list');

    expect(res.body).toEqual({ connected: [], invited: [], accountId: 'ada-acc', accountSource: 'user' });
  });

  it.each([['naming the list', 'dave-list'], ['across lists', undefined]])(
    'the inbox check %s reports nothing from the departed account', async (_label, listId) => {
      const res = await crossListCheck('ada', listId as string | undefined);

      expect(res.body).toEqual({ connected: [], invited: [] });
    });

  it('the connected-only lead filter matches nobody', async () => {
    const res = await as('ada').get('/api/crm/lists/dave-list/leads?linkedInConnected=true');

    expect(res.status).toBe(200);
    expect(res.body.leads).toEqual([]);
  });

  it("Emma's lead details do not report the departed account's connection", async () => {
    const result = await getLeadDetails('dave-list', 'lead-1', 'ada');

    expect(result.success).toBe(true);
    expect(result.lead.linkedInConnectionStatus).toEqual({ isConnected: false });
  });

  it("Emma's follow-up list does not draw on the departed account", async () => {
    const result = await getLeadsNeedingFollowup('dave-list', 'ada', {});

    expect(result.success).toBe(true);
    expect(result.leads).toEqual([]);
  });

  it("Emma's lead statuses report the assignment as unavailable", async () => {
    const result = await getLeadConversationStatuses('dave-list', 'ada', {});

    expect(result.linkedInAccountAssigned).toBe(false);
    expect(result.note).toMatch(/no longer available/);
    expect(result.leads.map((l: any) => l.connectionState)).toEqual(['unknown']);
  });

  it('no acceptance alert is raised from the departed account', async () => {
    await notifyNewConnections([{ accountId: 'dave-private', publicProfileUrl: `${PROSPECT}/` } as any]);

    expect(alerts).not.toHaveBeenCalled();
  });
});

describe('assignments that nobody may stand behind any more', () => {
  const lapsed: Array<[string, string, () => void]> = [
    ['an account its holder removed', 'carol-acc', () => { store.users.get('carol')!.connected_accounts = []; }],
    ['an editor who is no longer an editor and does not share it', 'erin-acc', () => { store.orgs.get('org-1')!.shareSettings.crm.editors = []; }],
    ['a site-wide account nobody in the org holds', 'pool-acc', () => undefined],
    ['an account of somebody outside the org', 'victim-acc', () => undefined],
  ];

  it.each(lapsed)('does not read through %s', async (_label, accountId, arrange) => {
    arrange();
    addList('olivia-list', 'olivia', accountId);
    connect(accountId);
    accountsOf('olivia').length = 0;

    const sync = await syncConnection('olivia', 'olivia-list');
    const check = await listCheck('olivia', 'olivia-list');

    expect(sync.status).toBe(400);
    expect(check.body.connected).toEqual([]);
    expect(requestsNaming(accountId)).toEqual([]);
  });

  it.each(lapsed)('does not send from another account in place of %s', async (_label, accountId, arrange) => {
    arrange();
    addList('olivia-list', 'olivia', accountId);

    expectRefused(await invite('olivia', 'olivia-list'));
    expect(requestsNaming(accountId)).toEqual([]);
  });
});

describe('assignments that still hold', () => {
  const readsThrough = async (userId: string, listId: string, accountId: string) => {
    connect(accountId);
    const res = await syncMessages(userId, listId);

    expect(res.body).toEqual(expect.objectContaining({ synced: 1, connected: true }));
    expect(readsBy(accountId).length).toBeGreaterThan(0);
  };

  it("the owner's own account", async () => {
    await readsThrough('dave', 'dave-list', 'dave-private');
  });

  it("the owner's private account, used by a listed editor", async () => {
    await readsThrough('erin', 'dave-list', 'dave-private');
  });

  it.each([['erin', 'erin-acc', 'a listed editor'], ['olivia', 'olivia-acc', 'the org owner'], ['ada', 'ada-acc', 'an org admin']])(
    "%s's own account assigned to a teammate's list (%s, %s)", async (assigner, accountId) => {
      expect((await assign(assigner, 'carol-list', accountId)).status).toBe(200);

      await readsThrough('carol', 'carol-list', accountId);
    });

  it('an account a teammate shares with the org', async () => {
    addList('carol-borrowed', 'carol', 'bob-shared');

    await readsThrough('carol', 'carol-borrowed', 'bob-shared');
  });

  it('a legacy row assigned by its provider id', async () => {
    addList('lena-list', 'lena', null);
    expect((await assign('lena', 'lena-list', 'lena-provider')).status).toBe(200);

    await readsThrough('lena', 'lena-list', 'lena-provider');
  });

  it('an account on a list its departed owner kept', async () => {
    expect((await removeMember('ada', 'dave', 'leave')).status).toBe(200);

    await readsThrough('dave', 'dave-list', 'dave-private');
  });

  it('an account held by a person who is in no org', async () => {
    addList('victim-list', 'victim', 'victim-acc');

    await readsThrough('victim', 'victim-list', 'victim-acc');
  });

  it("an invitation by a listed editor from the owner's assigned account", async () => {
    const res = await invite('erin', 'dave-list');

    expect(res.body.success).toBe(true);
    expect(invitesSent().map(senderOf)).toEqual([expect.stringContaining('dave-private')]);
  });

  it('the connection check and the connected-only filter', async () => {
    const check = await listCheck('carol', 'dave-list');
    const filtered = await as('dave').get('/api/crm/lists/dave-list/leads?linkedInConnected=true');
    const inbox = await crossListCheck('dave');

    expect(check.body).toEqual(expect.objectContaining({ accountId: 'dave-private', accountSource: 'list' }));
    expect(check.body.connected).toHaveLength(1);
    expect(filtered.body.leads).toHaveLength(1);
    expect(inbox.body.connected).toHaveLength(1);
  });

  it('the inbox check passes over a lapsed assignment to a working one', async () => {
    addList('olivia-stale', 'olivia', 'pool-acc');
    addList('olivia-live', 'olivia', 'olivia-acc');
    connect('olivia-acc');

    const res = await crossListCheck('olivia');

    expect(res.body.connected).toHaveLength(1);
  });

  it("Emma's lead tools", async () => {
    const details = await getLeadDetails('dave-list', 'lead-1', 'dave');
    const followUps = await getLeadsNeedingFollowup('dave-list', 'dave', {});
    const statuses = await getLeadConversationStatuses('dave-list', 'dave', {});

    expect(details.lead.linkedInConnectionStatus.isConnected).toBe(true);
    expect(followUps.leads).toHaveLength(1);
    expect(statuses.linkedInAccountAssigned).toBe(true);
  });

  it('the acceptance alert', async () => {
    store.lists.delete('dave-shared-list');
    store.leads.delete('dave-shared-list/lead-1');

    await notifyNewConnections([{ accountId: 'dave-private', publicProfileUrl: `${PROSPECT}/` } as any]);

    expect(alerts).toHaveBeenCalledTimes(1);
  });
});

describe('sending on a list whose assigned account has lapsed', () => {
  beforeEach(async () => {
    expect((await removeMember('ada', 'dave')).status).toBe(200);
  });

  it.each([
    ['that names no account', {}],
    ['naming the lapsed account', { accountId: 'dave-private' }],
    ['naming something that is not an id', { accountId: 7 }],
  ])('an invitation %s is refused', async (_label, body) => {
    expectRefused(await invite('ada', 'dave-list', body));
    expect(requestsNaming('dave-private')).toEqual([]);
  });

  it("an invitation naming the sender's own account, as the portal does with a default, is sent from it", async () => {
    const res = await invite('ada', 'dave-list', { accountId: 'ada-acc' });

    expect(res.body.success).toBe(true);
    expect(invitesSent().map(senderOf)).toEqual([expect.stringContaining('ada-acc')]);
    expect(requestsNaming('dave-private')).toEqual([]);
  });

  it('a message naming the lapsed account is refused with the same explanation', async () => {
    expectRefused(await message('ada', 'dave-list', { accountId: 'dave-private' }));
  });

  it('an invitation naming an account a teammate shares is sent from it', async () => {
    const res = await invite('ada', 'dave-list', { accountId: 'bob-shared' });

    expect(res.body.success).toBe(true);
    expect(invitesSent().map(senderOf)).toEqual([expect.stringContaining('bob-shared')]);
  });

  it.each([['no account', {}], ["the sender's own account", { accountId: 'ada-acc' }]])(
    'a message naming %s never took one from the list, and is sent', async (_label, body) => {
      provider.firstDegree = true; // a message only goes to a connection
      const res = await message('ada', 'dave-list', body);

      expect(res.body.success).toBe(true);
      expect(chatSenders()).toEqual(['ada-acc']);
    });

  it.each([
    ['send-invite', 'naming no account', undefined],
    ['send-invite', 'naming the lapsed account', 'dave-private'],
    ['send-message', 'naming the lapsed account', 'dave-private'],
    ['send-inmail', 'naming the lapsed account', 'dave-private'],
  ])("Emma's %s %s on the list is refused", async (action, _label, account_id) => {
    const res = await emma('ada', { action, account_id, list_id: 'dave-list' });

    expect(res).toEqual(expect.objectContaining({
      success: false, code: UNAVAILABLE_CODE, error: expect.stringMatching(UNAVAILABLE),
    }));
    expect(sentAnything()).toEqual([]);
    expect(requestsNaming('dave-private')).toEqual([]);
  });

  it("Emma's invitation naming a teammate's shared account is sent from it", async () => {
    const res = await emma('ada', { action: 'send-invite', account_id: 'bob-shared', list_id: 'dave-list' });

    expect(res.success).toBe(true);
    expect(invitesSent().map(senderOf)).toEqual([expect.stringContaining('bob-shared')]);
  });

  it("Emma's send-invite naming the sender's own account is sent from it", async () => {
    const res = await emma('ada', { action: 'send-invite', account_id: 'ada-acc', list_id: 'dave-list' });
    expect(res.success).toBe(true);
    expect(invitesSent().map(senderOf)).toEqual([expect.stringContaining('ada-acc')]);
    expect(requestsNaming('dave-private')).toEqual([]);
  });

  it.each(['send-message', 'send-inmail'])("Emma's %s from the sender's own account is unchanged", async (action) => {
    provider.firstDegree = true;
    const res = await emma('ada', { action, account_id: 'ada-acc', list_id: 'dave-list' });

    expect(res.success).toBe(true);
    expect(chatSenders()).toEqual(['ada-acc']);
  });

  it("an invitation moved off a named account at its cap routes as on any list", async () => {
    process.env.LINKEDIN_DAILY_INVITE_ABSOLUTE_MAX = '30';
    try {
      accountsOf('bob')[0].config.daily_invite_cap = 0;

      const res = await emma('ada', { action: 'send-invite', account_id: 'bob-shared', list_id: 'dave-list' });
      expect(res.data.accountRouting).toEqual(expect.objectContaining({ fromAccountId: 'bob-shared', toAccountId: 'ada-acc' }));
      expect(invitesSent().map(senderOf)).toEqual([expect.stringContaining('ada-acc')]);
      expect(requestsNaming('dave-private')).toEqual([]);
    } finally {
      delete process.env.LINKEDIN_DAILY_INVITE_ABSOLUTE_MAX;
    }
  });

  it('somebody who may not change the list learns nothing about its account', async () => {
    const res = await emma('carol', { action: 'send-invite', account_id: 'carol-acc', list_id: 'dave-list' });

    expect(res.success).toBe(true);
    expect(invitesSent().map(senderOf)).toEqual([expect.stringContaining('carol-acc')]);
  });
});

describe('a lapsed list given another account, or none', () => {
  beforeEach(() => addList('carol-stale', 'carol', 'pool-acc'));

  const editors = [
    ['carol', 'carol-acc', 'its owner'],
    ['olivia', 'olivia-acc', 'the org owner'],
    ['ada', 'ada-acc', 'an org admin'],
    ['erin', 'erin-acc', 'a listed editor'],
  ];

  it.each(editors)('%s can choose their own account (%s, %s) and send again', async (userId, accountId) => {
    expectRefused(await invite(userId, 'carol-stale'));

    expect((await assign(userId, 'carol-stale', accountId)).status).toBe(200);
    const res = await invite(userId, 'carol-stale');

    expect(res.body.success).toBe(true);
    expect(invitesSent().map(senderOf)).toEqual([expect.stringContaining(accountId)]);
  });

  it.each(editors)('%s can clear it, and then sends from %s as on a list never assigned (%s)', async (userId, accountId) => {
    expect((await assign(userId, 'carol-stale', null)).status).toBe(200);
    expect(store.lists.get('carol-stale')!.linkedInAccountId).toBeNull();

    const res = await invite(userId, 'carol-stale');

    expect(res.body.success).toBe(true);
    expect(invitesSent().map(senderOf)).toEqual([expect.stringContaining(accountId)]);
  });

  it('a legacy row can be chosen by the id the portal holds, and is stored under the provider id', async () => {
    addList('lena-stale', 'lena', 'pool-acc');

    expect((await assign('lena', 'lena-stale', 'lena-stored')).status).toBe(200);
    expect(store.lists.get('lena-stale')!.linkedInAccountId).toBe('lena-provider');
    const res = await invite('lena', 'lena-stale');

    expect(res.body.success).toBe(true);
    expect(invitesSent().map(senderOf)).toEqual([expect.stringContaining('lena-provider')]);
  });

  it("an account that is not on the chooser's own record is still turned down", async () => {
    expect((await assign('erin', 'carol-stale', 'carol-acc')).status).toBe(400);
    expect(store.lists.get('carol-stale')!.linkedInAccountId).toBe('pool-acc');
  });

  it("a list that never had an account sends from the sender's own, as before", async () => {
    const res = await invite('carol', 'carol-list');

    expect(res.body.success).toBe(true);
    expect(invitesSent().map(senderOf)).toEqual([expect.stringContaining('carol-acc')]);
  });
});

describe('a manual message never borrows a site-wide account', () => {
  it.each([['a list with no account', 'nils-list', null], ['a list whose account has lapsed', 'nils-stale', 'victim-acc']])(
    'on %s, a sender with no account of their own is told to connect one', async (_label, listId, assigned) => {
      addUser('nils', []);
      addList(listId as string, 'nils', assigned as string | null);
      provider.firstDegree = true;

      const res = await message('nils', listId as string);

      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/No LinkedIn account connected/);
      expect(sentAnything()).toEqual([]);
      expect(requestsNaming('pool-acc')).toEqual([]);
    });
});

describe('drafts and reads when the organization cannot be read', () => {
  it("still answer on a list whose account needs that read, from the caller's own account", async () => {
    addList('ada-stale', 'ada', 'victim-acc');
    connect('ada-acc');
    const orgRead = jest.spyOn(orgDb, 'getOrgMembers').mockRejectedValue(new Error('storage unavailable'));
    try {
      const details = await getLeadDetails('ada-stale', 'lead-1', 'ada');
      const followUps = await getLeadsNeedingFollowup('ada-stale', 'ada', {});
      const statuses = await getLeadConversationStatuses('ada-stale', 'ada', {});

      expect(orgRead).toHaveBeenCalled();
      expect(details.lead.linkedInConnectionStatus.isConnected).toBe(true);
      expect(followUps.success).toBe(true);
      expect(followUps.warning).toMatch(/could not be checked/);
      expect(statuses.success).toBe(true);
      expect(statuses.note).toMatch(/could not be checked/);
      expect(requestsNaming('victim-acc')).toEqual([]);
    } finally {
      orgRead.mockRestore();
    }
  });

  it('say so, rather than report no account or no connection, to a caller with no account of their own', async () => {
    addUser('nils', [], { orgId: 'org-1', orgRole: 'member' });
    addList('nils-stale', 'nils', 'victim-acc');
    const orgRead = jest.spyOn(orgDb, 'getOrgMembers').mockRejectedValue(new Error('storage unavailable'));
    try {
      const followUps = await getLeadsNeedingFollowup('nils-stale', 'nils', {});
      const details = await getLeadDetails('nils-stale', 'lead-1', 'nils');

      expect(followUps.success).toBe(false);
      expect(followUps.error).toMatch(/could not be checked.*Try again/);
      expect(details.lead.linkedInConnectionStatus).toEqual({ isConnected: false, note: expect.stringMatching(/could not be checked/) });
    } finally {
      orgRead.mockRestore();
    }
  });
});
