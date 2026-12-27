/**
 * ENG-2840: the Emma outreach tool, the CRM LinkedIn routes and the Unipile SDK itself may only
 * act with an account the caller may use, and a caller-supplied id never changes which provider
 * endpoint is called. Only storage and outgoing HTTP are replaced (see fixtures/unipileHarness).
 */
import express from 'express';
import request from 'supertest';

// ENG-3401: the account-level outreach pause is off here (it is tested in services/__tests__/outreachPause*.test.ts).
jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null) }));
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
jest.mock('../utils/secretsManager', () =>
  require('./fixtures/unipileHarness').secretsModule(jest.requireActual('../utils/secretsManager')));
jest.mock('../middleware/auth', () =>
  require('./fixtures/unipileHarness').authModule(jest.requireActual('../middleware/auth')));

import crmRouter from '../routes/crm';
import outreachOnboardingRouter from '../routes/outreachOnboarding';
import { reserveWriteSlot } from '../services/linkedInWritePacer';
import { linkedinOutreach } from '../emma/impl/linkedin';
import { linkedInOutreachService } from '../services/linkedInOutreachService';
import { initUnipileProfileService } from '../services/unipileProfileServiceFactory';
import { __resetUnipileProfileServiceForTesting } from '../services/unipileProfileService';
import { initUnipileCompanyService } from '../services/unipileCompanyServiceFactory';
import {
  MINUTE, addUser, provider, providerAccount, requestLines, requestsNaming, resetWorld, setSitePool, store, unipileRow,
} from './fixtures/unipileHarness';

const app = express();
app.use(express.json());
app.use('/api/crm', crmRouter);
app.use('/api/onboarding', outreachOnboardingRouter);

const OLD = 90 * 24 * 60 * MINUTE;
const noLLM = (async () => { throw new Error('no model call expected'); }) as any;
const outreach = (userId: string, args: Record<string, unknown>) =>
  linkedinOutreach(noLLM, userId, args).catch((err: any) => ({ success: false, error: String(err?.message ?? err) }));

// One account per write test: the send pacer keeps state per account.
const writers = Array.from({ length: 10 }, (_, i) => `writer-${i + 1}`);

beforeAll(() => initUnipileCompanyService());

beforeEach(() => {
  resetWorld();
  __resetUnipileProfileServiceForTesting();
  initUnipileProfileService();
  store.orgs.set('org-1', { orgId: 'org-1', ownerUserId: 'olivia', shareSettings: { crm: { enabled: true } } });
  addUser('victim', [unipileRow('victim-acc')]);
  addUser('mallory', [unipileRow('mallory-acc')]);
  addUser('olivia', [], { orgId: 'org-1', orgRole: 'owner' });
  addUser('bob', [unipileRow('bob-shared', { sharedWithOrg: true }), unipileRow('bob-private')], { orgId: 'org-1', orgRole: 'member' });
  addUser('carol', [unipileRow('carol-acc')], { orgId: 'org-1', orgRole: 'member' });
  addUser('legacy', [unipileRow('stored-id', { config: { unipile_account_id: 'provider-id' } })]);
  for (const w of writers) addUser(w, [unipileRow(`${w}-acc`)]);
  const ids = ['victim-acc', 'mallory-acc', 'bob-shared', 'bob-private', 'carol-acc', 'stored-id', 'provider-id', 'pool-acc', 'pool-off', ...writers.map((w) => `${w}-acc`)];
  for (const id of ids) provider.accounts.set(id, providerAccount(id, OLD));
  setSitePool([{ account_id: 'pool-acc' }, { account_id: 'pool-off', enabled: false }]);
});

const profileLookups = () => provider.requests.filter((r) => r.query.get('linkedin_sections') === '*');

