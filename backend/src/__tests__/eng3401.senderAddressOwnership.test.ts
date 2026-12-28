/**
 * ENG-3401: a sender address used for a Resend send must belong to the account (one of its own registered sending domains).
 * Route level: the CRM lead send, reply, group send, group test send and the sequence step test send, through the real
 * sendAsSender, with only Resend and storage mocked.
 */

import { readdirSync, readFileSync } from 'fs';
import { join, relative } from 'path';
import request from 'supertest';
import express from 'express';

// ENG-3401: the account-level outreach pause is off here (it is tested in services/__tests__/outreachPause*.test.ts).
jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null) }));
jest.mock('../server', () => ({ io: { to: jest.fn().mockReturnValue({ emit: jest.fn() }), emit: jest.fn() }, app: {} }));
jest.mock('../controllers/templates', () => ({
  createTemplate: jest.fn(), getTemplates: jest.fn(), getTemplate: jest.fn(), updateTemplate: jest.fn(), deleteTemplate: jest.fn(), publishTemplate: jest.fn(),
}));

const mockUser: { current: any } = { current: null };
/** Other accounts, by id; any other id reads as the caller. */
const mockOthers: Record<string, any> = {};
jest.mock('../services/db', () => ({
  crmDb: {
    getLeadById: jest.fn(),
    getLeadListById: jest.fn(),
    // ENG-3401: the do-not-contact guard reads list owners in batches; answered from the getLeadListById mock each test sets.
    getLeadListOwners: jest.fn(async (ids: string[]) => {
      const { crmDb: db } = jest.requireMock('../services/db');
      return new Map(await Promise.all(ids.map(async (id) => [id, id === 'list-b' ? 'user-b' : ((await db.getLeadListById(id)) as any)?.userId || undefined] as const)));
    }),
    updateLead: jest.fn().mockResolvedValue(undefined),
    getLeadsByListId: jest.fn(),
    findAllLeadsByEmail: jest.fn().mockResolvedValue([]),
  },
  orgDb: { getOrgMembers: jest.fn().mockResolvedValue([]), getOrgById: jest.fn(async (id: string) => (['org-a', 'org-b'].includes(id) ? { orgId: id } : null)) },
  taskDb: { getTaskById: jest.fn() },
  subscriberDb: { getAllTaskSubscribers: jest.fn() },
  userDb: { getUserById: jest.fn(async (id: string) => (id in mockOthers ? mockOthers[id] : mockUser.current)) },
}));
jest.mock('../services/emailEventsDb', () => ({ emailEventsDb: { getEventsByEmailDomain: jest.fn(), getEventsByEmailDomainAndLeadEmail: jest.fn() } }));
jest.mock('../services/agentModeService', () => ({ agentModeService: { searchWeb: jest.fn() } }));
jest.mock('../utils/llmService', () => ({ createLLMService: jest.fn(), LLMService: jest.fn() }));
// The account has a company mailing address (a group email needs one; that check is tested in crm.groupEmail.test.ts).
jest.mock('../services/mailingAddress', () => ({
  ...jest.requireActual('../services/mailingAddress'),
  getMailingAddress: jest.fn().mockResolvedValue('Acme, 1 Main St, Austin TX'),
  getMailingAddressOrNull: jest.fn().mockResolvedValue('Acme, 1 Main St, Austin TX'),
}));
jest.mock('../services/settingsService', () => {
  const getSetting = jest.fn();
  return { settingsService: { getSetting, getSettingConsistent: (name: string) => getSetting(name), setSetting: jest.fn() } };
});
jest.mock('../services/senderUsageTrackerFactory', () => ({
  senderUsageTracker: { reserveSend: jest.fn().mockResolvedValue(undefined), releaseSend: jest.fn().mockResolvedValue(undefined), getUsage: jest.fn() },
}));
jest.mock('../services/resendService', () => ({ resendService: { sendEmail: jest.fn() } }));
jest.mock('../services/emailProviderService', () => ({ getEmailProvider: jest.fn(), bootstrapEmailProviders: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/leadListAlertService', () => ({ leadListAlertService: { handleLeadEvent: jest.fn() } }));
jest.mock('../utils/s3Utils', () => ({ uploadFileToS3: jest.fn() }));
jest.mock('../services/agentMode/linkedInDailyVolumeGate', () => ({ resolveLinkedInAccountForWrite: jest.fn() }));
jest.mock('../services/dripSequenceDb', () => ({ dripSequenceDb: {}, SequenceNotFoundError: class extends Error {}, SequenceAuthError: class extends Error {} }));
jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'user-a', email: 'owner@tenant-a.com' }; next(); },
  AuthenticatedRequest: {},
}));

const mockHolders: Record<string, { holderUserId: string; orgId?: string; released?: true }> = {};
const mockHolder = jest.fn(async (domain: string) => mockHolders[domain] ?? null);
jest.mock('../services/emailDomainClaimService', () => ({ ...jest.requireActual('../services/emailDomainClaimService'), emailDomainHolder: (d: string) => mockHolder(d) }));

