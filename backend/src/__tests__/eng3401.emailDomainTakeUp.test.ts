/**
 * ENG-3401: whose a sending domain is, through registering, removing, replacing, staff assignment, leaving an organization and account deletion. Route level,
 * with the real claim, registration and membership code over an in-memory table that can fail at any write.
 */
import request from 'supertest';
import express from 'express';

const mockRows = new Map<string, any>();
/** What to fail: `<operation>:<row kind>` (put:Holder, put:Claim, get:Holder, update:Claim, delete:Claim), each time it is reached. */
const mockFail = new Set<string>();
jest.mock('aws-sdk', () => {
  const key = (k: any) => `${k.userId}|${k.configId}`;
  const run = (fn: () => any) => ({ promise: async () => fn() });
  const conditional = () => Object.assign(new Error('condition'), { code: 'ConditionalCheckFailedException' });
  const failing = (op: string, configId: string) => { if (mockFail.has(`${op}:${/^emailDomain(Claim|Holder):/.exec(configId)?.[1]}`)) throw new Error('throttled'); };
  class DocumentClient {
    put(p: any) {
      return run(() => {
        failing('put', p.Item.configId);
        const before = mockRows.get(key(p.Item));
        const values = Object.entries(p.ExpressionAttributeValues ?? {}).filter(([k]) => k !== ':staleBefore').map(([, v]) => v);
        if (p.ConditionExpression === 'writeId = :writeId') { if (before?.writeId !== p.ExpressionAttributeValues[':writeId']) throw conditional(); }
        else if (p.ConditionExpression && before && !values.includes(before.ownerUserId)) throw conditional();
        mockRows.set(key(p.Item), p.Item);
        return {};
      });
    }
    get(p: any) { return run(() => { failing('get', p.Key.configId); return { Item: mockRows.get(key(p.Key)) }; }); }
    update(p: any) {
      return run(() => {
        if (p.UpdateExpression === 'REMOVE orgId, orgRole') { const u: any = Object.values(mockUsers).find((x: any) => x.email === p.Key.email); delete u.orgId; return {}; }
        failing('update', p.Key.configId);
        const r = mockRows.get(key(p.Key)); if (!r) throw conditional(); r.confirmed = true; return {};
      });
    }
    delete(p: any) {
      return run(() => {
        if (p.Key.email) { if (mockFail.has('delete:user')) throw new Error('throttled'); for (const [id, u] of Object.entries(mockUsers)) if (u.email === p.Key.email) delete mockUsers[id]; return {}; }
        failing('delete', p.Key.configId);
        const r = mockRows.get(key(p.Key));
        const writeId = p.ExpressionAttributeValues[':writeId'];
        if (!r || (writeId ? r.writeId !== writeId : r.ownerUserId !== p.ExpressionAttributeValues[':ownerUserId'])) throw conditional();
        mockRows.delete(key(p.Key)); return {};
      });
    }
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
const mockOrgs = new Set<string>();
const mockCaller = { id: 'user-a' };
jest.mock('../services/db', () => {
  const real = new (jest.requireActual('../services/db').UserDB)(); // the real clearOrgMembership and deleteUserById
  return {
    crmDb: {}, taskDb: {}, subscriberDb: {},
    orgDb: {
      getOrgMembers: jest.fn(async (orgId: string) => Object.values(mockUsers).filter((u: any) => u.orgId === orgId)),
      getOrgById: jest.fn(async (orgId: string) => (mockOrgs.has(orgId) ? { orgId } : null)),
    },
    userDb: Object.assign(real, {
      getUserById: jest.fn(async (id: string) => (mockUsers[id] ? { ...mockUsers[id] } : null)),
      updateUser: jest.fn(async (id: string, u: any) => {
        if (mockFail.has('update:user')) throw new Error('throttled');
        return Object.assign(mockUsers[id], Object.fromEntries(Object.entries(u).filter(([, v]) => v !== undefined)));
      }),
      getUsersByEmailDomain: jest.fn(async (d: string) => Object.values(mockUsers).filter((u: any) => u.emailDomain === d || (u.emailDomains ?? []).some((e: any) => e.domain === d)).map((u: any) => ({ ...u }))),
    }),
  };
});
jest.mock('../services/emailEventsDb', () => ({ emailEventsDb: {} }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/llmService', () => ({ createLLMService: jest.fn(), LLMService: jest.fn() }));
jest.mock('../services/settingsService', () => ({ settingsService: { getSetting: jest.fn(), setSetting: jest.fn() } }));
jest.mock('../services/leadListAlertService', () => ({ leadListAlertService: {} }));
jest.mock('../utils/s3Utils', () => ({ uploadFileToS3: jest.fn() }));
const mockResendDomains: any[] = [];
const mockResend = { failCreate: false, createAnyway: false, failList: false, failGet: false, failRemove: false };
jest.mock('../services/resendService', () => ({
  resendService: {
    listDomains: jest.fn(async () => { if (mockResend.failList) throw new Error('Resend domain list error'); return mockResendDomains.map((d) => ({ ...d })); }),
    getDomain: jest.fn(async (id: string) => (mockResend.failGet ? null : { records: [], ...mockResendDomains.find((d) => d.id === id) })),
    removeDomain: jest.fn(async (id: string) => { if (mockResend.failRemove) return false; mockResendDomains.splice(mockResendDomains.findIndex((d) => d.id === id), 1); return true; }),
    createDomain: jest.fn(async (name: string) => {
      if (mockResendDomains.some((d) => d.name.toLowerCase() === name)) return null; // Resend refuses a name it already has
      const d = { id: `r-${name}`, name, status: 'not_started', records: [] };
      if (!mockResend.failCreate || mockResend.createAnyway) mockResendDomains.push(d);
      return mockResend.failCreate ? null : d;
    }),
  },
}));
jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => { const id = req.headers['x-user'] ?? mockCaller.id; req.user = { userId: id, email: `${id}@x.com` }; next(); },
  AuthenticatedRequest: {},
}));

jest.mock('../middleware/admin', () => ({ isAdmin: (_req: any, _res: any, next: any) => next() }));

import adminRouter from '../routes/admin';
import crmRouter from '../routes/crm';
import { senderAddressProblem } from '../services/senderAddressPolicy';
import { emailDomainHolder, recordEmailDomainHolder } from '../services/emailDomainClaimService';
import { resendService } from '../services/resendService';
import { userDb } from '../services/db';

const app = express();
app.use(express.json());
app.use('/api/crm', crmRouter);
app.use('/api/admin', adminRouter);

beforeEach(() => {
  jest.clearAllMocks();
  mockRows.clear();
  mockFail.clear();
  mockResendDomains.length = 0;
  Object.assign(mockResend, { failCreate: false, createAnyway: false, failList: false, failGet: false, failRemove: false });
  for (const k of Object.keys(mockUsers)) delete mockUsers[k];
  for (const id of ['user-a', 'user-b', 'user-c']) mockUsers[id] = { userId: id, email: `${id}@x.com` };
  mockOrgs.clear();
  mockOrgs.add('org-1').add('org-2');
  mockCaller.id = 'user-a';
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

const claimRow = (domain: string) => mockRows.get(`__system__:emailDomainClaims|emailDomainClaim:${domain}`);
const inOrg = (orgId: string, ...ids: string[]) => ids.forEach((id) => { mockUsers[id].orgId = orgId; });
const sends = async (userId: string, domain: string) => (await senderAddressProblem(userId, `me@${domain}`, 'Me')) === null;
const deleteAccount = (userId: string) => request(app).delete(`/api/admin/users/${userId}`);
const assign = (userId: string, body: Record<string, unknown>) => request(app).put(`/api/admin/users/${userId}/email-sender`).send({ defaultSenderUsername: 'hi', fromName: 'A', ...body });
const inResend = (name: string, status: string) => mockResendDomains.push({ id: `r-${name}`, name, status });
/** The owner added the DNS records. */
const verify = (name: string) => { mockResendDomains.find((d) => d.name === name).status = 'verified'; };
const verifiedInResend = (name: string) => inResend(name, 'verified');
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
    verify('old.com');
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

  it.each<[string, () => void]>([
    ['the holder row cannot be read', () => mockFail.add('get:Holder')],
    ['the Resend list cannot be read', () => { mockResend.failList = true; }],
  ])('%s: nothing is registered or claimed', async (_name, breakIt) => {
    verifiedInResend('old.com');
    breakIt();
    expect((await register('old.com')).status).toBe(500);
    expect(claimRow('old.com')).toBeUndefined();
    mockFail.clear();
    mockResend.failList = false;
    expectNotYours(await register('old.com'), 'user-a');
  });

  it.each<[string, () => void]>([
    ['the claim cannot be written', () => mockFail.add('put:Claim')],
    ['the holder row cannot be written', () => mockFail.add('put:Holder')],
    ['Resend refuses', () => { mockResend.failCreate = true; }],
    ['Resend times out after creating the domain', () => { mockResend.failCreate = mockResend.createAnyway = true; }],
    ['the account cannot be written', () => mockFail.add('update:user')],
  ])('%s: the same account registers it on the next try, and a stranger in between does not get it', async (_name, breakIt) => {
    breakIt();
    expect((await register('mine.com')).status).toBe(500);
    expect(await sends('user-a', 'mine.com')).toBe(false);
    mockFail.clear();
    mockResend.failCreate = mockResend.createAnyway = false;
    expect((await register('mine.com')).status).toBe(200);
    expect(await sends('user-a', 'mine.com')).toBe(true);
    expect(claimRow('mine.com')).toMatchObject({ ownerUserId: 'user-a', confirmed: true });
  });

  describe('a registration that fails puts back whose the domain was', () => {
    const holderRow = (domain: string) => mockRows.get(`__system__:emailDomainClaims|emailDomainHolder:${domain}`);
    const setHolder = (domain: string, row: Record<string, unknown>) => mockRows.set(`__system__:emailDomainClaims|emailDomainHolder:${domain}`, { userId: '__system__:emailDomainClaims', configId: `emailDomainHolder:${domain}`, recordedAt: '2026-12-01T00:00:00.000Z', writeId: 'w-old', ...row });
    beforeEach(() => { inOrg('org-1', 'user-c'); as('user-b'); });

    it.each<[string, Record<string, unknown> | null]>([
      ['an organization', { holderUserId: 'user-gone', orgId: 'org-1' }],
      ['an account', { holderUserId: 'user-c' }],
      ['nobody', null],
    ])('Resend refuses to create it: the record of %s comes back exactly, and the claim is freed', async (_name, previous) => {
      if (previous) setHolder('kept.com', previous);
      const before = previous && { ...holderRow('kept.com') };
      mockResend.failCreate = true;
      expect((await register('kept.com')).status).toBe(500);
      expect(holderRow('kept.com')).toEqual(before ?? undefined);
      expect(claimRow('kept.com')).toBeUndefined();
      if (previous?.orgId) expect(await sends('user-c', 'kept.com')).toBe(true);
    });

    it.each(['put:Claim', 'update:user'])('a later step that fails (%s) puts it back too', async (at) => {
      setHolder('kept.com', { holderUserId: 'user-gone', orgId: 'org-1' });
      const before = { ...holderRow('kept.com') };
      mockFail.add(at);
      expect((await register('kept.com')).status).toBe(500);
      expect(holderRow('kept.com')).toEqual(before);
    });

    it('a record written by somebody else in the meantime is left as it is', async () => {
      setHolder('kept.com', { holderUserId: 'user-gone', orgId: 'org-1' });
      (resendService.createDomain as jest.Mock).mockImplementationOnce(async () => { setHolder('kept.com', { holderUserId: 'user-c', writeId: 'w-newer' }); return null; });
      expect((await register('kept.com')).status).toBe(500);
      expect(holderRow('kept.com')).toMatchObject({ holderUserId: 'user-c', writeId: 'w-newer' });
    });

    it('when it cannot be put back, the answer is still the failure and the claim is still freed', async () => {
      setHolder('kept.com', { holderUserId: 'user-gone', orgId: 'org-1' });
      (resendService.createDomain as jest.Mock).mockImplementationOnce(async () => { mockFail.add('put:Holder'); return null; });
      expect((await register('kept.com')).status).toBe(500);
      expect(claimRow('kept.com')).toBeUndefined();
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('CRITICAL: could not put back the holder record'), expect.anything());
    });

    it('a domain the organization keeps that is gone from Resend goes to whoever registers it; the organization stops sending from it', async () => {
      setHolder('kept.com', { holderUserId: 'user-gone', orgId: 'org-1' });
      expect((await register('kept.com')).status).toBe(200);
      expect(await emailDomainHolder('kept.com')).toEqual({ holderUserId: 'user-b' });
      expect(await sends('user-c', 'kept.com')).toBe(false);
      expect(await sends('user-b', 'kept.com')).toBe(true);
    });
  });

  it('a domain is registered even when its claim cannot be confirmed', async () => {
    mockFail.add('update:Claim');
    expect((await register('mine.com')).status).toBe(200);
    expect(await sends('user-a', 'mine.com')).toBe(true);
  });

  it.each(['put:Holder', 'delete:Claim', 'update:user'])('a removal that fails at %s leaves the domain on the account, and can be repeated', async (at) => {
    await register('mine.com');
    mockFail.add(at);
    expect((await remove('mine.com')).status).toBe(500);
    expect(await sends('user-a', 'mine.com')).toBe(true);
    mockFail.clear();
    expect((await remove('mine.com')).status).toBe(200);
    expect(await sends('user-a', 'mine.com')).toBe(false);
    expect((await register('mine.com')).status).toBe(200);
  });

  it.each([['user-b', 'user-a'], ['user-a', 'user-b']])('two accounts at the same moment (%s, then %s): the rightful one gets it, the stranger is refused', async (...order) => {
    verifiedInResend('old.com');
    await recordEmailDomainHolder('old.com', { userId: 'user-a' });
    const answers = await Promise.all(order.map(async (id) => [id, await request(app).post(`/api/crm/${path}`).set('x-user', id).send({ domain: 'old.com' })] as const));
    const by = Object.fromEntries(answers);
    expect(by['user-a'].status).toBe(200);
    expect(by['user-b'].status).toBe(409); // "not yours", or "in use" when the other one had already finished
    expect(await sends('user-b', 'old.com')).toBe(false);
    expect(await sends('user-a', 'old.com')).toBe(true);
  });

  it('two accounts registering the same new domain at the same moment: one gets it', async () => {
    const answers = await Promise.all(['user-a', 'user-b'].map((id) => request(app).post(`/api/crm/${path}`).set('x-user', id).send({ domain: 'new.com' }).then((r) => r)));
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = answers[0].status === 200 ? 'user-a' : 'user-b';
    expect(claimRow('new.com').ownerUserId).toBe(winner);
    expect(await emailDomainHolder('new.com')).toEqual({ holderUserId: winner });
  });

  it('a refused request takes no claim', async () => {
    verifiedInResend('old.com');
    expectNotYours(await register('old.com'), 'user-a');
    expect(claimRow('old.com')).toBeUndefined();
  });

  describe('a domain in Resend that nobody holds and that was never verified', () => {
    it('is made anew for the account that registers it, so it needs its own DNS records', async () => {
      inResend('real.com', 'not_started');
      await recordEmailDomainHolder('real.com', { userId: 'user-b' });
      const res = await register('real.com');
      expect(res.status).toBe(200);
      expect(resendService.removeDomain).toHaveBeenCalledWith('r-real.com');
      expect(resendService.createDomain).toHaveBeenCalledWith('real.com');
      expect(res.body.message).toMatch(/Add the DNS records/);
      expect(await emailDomainHolder('real.com')).toEqual({ holderUserId: 'user-a' });
    });

    it.each(['verified', 'pending', 'failed', 'temporary_failure', 'partially_verified', 'something_new'])('is not when its status is %s: it may have been verified before', async (status) => {
      inResend('real.com', status);
      expectNotYours(await register('real.com'), 'user-a');
      expect(resendService.removeDomain).not.toHaveBeenCalled();
    });

    it('is not when a record of it has been checked', async () => {
      mockResendDomains.push({ id: 'r-real.com', name: 'real.com', status: 'not_started', records: [{ status: 'not_started' }, { status: 'verified' }] });
      expectNotYours(await register('real.com'), 'user-a');
      expect(resendService.removeDomain).not.toHaveBeenCalled();
      expect(claimRow('real.com')).toBeUndefined();
    });

    it.each(['agentweb.pro', 'updates.agentweb.pro', 'new.updates.agentweb.pro', 'AgentWeb.pro'])('is never when it is %s, which AgentWeb sends from', async (name) => {
      inResend(name.toLowerCase(), 'not_started');
      expectNotYours(await register(name), 'user-a');
      expect(resendService.removeDomain).not.toHaveBeenCalled();
    });

    it('is not deleted when its status changed after the decision', async () => {
      inResend('real.com', 'not_started');
      (resendService.getDomain as jest.Mock).mockResolvedValueOnce({ id: 'r-real.com', name: 'real.com', status: 'verified', records: [] });
      expectNotYours(await register('real.com'), 'user-a');
      expect(resendService.removeDomain).not.toHaveBeenCalled();
    });

    it.each(['failGet', 'failRemove', 'failCreate'] as const)('can be tried again after %s', async (what) => {
      inResend('real.com', 'not_started');
      mockResend[what] = true;
      expect((await register('real.com')).status).toBe(500);
      mockResend[what] = false;
      expect((await register('real.com')).status).toBe(200);
    });

    it('stays with the account it was last registered to: it is taken up, not made anew', async () => {
      inResend('real.com', 'not_started');
      await recordEmailDomainHolder('real.com', { userId: 'user-a' });
      expect((await register('real.com')).status).toBe(200);
      expect(resendService.removeDomain).not.toHaveBeenCalled();
    });
  });

  it.each(['gmail.com', 'GMAIL.com', 'outlook.com', 'yahoo.com'])('%s cannot be registered: the message says to connect the mailbox', async (domain) => {
    const res = await register(domain);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('public_mail_domain');
    expect(res.body.message).toMatch(/Connect your Gmail or Outlook mailbox/);
    expect(resendService.createDomain).not.toHaveBeenCalled();
  });

  it('a claim left behind by an account that is gone does not block the organization it belonged to', async () => {
    inOrg('org-1', 'user-a');
    verifiedInResend('old.com');
    await recordEmailDomainHolder('old.com', { userId: 'user-gone', orgId: 'org-1' });
    mockRows.set('__system__:emailDomainClaims|emailDomainClaim:old.com', { userId: '__system__:emailDomainClaims', configId: 'emailDomainClaim:old.com', ownerUserId: 'user-gone', confirmed: true });
    expect((await register('old.com')).status).toBe(200);
    expect(claimRow('old.com').ownerUserId).toBe('user-a');
  });

  it.each([['user-a', 'This domain is already being set up on your account. Wait ten minutes, then try again.'], ['user-b', 'This domain is already in use by another account']])('an unfinished attempt of %s is not disturbed', async (ownerUserId, message) => {
    mockRows.set('__system__:emailDomainClaims|emailDomainClaim:new.com', { userId: '__system__:emailDomainClaims', configId: 'emailDomainClaim:new.com', ownerUserId });
    const res = await register('new.com');
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(message);
    expect(claimRow('new.com').ownerUserId).toBe(ownerUserId);
    expect(resendService.createDomain).not.toHaveBeenCalled();
  });

  describe('in an organization', () => {
    beforeEach(() => inOrg('org-1', 'user-a', 'user-b'));

    it('keeps the domain when the member who registered it leaves; that member keeps it too', async () => {
      await register('corp.com');
      expect(await sends('user-b', 'corp.com')).toBe(true);
      await userDb.clearOrgMembership('user-a');
      expect(mockUsers['user-a'].orgId).toBeUndefined();
      expect(await sends('user-a', 'corp.com')).toBe(true);
      expect(await sends('user-b', 'corp.com')).toBe(true);
      expect(await sends('user-c', 'corp.com')).toBe(false);
    });

    it('a domain registered before its member joined, or before this record existed, is kept as well', async () => {
      verifiedInResend('corp.com');
      mockUsers['user-a'].emailDomains = [{ id: 'r-corp.com', domain: 'Corp.com', status: 'verified', addedAt: '' }];
      await userDb.clearOrgMembership('user-a');
      expect(await sends('user-b', 'corp.com')).toBe(true);
    });

    it('a member who cannot be recorded does not leave', async () => {
      await register('corp.com');
      mockFail.add('put:Holder');
      await expect(userDb.clearOrgMembership('user-a')).rejects.toThrow();
      expect(mockUsers['user-a'].orgId).toBe('org-1');
      mockFail.clear();
      await userDb.clearOrgMembership('user-a');
      expect(await sends('user-b', 'corp.com')).toBe(true);
    });

    it('leaving, joining and leaving another organization does not take it along', async () => {
      await register('corp.com');
      await userDb.clearOrgMembership('user-a');
      inOrg('org-2', 'user-a', 'user-c');
      expect(await sends('user-c', 'corp.com')).toBe(true); // a current member's domain
      await userDb.clearOrgMembership('user-a');
      expect(await sends('user-c', 'corp.com')).toBe(false);
      expect(await sends('user-b', 'corp.com')).toBe(true);
    });

    it('leaving and coming back changes nothing', async () => {
      await register('corp.com');
      await userDb.clearOrgMembership('user-a');
      inOrg('org-1', 'user-a');
      expect(await sends('user-b', 'corp.com')).toBe(true);
      await userDb.clearOrgMembership('user-a');
      expect(await emailDomainHolder('corp.com')).toEqual({ holderUserId: 'user-a', orgId: 'org-1' });
    });

    it('removed by the member after leaving: the organization sends on and a member registers it', async () => {
      await register('corp.com');
      verify('corp.com');
      await userDb.clearOrgMembership('user-a');
      expect((await remove('corp.com')).status).toBe(200);
      expect(await sends('user-b', 'corp.com')).toBe(true);
      as('user-c');
      expectNotYours(await register('corp.com'), 'user-c');
      as('user-b');
      expect((await register('corp.com')).status).toBe(200);
      expect(await emailDomainHolder('corp.com')).toEqual({ holderUserId: 'user-b', orgId: 'org-1' });
    });

    it('an organization that no longer exists keeps nothing', async () => {
      await register('corp.com');
      mockOrgs.delete('org-1');
      inOrg('org-2', 'user-a');
      await userDb.clearOrgMembership('user-a');
      expect((await emailDomainHolder('corp.com'))?.orgId).toBe('org-2');
    });

    it.each([['as a member', false], ['after leaving', true]])('the account that registered it is deleted %s: the claim is freed, the organization sends on and takes it up', async (_name, leaveFirst) => {
      await register('corp.com');
      verify('corp.com');
      if (leaveFirst) await userDb.clearOrgMembership('user-a');
      expect((await deleteAccount('user-a')).status).toBe(200);
      expect(claimRow('corp.com')).toBeUndefined();
      expect(await sends('user-b', 'corp.com')).toBe(true);
      as('user-c');
      expectNotYours(await register('corp.com'), 'user-c');
      as('user-b');
      expect((await register('corp.com')).status).toBe(200);
    });

    it.each(['get:Holder', 'put:Holder', 'delete:Claim', 'delete:user'])('an account deletion that fails at %s keeps the account, and can be repeated', async (at) => {
      await register('corp.com');
      mockFail.add(at);
      expect((await deleteAccount('user-a')).status).toBe(500);
      expect(await sends('user-a', 'corp.com')).toBe(true);
      mockFail.clear();
      expect((await deleteAccount('user-a')).status).toBe(200);
      expect(await sends('user-b', 'corp.com')).toBe(true);
    });
  });

  it('an account without an organization is deleted: its verified domain goes through support', async () => {
    await register('solo.com');
    mockResendDomains[0].status = 'verified';
    expect((await deleteAccount('user-a')).status).toBe(200);
    as('user-b');
    expectNotYours(await register('solo.com'), 'user-b');
  });
});

describe('POST /email-domain replacing the domain registered before', () => {
  const register = (domain: string) => request(app).post('/api/crm/email-domain').send({ domain });

  it('remembers whose the old one was and frees its claim', async () => {
    await register('one.com');
    expect((await register('two.com')).status).toBe(200);
    expect(await emailDomainHolder('one.com')).toEqual({ holderUserId: 'user-a' });
    expect(claimRow('one.com')).toBeUndefined();
    expect((await register('one.com')).status).toBe(200);
  });

  it('keeps the old one when it is still one of several', async () => {
    Object.assign(mockUsers['user-a'], { emailDomain: 'one.com', emailDomains: [{ id: 'x', domain: 'one.com', status: 'verified', addedAt: '' }] });
    mockRows.set('__system__:emailDomainClaims|emailDomainClaim:one.com', { userId: '__system__:emailDomainClaims', configId: 'emailDomainClaim:one.com', ownerUserId: 'user-a', confirmed: true });
    await register('two.com');
    expect(claimRow('one.com')).toBeDefined();
  });
});

describe('a domain assigned by staff', () => {
  const hold = (userId: string, domain: string) => {
    mockUsers[userId].emailDomains = [{ id: `r-${domain}`, domain, status: 'verified', addedAt: '' }, { id: 'keep', domain: 'other.com', status: 'verified', addedAt: '' }];
    mockRows.set(`__system__:emailDomainClaims|emailDomainClaim:${domain}`, { userId: '__system__:emailDomainClaims', configId: `emailDomainClaim:${domain}`, ownerUserId: userId, confirmed: true });
  };

  it('that nobody holds: normalized, claimed, and registered to that account from then on', async () => {
    verifiedInResend('old.com');
    await recordEmailDomainHolder('old.com', { userId: 'user-b' });
    const res = await assign('user-a', { emailDomain: ' Old.com ' });
    expect(res.status).toBe(200);
    expect(mockUsers['user-a']).toMatchObject({ emailDomain: 'old.com', resendDomainId: 'r-old.com', defaultSenderUsername: 'hi' });
    expect(claimRow('old.com')).toMatchObject({ ownerUserId: 'user-a', confirmed: true });
    expect(await emailDomainHolder('old.com')).toEqual({ holderUserId: 'user-a' });
    as('user-b');
    expect((await request(app).post('/api/crm/email-domains').send({ domain: 'old.com' })).status).toBe(409);
  });

  it.each(['not a domain', 'https://old.com', 'a@old.com', 5, { a: 1 }])('%j is refused', async (emailDomain) => {
    expect((await assign('user-a', { emailDomain })).status).toBe(400);
    expect(userDb.updateUser).not.toHaveBeenCalled();
  });

  it('that another account holds needs transfer, and the answer says so; nothing changes without it', async () => {
    hold('user-b', 'old.com');
    const res = await assign('user-a', { emailDomain: 'old.com' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('domain_held_elsewhere');
    expect(res.body.message).toMatch(/user-b.*transfer: true/);
    expect(await sends('user-b', 'old.com')).toBe(true);
    expect(await sends('user-a', 'old.com')).toBe(false);
    expect(claimRow('old.com').ownerUserId).toBe('user-b');
  });

  it('with transfer it leaves the other account, whose other domains stay, and the move is logged', async () => {
    hold('user-b', 'old.com');
    mockUsers['user-b'].emailDomain = 'old.com';
    expect((await assign('user-a', { emailDomain: 'old.com', transfer: true })).status).toBe(200);
    expect(mockUsers['user-b']).toMatchObject({ emailDomain: '', resendDomainId: '', emailDomainList: ['other.com'] });
    expect(await sends('user-b', 'old.com')).toBe(false);
    expect(await sends('user-b', 'other.com')).toBe(true);
    expect(await sends('user-a', 'old.com')).toBe(true);
    expect(claimRow('old.com').ownerUserId).toBe('user-a');
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('moved'), { domain: 'old.com', from: ['user-b'], to: 'user-a', by: 'user-a' });
  });

  it.each(['put:Holder', 'put:Claim', 'delete:Claim', 'update:user'])('a transfer that fails at %s is completed by sending it again', async (at) => {
    hold('user-b', 'old.com');
    mockFail.add(at);
    expect((await assign('user-a', { emailDomain: 'old.com', transfer: true })).status).toBe(500);
    mockFail.clear();
    expect((await assign('user-a', { emailDomain: 'old.com', transfer: true })).status).toBe(200);
    expect(await sends('user-a', 'old.com')).toBe(true);
    expect(await sends('user-b', 'old.com')).toBe(false);
    expect(claimRow('old.com').ownerUserId).toBe('user-a');
  });

  it('that a teammate holds is shared, and the claim stays with the teammate', async () => {
    inOrg('org-1', 'user-a', 'user-b');
    hold('user-b', 'old.com');
    expect((await assign('user-a', { emailDomain: 'old.com' })).status).toBe(200);
    expect(await sends('user-b', 'old.com')).toBe(true);
    expect(claimRow('old.com').ownerUserId).toBe('user-b');
  });

  it('that another organization keeps from a member who is gone needs transfer too', async () => {
    inOrg('org-1', 'user-b');
    await recordEmailDomainHolder('old.com', { userId: 'user-gone', orgId: 'org-1' });
    expect((await assign('user-a', { emailDomain: 'old.com' })).status).toBe(409);
    expect((await assign('user-a', { emailDomain: 'old.com', transfer: true })).status).toBe(200);
    expect(await sends('user-b', 'old.com')).toBe(false);
  });

  it('replaced or cleared by staff: the old one is remembered and its claim freed', async () => {
    await assign('user-a', { emailDomain: 'one.com' });
    await assign('user-a', { emailDomain: 'two.com' });
    expect(claimRow('one.com')).toBeUndefined();
    expect(await emailDomainHolder('one.com')).toEqual({ holderUserId: 'user-a' });
    expect((await assign('user-a', { emailDomain: '' })).status).toBe(200);
    expect(claimRow('two.com')).toBeUndefined();
    expect(mockUsers['user-a'].emailDomain).toBe('');
  });

  it('a change of name only touches no domain', async () => {
    await assign('user-a', { emailDomain: 'one.com' });
    mockFail.add('put:Holder');
    expect((await assign('user-a', { fromName: 'New' })).status).toBe(200);
    expect(mockUsers['user-a']).toMatchObject({ emailDomain: 'one.com', fromName: 'New' });
  });
});