describe('Emma linkedin_outreach: which account a caller may name', () => {
  const everyAction: Array<[string, Record<string, unknown>]> = [
    ['get-profile', { provider_id: 'someone' }],
    ['search-people', { keywords: 'cto' }],
    ['get-company', { company_id: 'acme' }],
    ['search-parameters', { type: 'COMPANY', keywords: 'acme' }],
    ['list-post-engagers', { post_id: 'urn:li:activity:123' }],
    ['list-connections', {}],
    ['list-sent-invitations', {}],
    ['list-received-invitations', {}],
    ['update-conversation-history', { provider_id: 'someone', list_id: 'l', lead_id: 'x' }],
    ['not-an-action', {}],
  ];

  it.each(everyAction)("%s refuses another customer's account", async (action, args) => {
    const result = await outreach('mallory', { action, account_id: 'victim-acc', ...args });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not connected to your profile/);
    expect(requestsNaming('victim-acc')).toEqual([]);
  });

  it("refuses a teammate's account that is not shared with the org", async () => {
    const result = await outreach('carol', { action: 'list-connections', account_id: 'bob-private' });

    expect(result.success).toBe(false);
    expect(requestsNaming('bob-private')).toEqual([]);
  });

  it('refuses a disabled site-wide account', async () => {
    const result = await outreach('mallory', { action: 'get-profile', account_id: 'pool-off', provider_id: 'someone' });

    expect(result.success).toBe(false);
    expect(requestsNaming('pool-off')).toEqual([]);
  });

  it("refuses to list a site-wide account's connections", async () => {
    const result = await outreach('mallory', { action: 'list-connections', account_id: 'pool-acc' });

    expect(result.success).toBe(false);
    expect(requestsNaming('pool-acc')).toEqual([]);
  });

  it("reads with the caller's own account", async () => {
    const result = await outreach('mallory', { action: 'get-profile', account_id: 'mallory-acc', provider_id: 'someone' });

    expect(result.success).toBe(true);
    expect(result.data.usedSharedAccount).toBe(false);
  });

  it("reads with the caller's own account when none is named", async () => {
    const result = await outreach('mallory', { action: 'get-profile', provider_id: 'someone' });

    expect(result.success).toBe(true);
    expect(profileLookups().map((r) => r.query.get('account_id'))).toEqual(['mallory-acc']);
  });

  it('lists connections of an account a teammate shared with the org', async () => {
    const result = await outreach('carol', { action: 'list-connections', account_id: 'bob-shared' });

    expect(result.success).toBe(true);
    expect(requestLines()).toContain('GET /api/v1/users/relations');
  });

  it('accepts an enabled site-wide account echoed back for a profile read', async () => {
    const result = await outreach('mallory', { action: 'get-profile', account_id: 'pool-acc', provider_id: 'someone' });

    expect(result.success).toBe(true);
    expect(result.data).toEqual(expect.objectContaining({ usedSharedAccount: true, sharedAccountId: 'pool-acc' }));
  });

  it("accepts the provider id of the caller's own legacy row", async () => {
    const result = await outreach('legacy', { action: 'list-connections', account_id: 'provider-id' });

    expect(result.success).toBe(true);
  });
});