import crmRouter from '../routes/crm';
import sequenceRouter from '../routes/sequences';
import { crmDb, orgDb, userDb } from '../services/db';
import { getEmailProvider } from '../services/emailProviderService';
import { emailEventsDb } from '../services/emailEventsDb';
import { senderAddressProblem, taskCustomFromLine } from '../services/senderAddressPolicy';
import { resendService } from '../services/resendService';
import { settingsService } from '../services/settingsService';
import { __setGroupEmailStoreClientForTests } from '../services/groupEmailPendingBatchService';
import { InMemoryDynamo } from './helpers/inMemoryDynamo';
import { senderUsageTracker } from '../services/senderUsageTrackerFactory';

const app = express();
app.use(express.json());
app.use('/api/crm/sequences', sequenceRouter);
app.use('/api/crm', crmRouter);

const TENANT_A = { userId: 'user-a', email: 'owner@tenant-a.com', emailDomains: [{ id: 'd1', domain: 'tenant-a.com', status: 'verified', addedAt: '2026-01-01T00:00:00.000Z' }] };
const LEAD = { leadId: 'lead-1', listId: 'list-1', userId: 'user-a', email: 'prospect@realcorp.io', status: 'new' };
const LIST = { listId: 'list-1', userId: 'user-a', listType: 'leads' };
const body = { subject: 'Hello', htmlContent: '<p>Hi</p>', textContent: 'Hi' };

/** Every route that can fall back to an address the request names. */
const ROUTES: Array<{ name: string; path: string; extra: Record<string, unknown> }> = [
  { name: 'lead send-email', path: '/api/crm/lists/list-1/leads/lead-1/send-email', extra: {} },
  { name: 'lead reply-email', path: '/api/crm/lists/list-1/leads/lead-1/reply-email', extra: { messageId: '<m1@x>' } },
  { name: 'group-email send', path: '/api/crm/lists/list-1/group-email/send', extra: {} },
  { name: 'group-email test', path: '/api/crm/lists/list-1/group-email/test', extra: { recipients: ['me@tenant-a.com'] } },
  { name: 'sequence step test-email', path: '/api/crm/sequences/seq_1/steps/test-email', extra: { recipients: ['me@tenant-a.com'] } },
];

function senderConfig(senders: any[]) {
  (settingsService.getSetting as jest.Mock).mockResolvedValue({ settingValue: JSON.stringify({ senders, defaultSenderId: senders[0]?.id ?? null }) });
}

beforeEach(() => {
  jest.clearAllMocks();
  __setGroupEmailStoreClientForTests(new (new InMemoryDynamo({ 'Dev-AW-Configs': { hash: 'userId', range: 'configId', indexes: { ConfigIdIndex: { hash: 'configId' } } } }).documentClient)() as any);
  for (const d of Object.keys(mockHolders)) delete mockHolders[d];
  for (const id of Object.keys(mockOthers)) delete mockOthers[id];
  mockHolder.mockImplementation(async (domain) => mockHolders[domain] ?? null);
  mockUser.current = TENANT_A;
  (crmDb.getLeadById as jest.Mock).mockResolvedValue({ ...LEAD });
  (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ ...LIST });
  (crmDb.getLeadsByListId as jest.Mock).mockResolvedValue({ items: [{ ...LEAD }], lastEvaluatedKey: undefined });
  (crmDb.findAllLeadsByEmail as jest.Mock).mockResolvedValue([]);
  (resendService.sendEmail as jest.Mock).mockResolvedValue({ id: 'resend-1' });
  senderConfig([]);
  (orgDb.getOrgMembers as jest.Mock).mockResolvedValue([]);
  (emailEventsDb.getEventsByEmailDomainAndLeadEmail as jest.Mock).mockResolvedValue([]);
});

const fromLines = () => (resendService.sendEmail as jest.Mock).mock.calls.map((c) => c[0].from);
/** A refused send: a 4xx, or a 200 whose every recipient failed. Either way nothing reached Resend. */
function expectRefused(res: request.Response) {
  expect(resendService.sendEmail).not.toHaveBeenCalled();
  if (res.status === 200) expect(res.body.sent).toBe(0);
  else expect(res.status).toBeGreaterThanOrEqual(400);
}

