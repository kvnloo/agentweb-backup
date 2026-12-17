/**
 * ENG-3401: a domain that already exists in the Resend account and that no account holds is registered only by the account it was last registered to, or a
 * member of its organization. Route level, with the real claim service over an in-memory table.
 */
import request from 'supertest';
import express from 'express';

const mockRows = new Map<string, any>();
const mockFail: { get: boolean; put: boolean } = { get: false, put: false };
jest.mock('aws-sdk', () => {
  const key = (k: any) => `${k.userId}|${k.configId}`;
  const run = (fn: () => any) => ({ promise: async () => fn() });
  const conditional = () => Object.assign(new Error('condition'), { code: 'ConditionalCheckFailedException' });
  class DocumentClient {
    put(p: any) { return run(() => { if (mockFail.put && p.Item.configId.startsWith('emailDomainHolder:')) throw new Error('throttled'); if (p.ConditionExpression && mockRows.has(key(p.Item))) throw conditional(); mockRows.set(key(p.Item), p.Item); return {}; }); }
    get(p: any) { return run(() => { if (mockFail.get) throw new Error('throttled'); return { Item: mockRows.get(key(p.Key)) }; }); }
    update(p: any) { return run(() => { const r = mockRows.get(key(p.Key)); if (!r) throw conditional(); r.confirmed = true; return {}; }); }
    delete(p: any) { return run(() => { const r = mockRows.get(key(p.Key)); if (!r || r.ownerUserId !== p.ExpressionAttributeValues[':ownerUserId']) throw conditional(); mockRows.delete(key(p.Key)); return {}; }); }
    query() { return run(() => ({ Items: [] })); }
    scan() { return run(() => ({ Items: [] })); }
  }
  const actual = jest.requireActual('aws-sdk');
  return Object.assign(Object.create(actual), { DynamoDB: Object.assign(class {}, { DocumentClient }), config: actual.config });
});
jest.mock('../server', () => ({ io: { to: jest.fn().mockReturnValue({ emit: jest.fn() }), emit: jest.fn() }, app: {} }));
jest.mock('../controllers/templates', () => ({
  createTemplate: jest.fn(), getTemplates: jest.fn(), getTemplate: jest.fn(), updateTemplate: jest.fn(), deleteTemplate: jest.fn(), publishTemplate: jest.fn(),
}));

const mockUsers: Record<string, any> = {};
const mockCaller = { id: 'user-a' };
jest.mock('../services/db', () => ({
  crmDb: {}, taskDb: {}, subscriberDb: {}, orgDb: { getOrgMembers: jest.fn(async () => []) },
  userDb: {
    getUserById: jest.fn(async (id: string) => mockUsers[id] ?? null),
    updateUser: jest.fn(async (id: string, u: any) => Object.assign(mockUsers[id], u)),
    getUsersByEmailDomain: jest.fn(async (d: string) => Object.values(mockUsers).filter((u: any) => u.emailDomain === d || (u.emailDomains ?? []).some((e: any) => e.domain === d))),
  },
}));
jest.mock('../services/emailEventsDb', () => ({ emailEventsDb: {} }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/llmService', () => ({ createLLMService: jest.fn(), LLMService: jest.fn() }));
jest.mock('../services/settingsService', () => ({ settingsService: { getSetting: jest.fn(), setSetting: jest.fn() } }));
jest.mock('../services/leadListAlertService', () => ({ leadListAlertService: {} }));
jest.mock('../utils/s3Utils', () => ({ uploadFileToS3: jest.fn() }));
const mockResendDomains: any[] = [];
jest.mock('../services/resendService', () => ({
  resendService: {
    listDomains: jest.fn(async () => mockResendDomains),
    getDomain: jest.fn(async (id: string) => ({ ...mockResendDomains.find((d) => d.id === id), records: [] })),
    createDomain: jest.fn(async (name: string) => { const d = { id: `r-${name}`, name, status: 'not_started', records: [] }; mockResendDomains.push(d); return d; }),
  },
}));
jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: mockCaller.id, email: `${mockCaller.id}@x.com` }; next(); },
  AuthenticatedRequest: {},
}));

jest.mock('../middleware/admin', () => ({ isAdmin: (_req: any, _res: any, next: any) => next() }));

import adminRouter from '../routes/admin';
import crmRouter from '../routes/crm';
import { senderAddressProblem } from '../services/senderAddressPolicy';
import { mayTakeUpEmailDomain, recordEmailDomainHolder } from '../services/emailDomainClaimService';

const app = express();
app.use(express.json());
app.use('/api/crm', crmRouter);
app.use('/api/admin', adminRouter);

beforeEach(() => {
  mockRows.clear();
  mockFail.get = mockFail.put = false;
  mockResendDomains.length = 0;
  for (const k of Object.keys(mockUsers)) delete mockUsers[k];
  Object.assign(mockUsers, { 'user-a': { userId: 'user-a' }, 'user-b': { userId: 'user-b' } });
  mockCaller.id = 'user-a';
});