describe('Emma linkedin_outreach: which lead a send or a history sync may write to', () => {
  const lead = (listId: string, ownerId: string) => {
    store.lists.set(listId, { listId, userId: ownerId });
    store.leads.set(`${listId}/lead-1`, { listId, leadId: 'lead-1', linkedin: 'https://www.linkedin.com/in/prospect/' });
  };
  const olivia = () => {
    addUser('olivia', [unipileRow('olivia-acc')], { orgId: 'org-1', orgRole: 'owner' });
    provider.accounts.set('olivia-acc', providerAccount('olivia-acc', OLD));
  };
  const inmail = (userId: string, listId: string) =>
    outreach(userId, {
      action: 'send-inmail', account_id: `${userId}-acc`, provider_id: 'ACo-prospect',
      subject: 'Hello', message: 'A note', list_id: listId, lead_id: 'lead-1',
    });
  const syncHistory = (userId: string, listId: string) =>
    outreach(userId, {
      action: 'update-conversation-history', account_id: `${userId}-acc`, provider_id: 'ACo-prospect',
      list_id: listId, lead_id: 'lead-1',
    });
  const written = () => ({
    events: store.emailEvents.map((e) => [e.eventType, e.emailDomain]),
    stamps: store.syncStamps.map((s) => s.listId),
  });
  const nothing = { events: [], stamps: [] };

  beforeEach(() => {
    lead('victim-list', 'victim');
    lead('bob-list', 'bob');
    lead('writer-8-list', 'writer-8');
    provider.messages.push({ id: 'm1', provider_id: 'pm1', text: 'private words', is_sender: 1, is_event: 0, sender_id: 'me', timestamp: '2026-12-01T00:00:00.000Z' });
  });

  it("sends an InMail but writes nothing to another customer's lead", async () => {
    const result = await inmail('writer-7', 'victim-list');

    expect(result.success).toBe(true);
    expect(requestLines()).toContain('POST /api/v1/chats');
    expect(written()).toEqual(nothing);
  });

  it("records an InMail on the caller's own lead", async () => {
    const result = await inmail('writer-8', 'writer-8-list');

    expect(result.success).toBe(true);
    expect(written()).toEqual({ events: [['linkedin.inmail.sent', 'linkedin-writer-8-list']], stamps: ['writer-8-list'] });
  });

  it("writes no InMail to a teammate's lead the caller may only read", async () => {
    const result = await inmail('carol', 'bob-list');

    expect(result.success).toBe(true);
    expect(written()).toEqual(nothing);
  });

  it("records an InMail on a teammate's lead the org owner may change", async () => {
    olivia();

    const result = await inmail('olivia', 'bob-list');

    expect(result.success).toBe(true);
    expect(written().stamps).toEqual(['bob-list']);
  });

  it.each([
    ["another customer's list", 'mallory', 'victim-list'],
    ["a teammate's list the caller may only read", 'carol', 'bob-list'],
    ['a list that does not exist', 'mallory', 'no-such-list'],
  ])('refuses to sync history onto %s', async (_label, userId, listId) => {
    const result = await syncHistory(userId, listId);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/permission to change/);
    expect(written()).toEqual(nothing);
    expect(requestLines().filter((line) => line.includes('/chat'))).toEqual([]);
  });

  it("syncs history onto the caller's own lead", async () => {
    const result = await syncHistory('writer-8', 'writer-8-list');

    expect(result.success).toBe(true);
    expect(written()).toEqual({ events: [['linkedin.message.sent', 'linkedin-writer-8-list']], stamps: ['writer-8-list'] });
  });

  it("syncs history onto a teammate's lead the org owner may change", async () => {
    olivia();

    const result = await syncHistory('olivia', 'bob-list');

    expect(result.success).toBe(true);
    expect(written().stamps).toEqual(['bob-list']);
  });

  it.each([
    ["withdraws a stale invitation but records nothing on another customer's list", 'writer-9', 'victim-list', []],
    ["records a withdrawal on the caller's own list", 'writer-10', 'writer-10-list', ['writer-10-list']],
  ])('%s', async (_label, userId, listId, recordedOn) => {
    lead('writer-10-list', 'writer-10');
    store.pendingInvitations.push({
      accountId: `${userId}-acc`, invitationId: '7234567890123456789', invitedUserName: 'Prospect',
      publicProfileUrl: 'https://www.linkedin.com/in/prospect/', sentAt: '2026-01-01T00:00:00.000Z',
    });

    const result = await outreach(userId, {
      action: 'withdraw-stale-invitations', account_id: `${userId}-acc`, older_than_days: 30, max_withdrawals: 1, list_id: listId,
    });

    expect(result.success).toBe(true);
    expect(requestLines()).toContain('DELETE /api/v1/users/invite/sent/7234567890123456789');
    expect(store.engagements.map((e) => e.listId)).toEqual(recordedOn);
  });
});