describe.each(ROUTES)('$name', ({ path, extra }) => {
  const send = (sender: Record<string, unknown>) => request(app).post(path).send({ ...body, ...extra, ...sender });

  it("refuses an ad-hoc address that does not belong to the account, and uses no daily-limit slot", async () => {
    const res = await send({ senderEmail: 'info@tenant-b.com', senderName: 'Info' });
    expectRefused(res);
    expect(senderUsageTracker.reserveSend).not.toHaveBeenCalled();
    expect(JSON.stringify(res.body)).toMatch(/not on a sending domain registered to your account/);
  });

  it('refuses when no configured sender matches and the address does not belong to the account', async () => {
    senderConfig([{ id: 's1', email: 'sales@tenant-a.com', fromName: 'Sales' }]);
    const res = await send({ senderId: 'gone', senderEmail: 'info@tenant-b.com', senderName: 'Info' });
    expectRefused(res);
  });

  it.each([
    ['look-alike domain', 'info@tenant-a.com.example.net'],
    ['subdomain of the own domain', 'info@mail.tenant-a.com'],
    ['an unrelated short domain', 'info@a.com'],
    ['hyphen look-alike', 'info@tenant-a-com.io'],
    ['a display name in the address', 'Boss <info@tenant-b.com>'],
    ['second address appended', 'me@tenant-a.com, info@tenant-b.com'],
    ['two addresses, one in brackets', 'info@tenant-b.com <me@tenant-a.com>'],
    ['a line break in the address', 'me@tenant-a.com\r\nBcc: other@x.com'],
    ['trailing dot', 'me@tenant-a.com.'],
    ['non-ASCII look-alike', 'me@ten\u0430nt-a.com'],
    ['quoted local part', '"me"@tenant-a.com'],
    ['two at-signs', 'me@tenant-b.com@tenant-a.com'],
    ['surrounding white space', ' me@tenant-a.com '],
    ['a KELVIN SIGN that lowercases to k', 'm\u212Ae@tenant-a.com'],
    ['an accented local part', 'm\u00e9@tenant-a.com'],
  ])('refuses %s', async (_label, senderEmail) => {
    const res = await send({ senderEmail, senderName: 'Me' });
    expectRefused(res);
  });

  it.each([
    ['an address in brackets in the name', 'Info <info@tenant-b.com>'],
    ['another address as the name', 'info@tenant-b.com'],
    ['another address with a look-alike at-sign', 'info\uFF20tenant-b.com'],
    ['a line break in the name', 'Me\r\nBcc: other@x.com'],
    ['a quote in the name', 'Me" <info@tenant-b.com>'],
    ['a bidi override in the name', 'Me\u202Emoc.b-tnanet'],
    ['another address with U+FEFF before its at-sign', 'info\uFEFF@tenant-b.com'],
    ['another address with U+FEFF after its at-sign', 'info@\uFEFFtenant-b.com'],
    ['another address with a zero-width space in it', 'in\u200Bfo@tenant\u200B-b.com'],
    ['another address with a soft hyphen and a word joiner in it', 'info\u00AD@\u2060tenant-b.com'],
    ['an encoded word', '=?utf-8?B?aW5mb0B0ZW5hbnQtYi5jb20=?='],
    ['an encoded word with an invisible character in its opening', '=\u200B?utf-8?Q?x?='],
  ])('refuses %s', async (_label, senderName) => {
    const res = await send({ senderEmail: 'me@tenant-a.com', senderName });
    expectRefused(res);
  });

  it("refuses a configured sender whose address does not belong to the account", async () => {
    senderConfig([{ id: 's1', email: 'info@tenant-b.com', fromName: 'Info' }]);
    const res = await send({ senderId: 's1', senderEmail: 'info@tenant-b.com', senderName: 'Info' });
    expectRefused(res);
  });

  it("refuses when the account's domains cannot be read, saying so with its own code and never that the domain is not theirs", async () => {
    mockUser.current = null;
    const res = await send({ senderEmail: 'me@tenant-a.com', senderName: 'Me' });
    expectRefused(res);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ code: 'sender_check_unavailable', message: 'Not sent: could not confirm that this sender address belongs to your account. Try again.' });
  });

  it('refuses a sender the account may not use with 403 and its own code', async () => {
    const res = await send({ senderEmail: 'info@tenant-b.com', senderName: 'Info' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('sender_not_allowed');
  });

  it.each([
    ['too long', 'x'.repeat(201)],
    ['with a line break', 'Me\nBcc: x@y.com'],
    ['with four domains written in it', 'a@one.com b@two.com c@three.com d@four.com'],
    ['with a public mail domain written in it', 'Me at me@gmail.com'],
    ['with an at-sign and a dot that is not ASCII', 'x@tenant-b\u3002com'],
    ['with an at-sign and a halfwidth ideographic full stop', 'Me (sales@tenant-b\uff61com)'],
    ['with an at-sign followed by a non-ASCII letter', 'Me (info@caf\u00e9.com)'],
    ['with an at-sign followed by a full-width letter', 'Me (sales@\uff54enant-a.com)'],
  ])('refuses a name %s without reading anything', async (_label, senderName) => {
    expectRefused(await send({ senderEmail: 'me@tenant-a.com', senderName }));
    expect(mockHolder).not.toHaveBeenCalled();
    (userDb.getUserById as jest.Mock).mockClear();
    expect(await senderAddressProblem('user-a', 'me@tenant-a.com', senderName)).toMatch(/^Not sent: /);
    expect(userDb.getUserById).not.toHaveBeenCalled();
    expect(orgDb.getOrgMembers).not.toHaveBeenCalled();
  });

  it('looks up at most three domains written in a name, and sends when they are all the account\'s', async () => {
    mockUser.current = { ...TENANT_A, emailDomains: ['tenant-a.com', 'one.com', 'two.com'].map((domain, i) => ({ id: `d${i}`, domain, status: 'verified', addedAt: '2026-01-01T00:00:00.000Z' })) };
    const res = await send({ senderEmail: 'me@tenant-a.com', senderName: 'me@one.com or me@two.com' });
    expect(res.status).toBe(200);
    expect([...new Set(mockHolder.mock.calls.map((c) => c[0]))].sort()).toEqual(['one.com', 'tenant-a.com', 'two.com']);
  });

  it('refuses gmail.com even when the account has it on its record or holds it', async () => {
    mockUser.current = { ...TENANT_A, emailDomains: [{ id: 'dx', domain: 'gmail.com', status: 'verified', addedAt: '2026-01-01T00:00:00.000Z' }] };
    mockHolders['gmail.com'] = { holderUserId: 'user-a' };
    const res = await send({ senderEmail: 'me@gmail.com', senderName: 'Me' });
    expectRefused(res);
    expect(JSON.stringify(res.body)).toMatch(/gmail\.com is a public email service/);
  });

  it.each(['agentweb.pro', 'updates.agentweb.pro'])('refuses %s to an account that has nothing to do with it, saying it belongs to AgentWeb', async (domain) => {
    const res = await send({ senderEmail: `me@${domain}`, senderName: 'Me' });
    expectRefused(res);
    expect(JSON.stringify(res.body)).toMatch(new RegExp(`${domain.replace(/\./g, '\\.')} belongs to AgentWeb, so it cannot be used as a sending domain\\. Use an address on your own domain\\.`));
    expectRefused(await send({ senderEmail: 'me@tenant-a.com', senderName: `Me (me@${domain})` }));
  });

  it.each(['agentweb.pro', 'updates.agentweb.pro'])('sends from %s for AgentWeb staff, with nothing on their record', async (domain) => {
    mockUser.current = { ...TENANT_A, isAdmin: true };
    const res = await send({ senderEmail: `me@${domain}`, senderName: `Me (me@${domain})` });
    expect(res.status).toBe(200);
    expect(mockHolder).not.toHaveBeenCalledWith(domain);
  });

  it('sends from agentweb.pro for an account that has it on its own record, whatever a holder row says', async () => {
    mockUser.current = { ...TENANT_A, emailDomains: [{ id: 'dx', domain: 'agentweb.pro', status: 'verified', addedAt: '2026-01-01T00:00:00.000Z' }] };
    mockHolders['agentweb.pro'] = { holderUserId: 'user-x' };
    mockOthers['user-x'] = { userId: 'user-x' };
    expect((await send({ senderEmail: 'me@agentweb.pro', senderName: 'Me' })).status).toBe(200);
  });

  it("refuses agentweb.pro to an account whose teammate has it on record, or that a holder row names", async () => {
    mockUser.current = { userId: 'user-a', email: 'owner@tenant-a.com', orgId: 'org-a' };
    (orgDb.getOrgMembers as jest.Mock).mockResolvedValue([{ userId: 'user-s', emailDomain: 'agentweb.pro' }]);
    expectRefused(await send({ senderEmail: 'me@agentweb.pro', senderName: 'Me' }));
    mockHolders['agentweb.pro'] = { holderUserId: 'user-a', orgId: 'org-a' };
    expectRefused(await send({ senderEmail: 'me@agentweb.pro', senderName: 'Me' }));
  });

  it('says why a domain somebody else keeps, or one that was given up, cannot be used', async () => {
    mockHolders['kept.com'] = { holderUserId: 'user-b', orgId: 'org-b' };
    expect(JSON.stringify((await send({ senderEmail: 'me@kept.com', senderName: 'Me' })).body)).toContain('kept.com is registered to another account or organization in AgentWeb. Pick a sender on one of your own sending domains, or contact support@agentweb.pro if the domain is yours.');
    mockHolders['gone.com'] = { holderUserId: 'user-a', released: true };
    expect(JSON.stringify((await send({ senderEmail: 'me@gone.com', senderName: 'Me' })).body)).toContain('gone.com was removed as a sending domain in AgentWeb. If it is yours, register it again in the CRM; otherwise pick a sender on one of your own sending domains.');
  });

  it('a domain another account gave up is, to everybody else, registered to another account (only the one the row names is told to register it again)', async () => {
    mockHolders['gone.com'] = { holderUserId: 'user-b', released: true };
    const body = JSON.stringify((await send({ senderEmail: 'me@gone.com', senderName: 'Me' })).body);
    expect(body).toContain('gone.com is registered to another account or organization in AgentWeb.');
    expect(body).not.toContain('register it again');
  });

  it('a holder row naming a Fathom draft account grants nothing, to it or its teammates', async () => {
    mockUser.current = { userId: 'user-a', email: 'owner@tenant-a.com', orgId: 'org-a' };
    mockHolders['draft.com'] = { holderUserId: 'user-d' };
    mockOthers['user-d'] = { userId: 'user-d', orgId: 'org-a', fathomDraftAccount: true };
    expectRefused(await send({ senderEmail: 'me@draft.com', senderName: 'Me' }));
    mockOthers['user-d'] = { userId: 'user-d', orgId: 'org-a' };
    expect((await send({ senderEmail: 'me@draft.com', senderName: 'Me' })).status).toBe(200);
  });

  it('a Fathom draft account once activated counts like any account: its row, its record and as a teammate', async () => {
    mockUser.current = { userId: 'user-a', email: 'owner@tenant-a.com', orgId: 'org-a' };
    mockHolders['draft.com'] = { holderUserId: 'user-d' };
    mockOthers['user-d'] = { userId: 'user-d', orgId: 'org-a', fathomDraftAccount: true, isActive: true };
    expect((await send({ senderEmail: 'me@draft.com', senderName: 'Me' })).status).toBe(200);
    delete mockHolders['draft.com'];
    (orgDb.getOrgMembers as jest.Mock).mockResolvedValue([{ userId: 'user-f', emailDomain: 'draft.com', fathomDraftAccount: true, isActive: true }]);
    expect((await send({ senderEmail: 'me@draft.com', senderName: 'Me', repeat: 'send' })).status).toBe(200);
    mockUser.current = { ...TENANT_A, fathomDraftAccount: true, isActive: true };
    expect((await send({ senderEmail: 'me@tenant-a.com', senderName: 'Me', repeat: 'send' })).status).toBe(200);
  });

  it('refuses an address written in a name even with nothing before its at-sign', async () => {
    const res = await send({ senderEmail: 'me@tenant-a.com', senderName: 'Sales @tenant-b.com' });
    expectRefused(res);
    expect(JSON.stringify(res.body)).toMatch(/the sender name contains an email address that is not on a sending domain registered to your account/);
  });

  it("a teammate that is a Fathom draft account lends no domain", async () => {
    mockUser.current = { userId: 'user-a', email: 'owner@tenant-a.com', orgId: 'org-a' };
    (orgDb.getOrgMembers as jest.Mock).mockResolvedValue([{ userId: 'user-f', emailDomain: 'draft.com', fathomDraftAccount: true }]);
    expectRefused(await send({ senderEmail: 'me@draft.com', senderName: 'Me' }));
    mockUser.current = { ...TENANT_A, fathomDraftAccount: true };
    expectRefused(await send({ senderEmail: 'me@tenant-a.com', senderName: 'Me' }));
  });

  it.each([
    ['emoji with a joiner', 'Asha \u{1F469}\u200D\u{1F4BB}', 'Asha \u{1F469}\u200D\u{1F4BB} <me@tenant-a.com>'],
    ['an at-sign that is not an address', 'Sales @ Acme', '"Sales @ Acme" <me@tenant-a.com>'],
    ['its own address', 'me@tenant-a.com', '"me@tenant-a.com" <me@tenant-a.com>'],
    ['quotes', 'John "JD" Doe', '"John \\"JD\\" Doe" <me@tenant-a.com>'],
    ['an apostrophe and accents', "José O'Brien", "José O'Brien <me@tenant-a.com>"],
  ])('keeps sending a name with %s', async (_label, senderName, from) => {
    const res = await send({ senderEmail: 'me@tenant-a.com', senderName });
    expect(res.status).toBe(200);
    expect(fromLines()).toEqual([from]);
  });

  it("sends from a domain a teammate registered, and not from one of a member of another organization", async () => {
    mockUser.current = { userId: 'user-a', email: 'owner@tenant-a.com', orgId: 'org-a' };
    (orgDb.getOrgMembers as jest.Mock).mockImplementation(async (orgId: string) => (orgId === 'org-a' ? [TENANT_A] : [{ userId: 'user-b', emailDomain: 'tenant-b.com' }]));
    const refused = await send({ senderEmail: 'info@tenant-b.com', senderName: 'Me' });
    expectRefused(refused);
    const res = await send({ senderEmail: 'me@tenant-a.com', senderName: 'Me' });
    expect(res.status).toBe(200);
    expect(fromLines()).toEqual(['Me <me@tenant-a.com>']);
  });

  it('sends from a domain the organization keeps from a member who left, not from one another organization keeps', async () => {
    mockUser.current = { userId: 'user-a', email: 'owner@tenant-a.com', orgId: 'org-a' };
    Object.assign(mockHolders, { 'kept.com': { holderUserId: 'user-gone', orgId: 'org-a' }, 'tenant-b.com': { holderUserId: 'user-b', orgId: 'org-b' } });
    const refused = await send({ senderEmail: 'info@tenant-b.com', senderName: 'Me' });
    expectRefused(refused);
    expect((await send({ senderEmail: 'me@kept.com', senderName: 'Me' })).status).toBe(200);
    expect(fromLines()).toEqual(['Me <me@kept.com>']);
  });

  it('a domain held by another account is refused even when it is on the account\'s own record', async () => {
    mockHolders['tenant-a.com'] = { holderUserId: 'user-b' };
    mockOthers['user-b'] = { userId: 'user-b' };
    const res = await send({ senderEmail: 'me@tenant-a.com', senderName: 'Me' });
    expectRefused(res);
    expect(res.status).toBe(403);
  });

  it('a domain an account holds alone: its organization sends from it while the holder is a member, and not after', async () => {
    mockUser.current = { userId: 'user-a', email: 'owner@tenant-a.com', orgId: 'org-a' };
    mockHolders['solo.com'] = { holderUserId: 'user-h' };
    mockOthers['user-h'] = { userId: 'user-h', orgId: 'org-a' };
    expect((await send({ senderEmail: 'me@solo.com', senderName: 'Me' })).status).toBe(200);
    (resendService.sendEmail as jest.Mock).mockClear();
    mockOthers['user-h'] = { userId: 'user-h' }; // left
    expectRefused(await send({ senderEmail: 'me@solo.com', senderName: 'Me' }));
    mockOthers['user-h'] = null; // deleted
    expectRefused(await send({ senderEmail: 'me@solo.com', senderName: 'Me' }));
  });

  it('a domain given up is refused, even to the account that held it and has it on its record', async () => {
    mockHolders['tenant-a.com'] = { holderUserId: 'user-a', released: true };
    expectRefused(await send({ senderEmail: 'me@tenant-a.com', senderName: 'Me' }));
  });

  it('a domain an organization holds: a member who left stops sending from it, even with it still on their record', async () => {
    mockUser.current = { ...TENANT_A, orgId: undefined };
    mockHolders['tenant-a.com'] = { holderUserId: 'user-a', orgId: 'org-a' };
    expectRefused(await send({ senderEmail: 'me@tenant-a.com', senderName: 'Me' }));
  });

  it('sends nothing when the record of who keeps the domain cannot be read', async () => {
    mockUser.current = { userId: 'user-a', email: 'owner@tenant-a.com', orgId: 'org-a' };
    mockHolder.mockRejectedValue(new Error('throttled'));
    expectRefused(await send({ senderEmail: 'me@kept.com', senderName: 'Me' }));
  });

  it('answers a public mail address with the advice to connect the mailbox', async () => {
    const res = await send({ senderEmail: 'someone@gmail.com', senderName: 'Me' });
    expectRefused(res);
    expect(JSON.stringify(res.body)).toMatch(/gmail\.com is a public email service.*Connect your Gmail or Outlook mailbox/);
  });

  it.each(['gmail', 'outlook'])('leaves a connected %s sender alone (its provider decides the address), and its limit still holds', async (senderType) => {
    mockUser.current = { userId: 'user-a', email: 'owner@tenant-a.com' };
    const sendEmail = jest.fn().mockResolvedValue({ messageId: 'g1' });
    (getEmailProvider as jest.Mock).mockReturnValue({ sendEmail });
    const mailbox = { id: 'g', email: 'me@mailbox.com', fromName: 'Me', senderType, connectedAccountId: 'acct-1' };
    senderConfig([mailbox]);
    const res = await send({ senderId: 'g', senderEmail: 'me@mailbox.com', senderName: 'Me' });
    expect(res.status).toBe(200);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(resendService.sendEmail).not.toHaveBeenCalled();

    senderConfig([{ ...mailbox, dailyLimit: 0 }]); // paused
    await send({ senderId: 'g', senderEmail: 'me@mailbox.com', senderName: 'Me' });
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('sends from an ad-hoc address on the account\'s own domain, any case', async () => {
    const res = await send({ senderEmail: 'Me@Tenant-A.com', senderName: 'Me' });
    expect(res.status).toBeLessThan(300);
    expect(fromLines()).toEqual(expect.arrayContaining(['Me <Me@Tenant-A.com>']));
  });

  it('sends from a configured sender on the legacy single domain', async () => {
    mockUser.current = { userId: 'user-a', emailDomain: 'tenant-a.com' };
    senderConfig([{ id: 's1', email: 'sales@tenant-a.com', fromName: 'Acme, Inc.' }]);
    const res = await send({ senderId: 's1', senderEmail: 'sales@tenant-a.com', senderName: 'Acme, Inc.' });
    expect(res.status).toBeLessThan(300);
    // A comma in the name is quoted so it cannot read as two addresses.
    expect(fromLines()).toEqual(expect.arrayContaining(['"Acme, Inc." <sales@tenant-a.com>']));
  });
});

describe('who a CRM send may reach', () => {
  const sender = { senderEmail: 'me@tenant-a.com', senderName: 'Me' };
  const send = (i: number, over: Record<string, unknown> = {}) => request(app).post(ROUTES[i].path).send({ ...body, ...ROUTES[i].extra, ...sender, ...over });
  const [SEND, REPLY, GROUP, GROUP_TEST, SEQ_TEST] = [0, 1, 2, 3, 4];
  /** Another lead with the same address, in another list. */
  const twin = (over: Record<string, unknown>) => (crmDb.findAllLeadsByEmail as jest.Mock).mockImplementation(async (email: string) => [{ leadId: 'lead-9', listId: 'list-9', userId: 'user-a', email, ...over }]);
  const OPTED_OUT = { contactStatus: 'unsubscribed' };
  const DEAD = { customFields: { email_validation: { status: 'undeliverable' } } };
  const toProspect = { recipients: ['prospect@realcorp.io'] };

  it.each([[SEND, {}], [REPLY, {}], [GROUP_TEST, toProspect], [SEQ_TEST, toProspect]])('route %#: refuses a contact who opted out on another list', async (i, over) => {
    twin(OPTED_OUT);
    const res = await send(i as number, over as any);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('do_not_contact');
    expect(resendService.sendEmail).not.toHaveBeenCalled();
  });

  it.each([[SEND, {}], [REPLY, {}], [GROUP_TEST, toProspect], [SEQ_TEST, toProspect]])('route %#: refuses an address validation found undeliverable', async (i, over) => {
    twin(DEAD);
    const res = await send(i as number, over as any);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('undeliverable');
    expect(resendService.sendEmail).not.toHaveBeenCalled();
  });

  it.each([[SEND, {}], [REPLY, {}], [GROUP, {}], [GROUP_TEST, toProspect], [SEQ_TEST, toProspect]])('route %#: sends nothing when the lookup fails', async (i, over) => {
    (crmDb.findAllLeadsByEmail as jest.Mock).mockRejectedValue(new Error('throttled'));
    const res = await send(i as number, over as any);
    expect(res.status).toBe(503);
    expect(resendService.sendEmail).not.toHaveBeenCalled();
  });

  it.each([[SEND, {}], [REPLY, {}], [GROUP, {}], [GROUP_TEST, toProspect], [SEQ_TEST, toProspect]])("route %#: another customer's opt-out, or an address nobody validated, does not stop it", async (i, over) => {
    twin({ ...OPTED_OUT, userId: 'user-b', listId: 'list-b' }); // whose a row is comes from its list
    expect((await send(i as number, over as any)).body.sent ?? 1).toBe(1);
    twin({});
    expect((await send(i as number, { ...over, repeat: 'send' } as any)).body.sent ?? 1).toBe(1); // the same email again, on purpose (ENG-3551)
    expect(resendService.sendEmail).toHaveBeenCalledTimes(2);
  });

  it('group send skips and counts a contact who opted out elsewhere, or whose address too many of our contacts share', async () => {
    (crmDb.getLeadsByListId as jest.Mock).mockResolvedValue({ items: ['ok', 'gone', 'shared', 'dead'].map((n) => ({ ...LEAD, leadId: n, email: `${n}@realcorp.io` })) });
    (crmDb.findAllLeadsByEmail as jest.Mock).mockImplementation(async (email: string) => {
      const row = { leadId: 'x', listId: 'list-9', userId: 'user-a', email };
      if (email.startsWith('gone')) return [{ ...row, ...OPTED_OUT }];
      if (email.startsWith('shared')) return Array.from({ length: 200 }, () => row);
      if (email.startsWith('ok')) return Array.from({ length: 500 }, () => ({ ...row, ...OPTED_OUT, userId: 'user-b', listId: 'list-b' })); // another customer's rows do not count
      return [email.startsWith('dead') ? { ...row, ...DEAD } : row];
    });
    const res = await send(GROUP);
    expect(res.body).toMatchObject({ total: 1, sent: 1, skippedDoNotContact: 2, skippedUndeliverable: 1 });
    expect((resendService.sendEmail as jest.Mock).mock.calls.map((c) => c[0].to)).toEqual(['ok@realcorp.io']);
    expect((await send(GROUP, { includeUndeliverableEmails: ['dead@realcorp.io'], repeat: 'send' })).body.sent).toBe(2);
  });

  it('a group send that fails logs no address, even when the error quotes it', async () => {
    const spies = (['log', 'error', 'warn'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
    try {
      (resendService.sendEmail as jest.Mock).mockRejectedValue(new Error('550 mailbox unavailable: <prospect@realcorp.io>'));
      expect((await send(GROUP)).body).toMatchObject({ sent: 0 });
      const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls.map((c) => c.map((a: unknown) => (a instanceof Error ? a.message : a)))));
      expect(logged).toMatch(/lead-1/);
      expect(logged).not.toMatch(/prospect@realcorp\.io/);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  it('answers an email the address really sent, even when validation called it undeliverable', async () => {
    twin(DEAD);
    (emailEventsDb.getEventsByEmailDomainAndLeadEmail as jest.Mock).mockResolvedValue([{ eventType: 'email.received', data: { email_id: 'evt-1' } }, { eventType: 'email.delivered', data: { email_id: 'evt-2' } }]);
    expect((await send(REPLY, { messageId: 'evt-2' })).status).toBe(409); // our own send, not theirs
    expect((await send(REPLY, { messageId: 'evt-1' })).status).toBe(200);
    twin({ ...DEAD, ...OPTED_OUT });
    expect((await send(REPLY, { messageId: 'evt-1' })).body.code).toBe('do_not_contact'); // an opt-out still holds
  });

  it("answers an email that arrived on a teammate's domain, or on one the organization keeps", async () => {
    mockUser.current = { userId: 'user-a', email: 'owner@tenant-a.com', orgId: 'org-a' };
    (orgDb.getOrgMembers as jest.Mock).mockResolvedValue([{ userId: 'user-t', emailDomain: 'tenant-a.com' }]);
    mockHolders['kept.com'] = { holderUserId: 'user-gone', orgId: 'org-a' };
    twin(DEAD);
    const arrivedOn = (domain: string) => (emailEventsDb.getEventsByEmailDomainAndLeadEmail as jest.Mock).mockImplementation(async (d: string) => (d === domain ? [{ eventType: 'email.received', data: { email_id: 'evt-1' } }] : []));
    arrivedOn('tenant-a.com');
    expect((await send(REPLY, { messageId: 'evt-1' })).status).toBe(200);
    arrivedOn('kept.com');
    expect((await send(REPLY, { messageId: 'evt-1', senderEmail: 'me@kept.com' })).status).toBe(200);
    arrivedOn('tenant-b.com');
    expect((await send(REPLY, { messageId: 'evt-1', senderEmail: 'info@tenant-b.com' })).status).toBe(409);
  });

  it.each([GROUP_TEST, SEQ_TEST])('test send %#: always reaches the user\'s own address and reports the refused ones', async (i) => {
    twin({ ...OPTED_OUT, ...DEAD });
    const res = await send(i, { recipients: ['Owner@tenant-a.com', 'prospect@realcorp.io'] });
    expect(res.body).toMatchObject({ total: 2, sent: 1, failed: 1, failedEmails: ['prospect@realcorp.io'] });
    expect((resendService.sendEmail as jest.Mock).mock.calls.map((c) => c[0].to)).toEqual(['Owner@tenant-a.com']);
  });

  it.each([GROUP_TEST, SEQ_TEST])('test send %#: the address of a connected mailbox counts as the user\'s own; a teammate\'s login does not', async (i) => {
    mockUser.current = { ...TENANT_A, orgId: 'org-a', connected_accounts: [{ platform: 'gmail', account_id: 'acct-1', config: { email: 'Me@MyMailbox.com' } }, { platform: 'linkedin', account_id: 'li@realcorp.io' }] };
    (orgDb.getOrgMembers as jest.Mock).mockResolvedValue([{ userId: 'user-t', email: 'mate@realcorp.io' }]);
    twin(OPTED_OUT);
    const res = await send(i, { recipients: ['me@mymailbox.com', 'mate@realcorp.io', 'li@realcorp.io'] });
    expect(res.body).toMatchObject({ total: 3, sent: 1, failed: 2 });
    expect((resendService.sendEmail as jest.Mock).mock.calls.map((c) => c[0].to)).toEqual(['me@mymailbox.com']);
  });

  it('a prospect listed as a sender, even as a mailbox sender, does not become one of the user\'s own addresses', async () => {
    senderConfig([{ id: 's', email: 'prospect@realcorp.io', fromName: 'x' }, { id: 'g', email: 'prospect@realcorp.io', fromName: 'x', senderType: 'gmail', connectedAccountId: 'acct-1' }]);
    twin(OPTED_OUT);
    expect((await send(GROUP_TEST, toProspect)).body.code).toBe('do_not_contact');
  });
});

describe('taskCustomFromLine (task notification emails)', () => {
  const legacy = { userId: 'user-a', emailDomain: 'tenant-a.com', defaultSenderUsername: 'news', fromName: 'Acme' };
  it("uses the task's own sender on an own domain, and never one on a foreign domain", async () => {
    mockUser.current = legacy;
    expect(await taskCustomFromLine({ userId: 'user-a', emailSender: 'team@tenant-a.com', fromName: 'Team' }, legacy)).toBe('Team <team@tenant-a.com>');
    expect(await taskCustomFromLine({ userId: 'user-a', emailSender: 'info@tenant-b.com', fromName: 'Info' }, legacy)).toBe('Acme <news@tenant-a.com>');
    mockUser.current = { userId: 'user-a' };
    expect(await taskCustomFromLine({ userId: 'user-a', emailSender: 'info@tenant-b.com', fromName: 'Info' }, mockUser.current)).toBeNull();
    expect(await taskCustomFromLine({ userId: 'user-a' }, mockUser.current)).toBeNull();
  });

  it('keeps the sender while the account cannot be read again: the record already loaded decides', async () => {
    mockUser.current = null;
    expect(await taskCustomFromLine({ userId: 'user-a', emailSender: 'team@tenant-a.com', fromName: 'Team' }, legacy)).toBe('Team <team@tenant-a.com>');
  });

  it('logs no address', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await taskCustomFromLine({ userId: 'user-a', emailSender: 'info@tenant-b.com', fromName: 'Info' }, { userId: 'user-a' });
    expect(await senderAddressProblem('user-a', 'info@tenant-b.com', 'Info', { userId: 'user-a' })).not.toContain('info@');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('@');
    warn.mockRestore();
  });
});

describe('every place that hands an email to Resend', () => {
  // A new one fails here: it sends from a system address, or goes through sendAsSender, or checks the address itself with senderAddressPolicy.
  const KNOWN: Record<string, number> = {
    'services/sendAsSender.ts': 1, // checks the address
    'routes/webhooks.ts': 1, // the auto-reply: checks the address
    'services/emailService.ts': 10, // system addresses, or taskCustomFromLine (checks the address)
    'emma/tools.ts': 1, // system address, as are the ones below
    'emma/impl/workPlans.ts': 1,
    'routes/resultEndpoints.ts': 1,
    'routes/support.ts': 3,
    'services/emmaEmailService.ts': 2,
  };
  const root = join(__dirname, '..');
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === '__tests__' || e.name === 'node_modules' ? [] : files(join(dir, e.name))) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);

  it('is known, and only resendService calls the Resend client', () => {
    const found: Record<string, number> = {};
    for (const file of files(root)) {
      const source = readFileSync(file, 'utf8');
      const name = relative(root, file);
      const calls = source.match(/\bresend(?:Service|Svc)\.sendEmail\(/g)?.length ?? 0;
      if (calls > 0) found[name] = calls;
      if (/\bemails\.send\(|\bbatch\.send\(|api\.resend\.com\/emails['"`]/.test(source)) expect(name).toBe('services/resendService.ts');
    }
    expect(found).toEqual(KNOWN);
  });
});