const verifiedInResend = (name: string) => mockResendDomains.push({ id: `r-${name}`, name, status: 'verified' });
const as = (id: string) => { mockCaller.id = id; };

describe.each([
  ['email-domain', async () => request(app).delete('/api/crm/email-domain')],
  ['email-domains', async (name: string) => request(app).delete(`/api/crm/email-domains/r-${name}`)],
] as Array<[string, (name: string) => Promise<request.Response>]>)('POST /%s', (path, remove) => {
  const register = (domain: string) => request(app).post(`/api/crm/${path}`).send({ domain });
  const expectNotYours = (res: request.Response, userId: string) => {
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('domain_not_yours');
    expect(mockUsers[userId].emailDomain).toBeFalsy();
    expect(mockUsers[userId].emailDomains ?? []).toEqual([]);
  };

  it('registers a new domain', async () => {
    expect((await register('new.com')).status).toBe(200);
    expect(await senderAddressProblem('user-a', 'me@new.com', 'Me')).toBeNull();
  });

  it.each(['old.com', 'OLD.com', ' old.com '])('does not register %s, already in Resend, for an account with no record of it', async (domain) => {
    verifiedInResend('old.com');
    expectNotYours(await register(domain), 'user-a');
    expect(await senderAddressProblem('user-a', 'me@old.com', 'Me')).not.toBeNull();
  });

  it('matches the name in Resend in any case', async () => {
    mockResendDomains.push({ id: 'r1', name: 'Old.com', status: 'verified' });
    expectNotYours(await register('old.com'), 'user-a');
  });

  it('a removed domain is registered again by the same account, not by another one', async () => {
    expect((await register('old.com')).status).toBe(200);
    expect((await remove('old.com')).status).toBe(200);
    as('user-b');
    expectNotYours(await register('old.com'), 'user-b');
    expectNotYours(await register('old.com'), 'user-b'); // the refusal leaves no claim or record behind
    as('user-a');
    expect((await register('old.com')).status).toBe(200);
  });

  it('a removed domain is registered by a member of the same organization', async () => {
    mockUsers['user-a'].orgId = mockUsers['user-b'].orgId = 'org-1';
    await register('old.com');
    await remove('old.com');
    as('user-b');
    expect((await register('old.com')).status).toBe(200);
  });

  it('a domain registered before this record existed can be removed and registered again', async () => {
    verifiedInResend('old.com');
    if (path === 'email-domain') Object.assign(mockUsers['user-a'], { emailDomain: 'old.com', resendDomainId: 'r-old.com' });
    else mockUsers['user-a'].emailDomains = [{ id: 'r-old.com', domain: 'old.com', status: 'verified', addedAt: '2026-01-01T00:00:00.000Z' }];
    expect((await remove('old.com')).status).toBe(200);
    expect((await register('old.com')).status).toBe(200);
  });

  it('a record or lookup that fails registers nothing, and a removal that cannot be recorded changes nothing', async () => {
    verifiedInResend('old.com');
    mockFail.get = true;
    expect((await register('old.com')).status).toBe(500);
    mockFail.get = false;
    expectNotYours(await register('old.com'), 'user-a');
    expect((await register('mine.com')).status).toBe(200);
    mockFail.put = true;
    expect((await remove('mine.com')).status).toBe(500);
    expect(await senderAddressProblem('user-a', 'me@mine.com', 'Me')).toBeNull();
    expect((await register('other.com')).status).toBe(500);
    expect(await senderAddressProblem('user-a', 'me@other.com', 'Me')).not.toBeNull();
  });
});

describe('a domain assigned by staff', () => {
  it('is registered to that account from then on, not to the one that had it before', async () => {
    verifiedInResend('old.com');
    await recordEmailDomainHolder('old.com', 'user-b');
    const res = await request(app).put('/api/admin/users/user-a/email-sender').send({ emailDomain: 'Old.com', defaultSenderUsername: 'hi', fromName: 'A' });
    expect(res.status).toBe(200);
    expect(await senderAddressProblem('user-a', 'hi@old.com', 'A')).toBeNull();
    expect(await mayTakeUpEmailDomain('old.com', 'user-a')).toBe(true);
    expect(await mayTakeUpEmailDomain('old.com', 'user-b')).toBe(false);
  });
});

describe('mayTakeUpEmailDomain', () => {
  it('two accounts without an organization are not the same organization', async () => {
    await recordEmailDomainHolder('old.com', 'user-a');
    expect(await mayTakeUpEmailDomain('old.com', 'user-a')).toBe(true);
    expect(await mayTakeUpEmailDomain('old.com', 'user-b')).toBe(false);
    mockUsers['user-a'].orgId = mockUsers['user-b'].orgId = '';
    expect(await mayTakeUpEmailDomain('old.com', 'user-b')).toBe(false);
  });

  it('a holder whose account is gone leaves it to support', async () => {
    await recordEmailDomainHolder('old.com', 'user-gone');
    expect(await mayTakeUpEmailDomain('old.com', 'user-b')).toBe(false);
  });
});