describe('caller-supplied ids cannot change the provider endpoint', () => {
  const crafted: Array<[string, Record<string, unknown>]> = [
    ['a profile URL with a dot segment', { action: 'get-profile', profile_url: 'https://www.linkedin.com/in/../accounts' }],
    ['a profile URL with an encoded dot segment', { action: 'get-profile', profile_url: 'https://www.linkedin.com/in/%2E%2E' }],
    ['a provider id with separators', { action: 'get-profile', provider_id: '../accounts' }],
    ['a provider id with a backslash', { action: 'get-profile', provider_id: '..\\accounts' }],
    ['a provider id with an encoded separator', { action: 'get-profile', provider_id: 'a%2F..%2Faccounts' }],
    ['a provider id with a tab inside a dot segment', { action: 'get-profile', provider_id: '.\t.' }],
    ['a provider id with a query string', { action: 'get-profile', provider_id: 'someone?account_id=victim-acc' }],
    ['a company id with separators', { action: 'get-company', company_id: '../../accounts' }],
  ];

  it.each(crafted)('Emma refuses %s', async (_label, args) => {
    const result = await outreach('mallory', { account_id: 'mallory-acc', ...args });

    expect(result.success).toBe(false);
    // Only the session preflight (its own account record and own profile) may have gone out.
    const allowed = ['GET /api/v1/accounts/mallory-acc', 'GET /api/v1/users/slug-mallory-acc'];
    expect(requestLines().filter((line) => !allowed.includes(line))).toEqual([]);
  });

  it.each([
    'https://www.linkedin.com/in/john-doe?originalSubdomain=uk',
    'https://www.linkedin.com/in/john-doe/details/experience/',
    'https://www.linkedin.com/in/john-doe/#about',
    'https://www.linkedin.com/in/john-doe/',
    // The profile cache keys on the first /in/, so the lookup must be for the same person.
    'https://www.linkedin.com/in/john-doe/overlay/in/someone-else',
  ])('reduces %s to the profile id', async (profileUrl) => {
    const result = await outreach('mallory', { action: 'get-profile', account_id: 'mallory-acc', profile_url: profileUrl });

    expect(result.success).toBe(true);
    expect(profileLookups().map((r) => [r.path, r.query.get('account_id')])).toEqual([['/api/v1/users/john-doe', 'mallory-acc']]);
  });

  it.each([
    [{ profile_url: 'https://www.linkedin.com/in/j%C3%B6rg-m' }, '/api/v1/users/j%C3%B6rg-m'],
    [{ provider_id: 'urn:li:member:12345' }, '/api/v1/users/urn:li:member:12345'],
    [{ provider_id: 'ACoAAB_x-y' }, '/api/v1/users/ACoAAB_x-y'],
  ])('still looks up %j', async (target, path) => {
    const result = await outreach('mallory', { action: 'get-profile', account_id: 'mallory-acc', ...target });

    expect(result.success).toBe(true);
    expect(profileLookups().map((r) => r.path)).toEqual([path]);
  });

  it('a refused company URL leaves no cached answer behind for the real company', async () => {
    const refused = await outreach('mallory', { action: 'get-company', account_id: 'mallory-acc', company_id: 'https://www.linkedin.com/company/acme-co' });
    expect(refused.success).toBe(false);

    await outreach('victim', { action: 'get-company', account_id: 'victim-acc', company_id: 'acme-co' });

    expect(requestLines()).toContain('GET /api/v1/linkedin/company/acme-co');
  });

  const accept = (userId: string, invitationId: string) =>
    request(app).post(`/api/crm/linkedin/received-invitations/${encodeURIComponent(invitationId)}/accept`)
      .set('x-test-user', userId).send({ accountId: `${userId}-acc`, sharedSecret: 'placeholder' });
  const withdraw = (userId: string, invitationId: string) =>
    request(app).post(`/api/crm/linkedin/sent-invitations/${encodeURIComponent(invitationId)}/withdraw`)
      .set('x-test-user', userId).send({ accountId: `${userId}-acc` });

  it('CRM invitation withdraw cannot delete another account', async () => {
    const res = await withdraw('writer-1', '../../../accounts/victim-acc');

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(provider.requests).toEqual([]);
  });

  it('CRM invitation accept cannot post to another endpoint', async () => {
    const res = await accept('writer-2', '../../../webhooks');

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(provider.requests).toEqual([]);
  });

  it('CRM invitation withdraw still works', async () => {
    const res = await withdraw('writer-3', '7234567890123456789');

    expect(res.status).toBe(200);
    expect(requestLines()).toEqual(['DELETE /api/v1/users/invite/sent/7234567890123456789']);
  });

  it('CRM invitation accept still works', async () => {
    const res = await accept('writer-4', '7234567890123456789');

    expect(res.status).toBe(200);
    expect(requestLines()).toEqual(['POST /api/v1/users/invite/received/7234567890123456789']);
  });

  it('Emma accept-invitation cannot post to another endpoint', async () => {
    const result = await outreach('writer-5', { action: 'accept-invitation', account_id: 'writer-5-acc', invitation_id: '../../../webhooks', shared_secret: 'placeholder' });

    expect(result.success).toBe(false);
    expect(provider.requests.filter((r) => r.method !== 'GET')).toEqual([]);
  });

  it('Emma cancel-invitation cannot delete another account', async () => {
    const result = await outreach('writer-6', { action: 'cancel-invitation', account_id: 'writer-6-acc', invitation_id: '../../../accounts/victim-acc' });

    expect(result.success).toBe(false);
    expect(provider.requests.filter((r) => r.method !== 'GET')).toEqual([]);
  });
});

