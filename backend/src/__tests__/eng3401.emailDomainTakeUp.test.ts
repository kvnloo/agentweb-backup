/**
 * ENG-3401: whose a sending domain is, through registering, removing, replacing, staff assignment, leaving an organization and account deletion. Route level,
 * with the real claim, registration and membership code over an in-memory table that can fail at any write.
 */
import request from 'supertest';
import express from 'express';

const mockRows = new Map<string, any>();
/** What to fail: `<operation>:<row kind>` (put:Holder, put:Claim, get:Holder, update:Claim, delete:Claim), each time it is reached. */
const mockFail = new Set<string>();
/** Runs once right after the next claim write (to change the holder row between the decision and the holder write). */
const mockAfterClaimPut: { fn: (() => void) | null } = { fn: null };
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
        else if (p.ConditionExpression === 'attribute_not_exists(configId)') { if (before) throw conditional(); }
        else if (p.ConditionExpression === 'attribute_exists(configId) AND attribute_not_exists(writeId)') { if (!before || before.writeId !== undefined) throw conditional(); }
        else if (p.ConditionExpression && before && !values.includes(before.ownerUserId)) throw conditional();
        mockRows.set(key(p.Item), p.Item);
        if (p.Item.configId.startsWith('emailDomainClaim:') && mockAfterClaimPut.fn) { const fn = mockAfterClaimPut.fn; mockAfterClaimPut.fn = null; fn(); }
        return {};
      });
    }
    get(p: any) { return run(() => { failing('get', p.Key.configId); return { Item: mockRows.get(key(p.Key)) }; }); }
    update(p: any) {
      return run(() => {
        if (p.UpdateExpression === 'REMOVE orgId, orgRole') { const u: any = Object.values(mockUsers).find((x: any) => x.email === p.Key.email); delete u.orgId; return {}; }
        failing('update', p.Key.configId);
        const r = mockRows.get(key(p.Key));
        if (p.UpdateExpression === 'SET checkedAt = :now') {
          const w = p.ExpressionAttributeValues[':writeId'];
          if (!r || r.released || (w ? r.writeId !== w : r.writeId !== undefined)) throw conditional();
          r.checkedAt = p.ExpressionAttributeValues[':now']; return {};
        }
        if (p.UpdateExpression.startsWith('SET released')) {
          const v = p.ExpressionAttributeValues;
          if (!r || r.holderUserId !== v[':h'] || r.orgId !== v[':o']) throw conditional();
          Object.assign(r, { released: true, releasedAt: v[':now'] }); return {};
        }
        if (!r || r.ownerUserId !== p.ExpressionAttributeValues[':ownerUserId'] && r.ownerUserId !== p.ExpressionAttributeValues[':userId']) throw conditional();
        if (p.UpdateExpression === 'SET claimedAt = :now') r.claimedAt = p.ExpressionAttributeValues[':now']; else r.confirmed = true;
        return {};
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
    scan(p: any) { return run(() => ({ Items: /Users$/.test(p.TableName) ? Object.values(mockUsers).map((u) => ({ ...u })) : [] })); }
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
  const real = new (jest.requireActual('../services/db').UserDB)(); // the real clearOrgMembership, deleteUserById and getUsersByEmailDomain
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
const mockResend = { failCreate: false, createAnyway: false, failList: false, failGet: false, failRemove: false, noKey: false };
jest.mock('../services/resendService', () => ({
  resendService: {
    listDomains: jest.fn(async () => {
      if (mockResend.noKey) throw new Error('Could not read the domain list: Resend service not initialized'); // what the service throws when its key cannot be fetched
      if (mockResend.failList) throw new Error('Resend domain list error'); return mockResendDomains.map((d) => ({ ...d })); }),
    getDomain: jest.fn(async (id: string) => (mockResend.failGet || mockResend.noKey ? null : { records: [], ...mockResendDomains.find((d) => d.id === id) })),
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
import { emailDomainHolder, readEmailDomainHolder, recordEmailDomainHolder as recordOver } from '../services/emailDomainClaimService';
/** Writes a holder row over whatever is there now. */
const recordEmailDomainHolder = async (domain: string, account: { userId: string; orgId?: string }) => recordOver(domain, account, (await readEmailDomainHolder(domain)).version);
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
  Object.assign(mockResend, { failCreate: false, createAnyway: false, failList: false, failGet: false, failRemove: false, noKey: false });
  for (const k of Object.keys(mockUsers)) delete mockUsers[k];
  for (const id of ['user-a', 'user-b', 'user-c']) mockUsers[id] = { userId: id, email: `${id}@x.com` };
  mockOrgs.clear();
  mockOrgs.add('org-1').add('org-2');
  mockCaller.id = 'user-a';
  mockAfterClaimPut.fn = null;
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

  it('a verified domain its holder removed is given up: nobody sends from it; the holder registers it again, everybody else goes through support', async () => {
    expect((await register('old.com')).status).toBe(200);
    verify('old.com');
    expect((await remove('old.com')).status).toBe(200);
    mockUsers['user-c'].emailDomain = 'old.com'; // a record written before it was given up decides nothing
    expect(await sends('user-c', 'old.com')).toBe(false);
    delete mockUsers['user-c'].emailDomain;
    expect(await emailDomainHolder('old.com')).toMatchObject({ holderUserId: 'user-a', released: true });
    expect(await sends('user-a', 'old.com')).toBe(false);
    as('user-b');
    expectNotYours(await register('old.com'), 'user-b');
    expectNotYours(await register('old.com'), 'user-b'); // the refusal leaves no claim or record behind
    as('user-a');
    expect((await register('old.com')).status).toBe(200);
    expect(await emailDomainHolder('old.com')).toEqual({ holderUserId: 'user-a' }); // a fresh record
    expect(resendService.createDomain).toHaveBeenCalledTimes(1); // taken up, not made anew
    expect(await sends('user-a', 'old.com')).toBe(true);
  });

  it('an organization domain an admin removed: a member registers it again, for the organization; an outsider goes through support', async () => {
    inOrg('org-1', 'user-a', 'user-b');
    mockUsers['user-a'].orgRole = 'admin';
    await register('corp.com');
    verify('corp.com');
    await remove('corp.com');
    as('user-c');
    expectNotYours(await register('corp.com'), 'user-c');
    as('user-b');
    expect((await register('corp.com')).status).toBe(200);
    expect(await emailDomainHolder('corp.com')).toEqual({ holderUserId: 'user-b', orgId: 'org-1' });
    expect(await sends('user-a', 'corp.com')).toBe(true);
  });

  it('the holder record changing between the decision and its write: nothing is written, the claim is freed, and the answer says to try again', async () => {
    mockAfterClaimPut.fn = () => { void recordOver('race.com', { userId: 'user-b' }, null); };
    const res = await register('race.com');
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ code: 'domain_changed', message: 'This domain was changed by another request just now. Try again.' });
    expect(await emailDomainHolder('race.com')).toEqual({ holderUserId: 'user-b' });
    expect(claimRow('race.com')).toBeUndefined();
    expect(resendService.createDomain).not.toHaveBeenCalled();
  });

  it('registering again a domain already on the account answers that it is already registered, whatever the case', async () => {
    expect((await register('mine.com')).status).toBe(200);
    const res = await register('MINE.com');
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('You have already registered this domain');
  });

  it('a failure the route did not foresee answers a fixed message, never the error\'s own text', async () => {
    mockFail.add('put:Claim');
    const res = await register('mine.com');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ message: 'Failed to create email domain' });
  });

  it('removing a domain that stays on the account under another entry gives nothing up', async () => {
    await register('dup.com');
    if (path === 'email-domain') mockUsers['user-a'].emailDomains = [{ id: 'r-dup.com', domain: 'dup.com', status: 'not_started', addedAt: '' }];
    else mockUsers['user-a'].emailDomains = [...mockUsers['user-a'].emailDomains, { id: 'second', domain: 'dup.com', status: 'not_started', addedAt: '' }];
    expect((await remove('dup.com')).status).toBe(200);
    expect(await emailDomainHolder('dup.com')).toEqual({ holderUserId: 'user-a' });
    expect(claimRow('dup.com')).toMatchObject({ ownerUserId: 'user-a' });
    expect(await sends('user-a', 'dup.com')).toBe(true);
  });

  it('a domain its holder removed before verifying it is made anew for whoever registers it next', async () => {
    await register('old.com');
    await remove('old.com');
    as('user-b');
    expect((await register('old.com')).status).toBe(200);
    expect(await emailDomainHolder('old.com')).toEqual({ holderUserId: 'user-b' });
  });

  it('a domain on the account\'s record but not set up in Resend for it is taken up for the account alone, also in an organization', async () => {
    inOrg('org-1', 'user-a', 'user-b');
    verifiedInResend('old.com');
    mockUsers['user-a'].emailDomain = 'old.com'; // assigned by staff before it was in Resend: no Resend id
    expect((await register('old.com')).status).toBe(200);
    expect(await emailDomainHolder('old.com')).toEqual({ holderUserId: 'user-a' });
    expect(await sends('user-b', 'old.com')).toBe(true); // its teammates while it is in the organization, as the records rule had it
  });

  it('a domain an account held alone and gave up is registered again by that account only, not by its teammates', async () => {
    await register('solo.com');
    verify('solo.com');
    inOrg('org-1', 'user-a', 'user-b');
    expect(await sends('user-b', 'solo.com')).toBe(true);
    await remove('solo.com');
    as('user-b');
    expectNotYours(await register('solo.com'), 'user-b');
    as('user-a');
    expect((await register('solo.com')).status).toBe(200);
  });

  it('a member registering a domain the organization keeps is not stopped because a former member still has it on its record', async () => {
    inOrg('org-1', 'user-a', 'user-b');
    await register('corp.com');
    verify('corp.com');
    delete mockUsers['user-a'].orgId; // left, the domain still on its record
    as('user-b');
    const res = await register('corp.com');
    expect(res.status).toBe(200);
    expect(await emailDomainHolder('corp.com')).toEqual({ holderUserId: 'user-a', orgId: 'org-1' });
  });

  it('a stranger is still told the domain is in use when the holder row does not let it register', async () => {
    await register('mine.com');
    verify('mine.com');
    as('user-b');
    expect((await register('mine.com')).body.message).toBe('This domain is already in use by another account');
  });

  it('a registration that keeps the organization\'s row fails when the row was given up meanwhile', async () => {
    inOrg('org-1', 'user-a', 'user-b');
    await register('corp.com');
    verify('corp.com');
    delete mockUsers['user-a'].orgId; // left, the domain still on its record: the row still lets user-b take it up
    as('user-b');
    mockAfterClaimPut.fn = () => { mockRows.get('__system__:emailDomainClaims|emailDomainHolder:corp.com').released = true; };
    const res = await register('corp.com');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('domain_changed');
    expect(mockUsers['user-b'].emailDomain).toBeFalsy();
    expect(mockUsers['user-b'].emailDomains ?? []).toEqual([]);
    expect(claimRow('corp.com')).toMatchObject({ ownerUserId: 'user-a', confirmed: true }); // the former member's claim, taken over, is given back
  });

  it('a removed domain is registered by a member of the same organization', async () => {
    mockUsers['user-a'].orgId = mockUsers['user-b'].orgId = 'org-1';
    await register('old.com');
    await remove('old.com');
    as('user-b');
    expect((await register('old.com')).status).toBe(200);
  });

  it('a domain registered before holder records existed: sent from by its record, and removing it gives it up', async () => {
    verifiedInResend('old.com');
    if (path === 'email-domain') Object.assign(mockUsers['user-a'], { emailDomain: 'Old.com', resendDomainId: 'r-old.com' });
    else mockUsers['user-a'].emailDomains = [{ id: 'r-old.com', domain: 'Old.com', status: 'verified', addedAt: '2026-01-01T00:00:00.000Z' }];
    expect(await sends('user-a', 'old.com')).toBe(true);
    as('user-b');
    expect((await register('old.com')).body.message).toBe('This domain is already in use by another account'); // found whatever its case
    as('user-a');
    const again = await register('OLD.com'); // already on its record, whatever the case: nothing to do
    expect(again.status).toBe(409);
    expect(again.body.message).toBe('You have already registered this domain');
    expect(await emailDomainHolder('old.com')).toBeNull();
    expect((await remove('old.com')).status).toBe(200);
    expect(await sends('user-a', 'old.com')).toBe(false);
    as('user-b');
    expectNotYours(await register('old.com'), 'user-b');
  });

  it.each<[string, () => void, number]>([
    ['the holder row cannot be read', () => mockFail.add('get:Holder'), 500],
    ['the email provider\'s domain list cannot be read', () => { mockResend.failList = true; }, 503],
    ['the email provider\'s key cannot be fetched', () => { mockResend.noKey = true; }, 503],
  ])('%s: nothing is registered or claimed', async (_name, breakIt, status) => {
    verifiedInResend('old.com');
    breakIt();
    const res = await register('old.com');
    expect(res.status).toBe(status);
    if (status === 503) expect(res.body).toEqual({ code: 'resend_unavailable', message: 'Could not read the domain list from the email provider, so nothing was changed. Try again.' });
    expect(claimRow('old.com')).toBeUndefined();
    expect(userDb.updateUser).not.toHaveBeenCalled();
    mockFail.clear();
    expect(await emailDomainHolder('old.com')).toBeNull();
    Object.assign(mockResend, { failList: false, noKey: false });
    expectNotYours(await register('old.com'), 'user-a');
  });

  it.each<[string, () => void]>([
    ['its domain list cannot be read', () => { mockResend.failList = true; }],
    ['its key cannot be fetched', () => { mockResend.noKey = true; }],
  ])('when the email provider is unreachable (%s), registering a domain the account may take up answers 503 and changes nothing', async (_name, breakIt) => {
    await register('mine.com');
    verify('mine.com');
    Object.assign(mockUsers['user-a'], { emailDomain: '', resendDomainId: '', emailDomains: [] }); // off its record, its claim and row still there
    const [row, claim] = [await emailDomainHolder('mine.com'), { ...claimRow('mine.com') }];
    (userDb.updateUser as jest.Mock).mockClear();
    breakIt();
    const res = await register('mine.com');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ code: 'resend_unavailable', message: 'Could not read the domain list from the email provider, so nothing was changed. Try again.' });
    expect(await emailDomainHolder('mine.com')).toEqual(row);
    expect(claimRow('mine.com')).toMatchObject({ ownerUserId: claim.ownerUserId, confirmed: true });
    expect(userDb.updateUser).not.toHaveBeenCalled();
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

  it.each([['get:Holder', true], ['update:Holder', true], ['delete:Claim', false], ['update:user', false]])('a removal that fails at %s leaves the domain on the account (given up already: %s is whether it still sends), and can be repeated', async (at, stillSends) => {
    await register('mine.com');
    mockFail.add(at as string);
    expect((await remove('mine.com')).status).toBe(500);
    mockFail.clear();
    expect(await sends('user-a', 'mine.com')).toBe(stillSends);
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

    it('is not when an organization that still exists holds it; it is once that organization is gone', async () => {
      inResend('real.com', 'not_started');
      inOrg('org-1', 'user-b');
      await recordEmailDomainHolder('real.com', { userId: 'user-b', orgId: 'org-1' });
      expectNotYours(await register('real.com'), 'user-a');
      expect(resendService.removeDomain).not.toHaveBeenCalled();
      mockOrgs.delete('org-1');
      delete mockUsers['user-b'].orgId;
      expect((await register('real.com')).status).toBe(200);
      expect(resendService.removeDomain).toHaveBeenCalledWith('r-real.com');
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

    it.each(['agentweb.pro', 'updates.agentweb.pro', 'new.updates.agentweb.pro', 'AgentWeb.pro'])('is never when it is %s, which AgentWeb sends from: refused before anything is looked up', async (name) => {
      inResend(name.toLowerCase(), 'not_started');
      const res = await register(name);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ code: 'agentweb_domain', message: `${name.trim().toLowerCase()} belongs to AgentWeb, so it cannot be used as a sending domain. Use an address on your own domain.` });
      expect(resendService.listDomains).not.toHaveBeenCalled();
      expect(resendService.removeDomain).not.toHaveBeenCalled();
    });

    it('is not deleted when its status changed after the decision', async () => {
      inResend('real.com', 'not_started');
      (resendService.getDomain as jest.Mock).mockResolvedValueOnce({ id: 'r-real.com', name: 'real.com', status: 'verified', records: [] });
      expectNotYours(await register('real.com'), 'user-a');
      expect(resendService.removeDomain).not.toHaveBeenCalled();
    });

    it.each([['failGet', 503], ['failRemove', 500], ['failCreate', 500]] as const)('can be tried again after %s (a failed read answers 503, a failed write 500)', async (what, status) => {
      inResend('real.com', 'not_started');
      mockResend[what] = true;
      const res = await register('real.com');
      expect(res.status).toBe(status);
      if (status === 503) expect(res.body).toEqual({ code: 'resend_unavailable', message: 'Could not read the domain list from the email provider, so nothing was changed. Try again.' });
      expect(await emailDomainHolder('real.com')).toBeNull();
      expect(claimRow('real.com')).toBeUndefined();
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

  it('an account registering again a domain it has finished registering keeps its claim, even when the attempt fails', async () => {
    await register('mine.com');
    const before = { ...claimRow('mine.com') };
    expect((await register('mine.com')).status).toBe(409); // still on its record: already registered, the claim untouched
    expect(claimRow('mine.com')).toEqual(before);
    Object.assign(mockUsers['user-a'], { emailDomain: '', resendDomainId: '', emailDomains: [] }); // off its record, its claim and row still there
    mockResend.failGet = true;
    const res = await register('mine.com');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('resend_unavailable');
    expect(claimRow('mine.com')).toMatchObject({ ownerUserId: 'user-a', confirmed: true });
    expect(claimRow('mine.com').claimedAt >= before.claimedAt).toBe(true);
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
    const holderRowNow = () => ({ ...mockRows.get('__system__:emailDomainClaims|emailDomainHolder:corp.com') });
    beforeEach(() => inOrg('org-1', 'user-a', 'user-b'));

    it('belongs to the organization: its members send from it; a member who leaves stops, and nothing is written', async () => {
      await register('corp.com');
      expect(await emailDomainHolder('corp.com')).toEqual({ holderUserId: 'user-a', orgId: 'org-1' });
      const row = holderRowNow();
      expect(await sends('user-b', 'corp.com')).toBe(true);
      await userDb.clearOrgMembership('user-a');
      expect(await sends('user-a', 'corp.com')).toBe(false); // on their record, but the holder record decides
      expect(await sends('user-b', 'corp.com')).toBe(true);
      expect(holderRowNow()).toEqual(row);
    });

    it('a member who leaves and joins another organization takes nothing along, neither does that organization', async () => {
      await register('corp.com');
      await userDb.clearOrgMembership('user-a');
      inOrg('org-2', 'user-a', 'user-c');
      expect(await sends('user-a', 'corp.com')).toBe(false);
      expect(await sends('user-c', 'corp.com')).toBe(false);
      expect(await sends('user-b', 'corp.com')).toBe(true);
      as('user-c');
      expect((await register('corp.com')).status).toBe(409);
    });

    it('a member who comes back sends from it again', async () => {
      await register('corp.com');
      await userDb.clearOrgMembership('user-a');
      inOrg('org-1', 'user-a');
      expect(await sends('user-a', 'corp.com')).toBe(true);
    });

    it('two organizations: one cannot send from or register the other one\'s domain', async () => {
      await register('corp.com');
      verify('corp.com');
      inOrg('org-2', 'user-c');
      expect(await sends('user-c', 'corp.com')).toBe(false);
      as('user-c');
      expect((await register('corp.com')).status).toBe(409);
    });

    it('a domain somebody registered alone stays theirs: an organization they join sends from it while they are in it, and never keeps it', async () => {
      delete mockUsers['user-a'].orgId;
      await register('solo.com');
      expect(await emailDomainHolder('solo.com')).toEqual({ holderUserId: 'user-a' });
      inOrg('org-1', 'user-a');
      expect(await sends('user-b', 'solo.com')).toBe(true);
      await userDb.clearOrgMembership('user-a');
      expect(await sends('user-b', 'solo.com')).toBe(false);
      expect(await sends('user-a', 'solo.com')).toBe(true);
      expect(await emailDomainHolder('solo.com')).toEqual({ holderUserId: 'user-a' });
    });

    it.each([['a member', undefined], ['a member who left', 'left']])('removed by %s who does not run the organization: only their entry goes, the organization keeps it', async (_n, left) => {
      await register('corp.com');
      if (left) await userDb.clearOrgMembership('user-a');
      expect((await remove('corp.com')).status).toBe(200);
      expect(await emailDomainHolder('corp.com')).toEqual({ holderUserId: 'user-a', orgId: 'org-1' });
      expect(await sends('user-b', 'corp.com')).toBe(true);
      as('user-b');
      expect((await register('corp.com')).status).toBe(200); // a member takes it up; the holder record stays as it is
      expect(await emailDomainHolder('corp.com')).toEqual({ holderUserId: 'user-a', orgId: 'org-1' });
    });

    it.each(['owner', 'admin'])('removed by an organization %s: it is given up, also for members and former members who still have it on their records', async (role) => {
      mockUsers['user-a'].orgRole = role;
      inOrg('org-1', 'user-c');
      await register('corp.com');
      verify('corp.com');
      for (const id of ['user-b', 'user-c']) mockUsers[id].emailDomain = 'corp.com'; // on their records too, as when written by an earlier take-up
      expect(await sends('user-c', 'corp.com')).toBe(true);
      await userDb.clearOrgMembership('user-c');
      inOrg('org-2', 'user-c');
      expect((await remove('corp.com')).status).toBe(200);
      for (const id of ['user-b', 'user-c']) expect(await sends(id, 'corp.com')).toBe(false);
      expect(await emailDomainHolder('corp.com')).toMatchObject({ holderUserId: 'user-a', orgId: 'org-1', released: true });
      expect(await sends('user-b', 'corp.com')).toBe(false);
    });

    it('the account that registered it is deleted: the organization keeps it and a member takes it up', async () => {
      await register('corp.com');
      verify('corp.com');
      expect((await deleteAccount('user-a')).status).toBe(200);
      expect(claimRow('corp.com')).toBeUndefined();
      expect(await emailDomainHolder('corp.com')).toEqual({ holderUserId: 'user-a', orgId: 'org-1' });
      expect(await sends('user-b', 'corp.com')).toBe(true);
      as('user-c');
      expectNotYours(await register('corp.com'), 'user-c');
      as('user-b');
      expect((await register('corp.com')).status).toBe(200);
    });

    it('the organization is deleted: the account its record names keeps the domain alone (and gives it up by removing it); staff need transfer to move it', async () => {
      await register('corp.com');
      verify('corp.com');
      mockOrgs.delete('org-1');
      delete mockUsers['user-a'].orgId;
      delete mockUsers['user-b'].orgId;
      expect(await sends('user-a', 'corp.com')).toBe(true);
      expect(await sends('user-b', 'corp.com')).toBe(false);
      inOrg('org-2', 'user-a', 'user-c');
      expect(await sends('user-c', 'corp.com')).toBe(true); // as with any domain an account holds alone
      expect((await assign('user-b', { emailDomain: 'corp.com' })).body.code).toBe('domain_held_elsewhere');
      expect((await remove('corp.com')).status).toBe(200);
      expect(await emailDomainHolder('corp.com')).toMatchObject({ released: true });
      expect(await sends('user-a', 'corp.com')).toBe(false);
    });

    it('an account deletion that fails keeps the account and gives nothing up, and can be repeated', async () => {
      delete mockUsers['user-a'].orgId;
      await register('solo.com');
      mockFail.add('delete:user');
      expect((await deleteAccount('user-a')).status).toBe(500);
      expect(mockUsers['user-a']).toBeDefined();
      expect(await emailDomainHolder('solo.com')).toEqual({ holderUserId: 'user-a' });
      expect(await sends('user-a', 'solo.com')).toBe(true);
      mockFail.clear();
      expect((await deleteAccount('user-a')).status).toBe(200);
      expect(await emailDomainHolder('solo.com')).toMatchObject({ released: true });
    });

    it.each(['get:Holder', 'update:Holder', 'delete:Claim'])('an account deleted while giving its domains up fails at %s: still deleted, and nobody sends from its domain', async (at) => {
      delete mockUsers['user-a'].orgId;
      inOrg('org-1', 'user-b');
      await register('solo.com');
      mockFail.add(at);
      expect((await deleteAccount('user-a')).status).toBe(200);
      expect(mockUsers['user-a']).toBeUndefined();
      mockFail.clear();
      expect(await sends('user-b', 'solo.com')).toBe(false);
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/^CRITICAL: account user-a was deleted/), expect.anything());
    });
  });

  it('a Fathom draft account that is deleted gives its domain up and frees its claim too', async () => {
    await register('draft.com');
    mockUsers['user-a'].fathomDraftAccount = true;
    expect((await deleteAccount('user-a')).status).toBe(200);
    expect(await emailDomainHolder('draft.com')).toMatchObject({ released: true });
    expect(claimRow('draft.com')).toBeUndefined();
  });

  it('a holder row naming a Fathom draft account lets nobody send', async () => {
    inOrg('org-1', 'user-a', 'user-b');
    delete mockUsers['user-a'].orgId;
    await register('draft.com');
    mockUsers['user-a'].orgId = 'org-1';
    expect(await sends('user-b', 'draft.com')).toBe(true);
    mockUsers['user-a'].fathomDraftAccount = true;
    expect(await sends('user-a', 'draft.com')).toBe(false);
    expect(await sends('user-b', 'draft.com')).toBe(false);
    mockUsers['user-a'].isActive = true; // activated: a customer's account like any other
    expect(await sends('user-a', 'draft.com')).toBe(true);
    expect(await sends('user-b', 'draft.com')).toBe(true);
  });

  it('a stale index entry naming this account does not make a domain it no longer has its own to take up', async () => {
    verifiedInResend('old.com');
    jest.spyOn(userDb, 'getUsersByEmailDomainAnyCase').mockResolvedValueOnce([{ userId: 'user-a', emailDomain: 'old.com' } as any]);
    expectNotYours(await register('old.com'), 'user-a');
    expect(await emailDomainHolder('old.com')).toBeNull();
  });

  it('a registration that took over a former member\'s claim and then fails gives that claim back, finished', async () => {
    inOrg('org-1', 'user-a', 'user-b');
    await register('corp.com');
    verify('corp.com');
    delete mockUsers['user-a'].orgId;
    as('user-b');
    mockResend.failGet = true;
    const res = await register('corp.com');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('resend_unavailable');
    expect(claimRow('corp.com')).toMatchObject({ ownerUserId: 'user-a', confirmed: true });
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

  it('gives the old one up and frees its claim', async () => {
    await register('one.com');
    expect((await register('two.com')).status).toBe(200);
    expect(await emailDomainHolder('one.com')).toMatchObject({ holderUserId: 'user-a', released: true });
    expect(claimRow('one.com')).toBeUndefined();
    expect((await register('one.com')).status).toBe(200); // never verified, so made anew
  });

  it('keeps the old one when the account could not be written', async () => {
    await register('one.com');
    mockFail.add('update:user');
    expect((await register('two.com')).status).toBe(500);
    mockFail.clear();
    expect(await emailDomainHolder('one.com')).toEqual({ holderUserId: 'user-a' });
    expect(claimRow('one.com')).toMatchObject({ ownerUserId: 'user-a' });
    expect(await sends('user-a', 'one.com')).toBe(true);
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

  it.each(['gmail.com', 'agentweb.pro'])('%s is refused', async (emailDomain) => {
    expect((await assign('user-a', { emailDomain })).status).toBe(400);
    expect(userDb.updateUser).not.toHaveBeenCalled();
  });

  it('that an account holds alone needs transfer', async () => {
    verifiedInResend('old.com');
    await recordEmailDomainHolder('old.com', { userId: 'user-b' });
    expect((await assign('user-a', { emailDomain: 'old.com' })).body.code).toBe('domain_held_elsewhere');
    expect((await assign('user-a', { emailDomain: 'old.com', transfer: true })).status).toBe(200);
    expect(await emailDomainHolder('old.com')).toEqual({ holderUserId: 'user-a' });
  });

  it('that nobody holds: normalized, claimed, and registered to that account from then on', async () => {
    verifiedInResend('old.com');
    await recordEmailDomainHolder('old.com', { userId: 'user-gone' });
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

  it('replaced or cleared by staff: the old one is given up and its claim freed', async () => {
    await assign('user-a', { emailDomain: 'one.com' });
    await assign('user-a', { emailDomain: 'two.com' });
    expect(claimRow('one.com')).toBeUndefined();
    expect(await emailDomainHolder('one.com')).toMatchObject({ holderUserId: 'user-a', released: true });
    expect((await assign('user-a', { emailDomain: '' })).status).toBe(200);
    expect(claimRow('two.com')).toBeUndefined();
    expect(mockUsers['user-a'].emailDomain).toBe('');
  });

  it('replaced by staff while the account cannot be written: the old one is kept', async () => {
    await assign('user-a', { emailDomain: 'one.com' });
    mockFail.add('update:user');
    expect((await assign('user-a', { emailDomain: 'two.com' })).status).toBe(500);
    mockFail.clear();
    expect(await emailDomainHolder('one.com')).toEqual({ holderUserId: 'user-a' });
    expect(claimRow('one.com')).toMatchObject({ ownerUserId: 'user-a' });
  });

  it('when the Resend domain list cannot be read: 503 and nothing changes', async () => {
    mockResend.failList = true;
    const res = await assign('user-a', { emailDomain: 'new.com' });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ code: 'resend_unavailable', message: 'Could not read the domain list from the email provider, so nothing was changed. Try again.' });
    expect(userDb.updateUser).not.toHaveBeenCalled();
    expect(await emailDomainHolder('new.com')).toBeNull();
    expect(claimRow('new.com')).toBeUndefined();
  });

  it('a change of name only touches no domain', async () => {
    await assign('user-a', { emailDomain: 'one.com' });
    mockFail.add('put:Holder');
    expect((await assign('user-a', { fromName: 'New' })).status).toBe(200);
    expect(mockUsers['user-a']).toMatchObject({ emailDomain: 'one.com', fromName: 'New' });
  });
});