describe('every Unipile SDK resource goes through the path check', () => {
  const rejected: Array<[string, (client: any) => Promise<unknown>]> = [
    ['an empty account id', (c) => c.account.getOne('')],
    ['a blank account id', (c) => c.account.getOne('   ')],
    ['a dot account id', (c) => c.account.delete('..')],
    ['a padded dot account id', (c) => c.account.delete(' .. ')],
    ['a webhook id with separators', (c) => c.webhook.delete('../accounts/victim-acc')],
    ['a chat id with separators', (c) => c.messaging.getChat('a/../../accounts')],
    ['a company id with a query', (c) => c.users.getCompanyProfile({ account_id: 'a', identifier: 'x?y=1' })],
    ['a post id with a fragment', (c) => c.users.getPost({ account_id: 'a', post_id: 'x#y' })],
    ['an invitation id with a newline', (c) => c.users.cancelInvitationSent({ account_id: 'a', invitation_id: 'x\ny' })],
    ['an invitation id with an encoded backslash', (c) => c.users.cancelInvitationSent({ account_id: 'a', invitation_id: 'x%5Cy' })],
    ['a raw request with a missing segment', (c) => c.request.send({ method: 'GET', path: ['users', undefined], parameters: {} })],
  ];

  it.each(rejected)('rejects %s before anything is sent', async (_label, call) => {
    const client = await linkedInOutreachService.getClient();

    await expect(call(client)).rejects.toThrow(/Invalid LinkedIn/);
    expect(provider.requests).toEqual([]);
  });

  it('does not read a rejected id as a disconnected session', async () => {
    await expect(linkedInOutreachService.probeAccountSession('x/y')).resolves.toBe('unknown');
  });

  it('lets ordinary ids through, including URNs', async () => {
    const client = await linkedInOutreachService.getClient();

    await client.users.getPost({ account_id: 'a', post_id: 'urn:li:ugcPost:123' });

    expect(requestLines()).toEqual(['GET /api/v1/posts/urn:li:ugcPost:123']);
  });
});

describe('POST /api/crm/check-linkedin-connections', () => {
  const url = 'https://www.linkedin.com/in/known-person/';
  const check = (userId: string, listId: string) =>
    request(app).post('/api/crm/check-linkedin-connections').set('x-test-user', userId).send({ urls: [url], listId });

  beforeEach(() => {
    store.lists.set('victim-list', { listId: 'victim-list', userId: 'victim', linkedInAccountId: 'victim-acc' });
    store.lists.set('bob-list', { listId: 'bob-list', userId: 'bob', linkedInAccountId: 'bob-shared' });
    store.connections.push(
      { accountId: 'victim-acc', publicProfileUrl: url, connectedAt: 1 },
      { accountId: 'bob-shared', publicProfileUrl: url, connectedAt: 2 },
    );
  });

  it("does not report another customer's connections through their list id", async () => {
    const res = await check('mallory', 'victim-list');

    expect(res.status).toBe(200);
    expect(res.body.connected).toEqual([]);
  });

  it("still reports the connections behind the caller's own list", async () => {
    const res = await check('victim', 'victim-list');

    expect(res.body.connected).toHaveLength(1);
  });

  it('still reports the connections behind a list shared within the org', async () => {
    const res = await check('carol', 'bob-list');

    expect(res.body.connected).toHaveLength(1);
  });
});

describe('a padded identifier cannot cache a failure under the real one', () => {
  it.each([
    ['profile', { action: 'get-profile' }, 'provider_id', 'padded-person', '/api/v1/users/padded-person'],
    ['company', { action: 'get-company' }, 'company_id', 'padded-firm', '/api/v1/linkedin/company/padded-firm'],
  ])("another customer's %s lookup is unaffected", async (_kind, args, field, id, path) => {
    const padded = await outreach('mallory', { ...args, account_id: 'mallory-acc', [field]: `  ${id} ` });
    const plain = await outreach('carol', { ...args, account_id: 'carol-acc', [field]: id });

    expect(padded.success).toBe(true);
    expect(plain.success).toBe(true);
    // One lookup went out, for the id itself, and the second was answered from the cache it filled.
    expect(provider.requests.filter((r) => decodeURIComponent(r.path).includes(id)).map((r) => r.path)).toEqual([path]);
  });
});

describe('a failed lookup answers only for the spelling that was sent', () => {
  const cases: Array<[string, Record<string, unknown>, string, string, string]> = [
    ['profile', { action: 'get-profile' }, 'provider_id', 'acocaseexact', 'ACoCaseExact'],
    ['company', { action: 'get-company' }, 'company_id', 'casefirm', 'CaseFirm'],
  ];
  const sentFor = (id: string) => provider.requests.filter((r) => decodeURIComponent(r.path).includes(id));

  it.each(cases)('a %s id in the wrong case does not fail it for another customer', async (_kind, args, field, wrong, right) => {
    const miss = await outreach('mallory', { ...args, account_id: 'mallory-acc', [field]: wrong });
    const found = await outreach('carol', { ...args, account_id: 'carol-acc', [field]: right });

    expect(miss.success).toBe(false);
    expect(found.success).toBe(true);
  });

  // Ids of their own: the services also keep rows in process memory, which outlives a test.
  it.each([
    ['profile', { action: 'get-profile' }, 'provider_id', 'acocaseagain'],
    ['company', { action: 'get-company' }, 'company_id', 'casefirmagain'],
  ])('a repeated %s failure is still answered without asking again', async (_kind, args, field, wrong) => {
    await outreach('mallory', { ...args, account_id: 'mallory-acc', [field]: wrong });
    const asked = sentFor(wrong).length;

    const again = await outreach('carol', { ...args, account_id: 'carol-acc', [field]: wrong });

    expect(asked).toBeGreaterThan(0);
    expect(again.success).toBe(false);
    expect(sentFor(wrong)).toHaveLength(asked);
  });
});

describe("a legacy row named by the provider's id", () => {
  const asLegacy = (path: string) => request(app).get(`/api/crm/linkedin/${path}`).set('x-test-user', 'legacy');

  beforeEach(() => {
    store.pendingInvitations.push({ accountId: 'provider-id', invitationId: 'inv-9', sentAt: '2026-11-01T00:00:00.000Z' });
  });
  afterEach(() => { delete process.env.LINKEDIN_WRITE_MIN_GAP_MS; });

  it.each(['sent-invitations?accountId=provider-id', 'sent-invitations'])('lists its pending invitations (%s)', async (path) => {
    const res = await asLegacy(path);

    expect(res.status).toBe(200);
    expect(res.body.accountId).toBe('provider-id');
    expect(res.body.invitations).toHaveLength(1);
  });

  it('lists the invitations it received', async () => {
    const res = await asLegacy('received-invitations?accountId=provider-id');

    expect(res.status).toBe(200);
    expect(requestsNaming('provider-id').length).toBeGreaterThan(0);
  });

  it.each(['daily-quota?accountId=provider-id', 'daily-quota?accountId=stored-id', 'daily-quota'])(
    'reports its quota and the cooldown its sends are paced under (%s)', async (path) => {
      process.env.LINKEDIN_WRITE_MIN_GAP_MS = '60000';
      await reserveWriteSlot('stored-id', { sleep: async () => undefined });

      const res = await asLegacy(path);

      expect(res.status).toBe(200);
      expect(res.body.cooldown.active).toBe(true);
    });

  it('is still counted as one account when a draft picks its invitation length', async () => {
    store.users.get('legacy')!.connected_accounts[0].config.is_premium = true;

    const res = await request(app).post('/api/onboarding/outreach/draft-invites').set('x-test-user', 'legacy').send({ prospects: [] });

    expect(res.body.charLimit).toBe(300);
  });

  it('is not reported to Emma as a shared account', async () => {
    const result = await outreach('legacy', { action: 'get-profile', account_id: 'provider-id', provider_id: 'someone-else' });

    expect(result.data.usedSharedAccount).toBe(false);
  });

  it.each(['sent-invitations', 'received-invitations', 'daily-quota'])("still refuses another customer's id on %s", async (path) => {
    const res = await asLegacy(`${path}?accountId=victim-acc`);

    expect(res.status).toBe(403);
    expect(requestsNaming('victim-acc')).toEqual([]);
  });
});

describe('the shared lookup caches and a failing lookup', () => {
  const kinds: Array<[string, Record<string, unknown>, string]> = [
    ['profile', { action: 'get-profile' }, 'provider_id'],
    ['company', { action: 'get-company' }, 'company_id'],
  ];
  type Fault = [string, number, string, string];
  const perKind = (faults: Fault[]) => kinds.flatMap(([kind, args, field]) =>
    faults.map(([label, status, type, title]) => ({ kind, args, field, label, fault: { status, type, title } })));

  /** One account's lookup fails, then another customer looks the same thing up. */
  async function twoLookups({ kind, args, field, label, fault }: ReturnType<typeof perKind>[number]) {
    // Ids of their own: the services also keep rows in process memory, which outlives a test.
    const id = `${kind}-${label}`.replace(/[^a-z0-9]+/g, '-');
    provider.lookupFailures.set('mallory-acc', fault);
    const first = await outreach('mallory', { ...args, account_id: 'mallory-acc', [field]: id });
    const second = await outreach('carol', { ...args, account_id: 'carol-acc', [field]: id });
    const askedAgain = requestsNaming('carol-acc').some((r) => decodeURIComponent(r.path).endsWith(`/${id}`));
    return { first, second, askedAgain };
  }

  it.each(perKind([
    ['disconnected', 401, 'errors/disconnected_account', 'Disconnected account'],
    ['bad credentials', 401, 'errors/invalid_credentials', 'Invalid credentials'],
    ['restricted', 403, 'errors/account_restricted', 'Account restricted'],
    ['rate limited', 429, 'errors/too_many_requests', 'Too many requests'],
    ['restricted without an auth status', 422, 'errors/account_restricted', 'Account restricted'],
    ['expired credentials', 422, 'errors/expired_credentials', 'Action required'],
    ['checkpoint', 422, 'errors/checkpoint_error', 'Verification required'],
    ['removed', 404, 'errors/resource_not_found', 'Account not found'],
  ]))('a $kind lookup through a $label account does not fail it for another customer', async (scenario) => {
    const { first, second } = await twoLookups(scenario);

    expect(first.success).toBe(false);
    expect(second.success).toBe(true);
  });

  it.each(perKind([
    ['server fault', 500, 'errors/unexpected_error', 'Internal error'],
    ['unknown target', 404, 'errors/resource_not_found', 'Resource not found'],
  ]))('a $kind lookup failing with a $label is still answered from the cache', async (scenario) => {
    const { second, askedAgain } = await twoLookups(scenario);

    expect(second.success).toBe(false);
    expect(askedAgain).toBe(false);
  });
});
