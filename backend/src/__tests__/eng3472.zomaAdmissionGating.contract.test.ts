/**
 * ENG-3472 — contract tests for zomaAdmission.ts (seat cap / waitlist / exemptions / admin
 * decisions) and zomaAuthorizationAdmission.ts (authorization-time gate). Pure: DynamoDB is an
 * in-memory map, Slack and the user/org lookups are injected mocks. No network.
 */
const rows = new Map<string, any>();
const conditional = () => Object.assign(new Error('condition'), { code: 'ConditionalCheckFailedException' });
const mockGet = jest.fn((p: any) => ({ promise: async () => ({ Item: rows.get(p.Key.email) }) }));
const mockUpdate = jest.fn((p: any) => ({ promise: async () => {
  const old = rows.get(p.Key.email) ?? {};
  const v = p.ExpressionAttributeValues;
  const ok = p.ConditionExpression === 'attribute_not_exists(zomaStatus)' ? !old.zomaStatus : old.zomaStatus === 'waitlisted';
  if (!ok) throw conditional();
  rows.set(p.Key.email, { ...old, zomaStatus: v[':rejected'] ?? v[':approved'] ?? v[':pending'], ...(v[':exempt'] ? { seatExempt: v[':exempt'] } : {}) });
} }));
const mockTransact = jest.fn((p: any) => ({ promise: async () => {
  const [counter, admission] = p.TransactItems.map((x: any) => x.Update);
  const count = rows.get(counter.Key.email);
  const old = rows.get(admission.Key.email) ?? {};
  const pendingOnly = !!admission.ExpressionAttributeValues[':pending'];
  if (count.approvedCount >= counter.ExpressionAttributeValues[':cap'] || (pendingOnly ? old.zomaStatus !== 'waitlisted' : !!old.zomaStatus)) {
    throw Object.assign(new Error('condition'), { code: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }] });
  }
  rows.set(counter.Key.email, { approvedCount: count.approvedCount + 1 });
  rows.set(admission.Key.email, { ...old, zomaStatus: 'approved', approvedBy: admission.ExpressionAttributeValues[':actor'] });
} }));
jest.mock('aws-sdk', () => ({ __esModule: true, default: { DynamoDB: { DocumentClient: jest.fn(() => ({ get: mockGet, update: mockUpdate, transactWrite: mockTransact })) } } }));
const mockUser = jest.fn();
jest.mock('../services/db', () => ({ userDb: { getUserById: (...a: unknown[]) => mockUser(...a) }, orgDb: { getOrgWithPendingInviteForEmail: jest.fn() } }));

import {
  admitZoma, admitZomaSignup, applyZomaWaitlistDecision, isZomaWaitlistApplicant, markZomaWaitlisted,
  notifyZomaWaitlisted, rejectZoma, setZomaWaitlistSlackPoster, zomaApprovedCount, zomaCapacity, zomaSeatExemption,
} from '../services/zomaAdmission';
import { admitZomaAuthorizationSignup } from '../services/zomaAuthorizationAdmission';

const COUNTER = '__zoma_free_capacity__';
const noInvite = { hasPendingOrgInvite: async () => false };
const slack = jest.fn(async () => undefined);
const ENV_KEYS = ['ZOMA_FREE_USER_CAP', 'ZOMA_WAITLIST_ENABLED', 'ZOMA_WAITLIST_COHORT_STARTED_AT', 'ZOMA_DATABRICKS_LAUNCH_ENABLED', 'ZOMA_OPEN_TESTER_UNTIL', 'ZOMA_WAITLIST_SLACK_CHANNEL'];

beforeEach(() => {
  jest.clearAllMocks();
  rows.clear();
  rows.set(COUNTER, { approvedCount: 0 });
  for (const k of ENV_KEYS) delete process.env[k];
  setZomaWaitlistSlackPoster(slack);
});

describe('zomaCapacity', () => {
  it('defaults to 60 and honours a positive integer override', () => {
    expect(zomaCapacity()).toBe(60);
    process.env.ZOMA_FREE_USER_CAP = '1';
    expect(zomaCapacity()).toBe(1);
  });
  it.each(['0', '-1', '1.5', 'abc', ''])('rejects invalid cap %p', (cap) => {
    process.env.ZOMA_FREE_USER_CAP = cap;
    expect(() => zomaCapacity()).toThrow('Invalid ZOMA_FREE_USER_CAP');
  });
});

describe('zomaApprovedCount', () => {
  it.each([undefined, { approvedCount: -1 }, { approvedCount: 1.5 }, { approvedCount: '3' }])('fails closed on an uninitialised counter %p', async (row) => {
    if (row === undefined) rows.delete(COUNTER); else rows.set(COUNTER, row);
    await expect(zomaApprovedCount()).rejects.toThrow('Zoma capacity counter is not initialized');
  });
  it('reports count and capacity', async () => {
    rows.set(COUNTER, { approvedCount: 7 });
    await expect(zomaApprovedCount()).resolves.toEqual({ approvedCount: 7, capacity: 60 });
  });
});

describe('admitZoma', () => {
  it('refuses the counter key as an applicant email, case-insensitively', async () => {
    await expect(admitZoma('__ZOMA_FREE_CAPACITY__')).rejects.toThrow('Invalid admission email');
    await expect(markZomaWaitlisted(COUNTER)).rejects.toThrow('Invalid admission email');
  });
  it('a self-signup at capacity is waitlisted exactly once and pings approvers once', async () => {
    process.env.ZOMA_FREE_USER_CAP = '1';
    rows.set(COUNTER, { approvedCount: 1 });
    expect(await admitZoma('Late@Co.example')).toBe('waitlisted');
    expect(await admitZoma('late@co.example')).toBe('waitlisted');
    await new Promise((r) => setImmediate(r));
    expect(slack).toHaveBeenCalledTimes(1);
    expect(rows.get(COUNTER).approvedCount).toBe(1);
  });
  it('returns an existing non-approved decision unchanged for self-signup (rejected stays rejected)', async () => {
    rows.set('r@co.example', { zomaStatus: 'rejected' });
    expect(await admitZoma('r@co.example')).toBe('rejected');
    expect(mockTransact).not.toHaveBeenCalled();
  });
  it('admin approval: not_found without a row, no-op on rejected, capacity_exhausted at cap', async () => {
    expect(await admitZoma('ghost@co.example', 'U1')).toBe('not_found');
    rows.set('r@co.example', { zomaStatus: 'rejected' });
    expect(await admitZoma('r@co.example', 'U1')).toBe('rejected');
    process.env.ZOMA_FREE_USER_CAP = '1';
    rows.set(COUNTER, { approvedCount: 1 });
    rows.set('w@co.example', { zomaStatus: 'waitlisted' });
    expect(await admitZoma('w@co.example', 'U1')).toBe('capacity_exhausted');
    expect(rows.get('w@co.example').zomaStatus).toBe('waitlisted');
  });
  it('admin approval of a waitlisted applicant consumes one seat and records the actor', async () => {
    rows.set('w@co.example', { zomaStatus: 'waitlisted' });
    expect(await admitZoma('w@co.example', 'U1')).toBe('approved');
    expect(rows.get('w@co.example')).toEqual(expect.objectContaining({ zomaStatus: 'approved', approvedBy: 'U1' }));
    expect(rows.get(COUNTER).approvedCount).toBe(1);
  });
  it('rethrows non-conditional transaction failures', async () => {
    mockTransact.mockImplementationOnce(() => ({ promise: async () => { throw Object.assign(new Error('boom'), { code: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ThrottlingError' }] }); } }));
    await expect(admitZoma('t@co.example')).rejects.toThrow('boom');
  });
});

describe('notifyZomaWaitlisted', () => {
  it('fails open with false when Slack throws, and tags all approvers otherwise', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    setZomaWaitlistSlackPoster(async () => { throw new Error('slack down'); });
    await expect(notifyZomaWaitlisted('a@co.example', 60, 60)).resolves.toBe(false);
    err.mockRestore();
    const post = jest.fn(async () => undefined);
    setZomaWaitlistSlackPoster(post);
    process.env.ZOMA_WAITLIST_SLACK_CHANNEL = 'CTEST';
    await expect(notifyZomaWaitlisted('a@co.example', 60, 60)).resolves.toBe(true);
    expect(post).toHaveBeenCalledWith('CTEST', expect.stringContaining('<@U08TM4QFQ1L> <@U08TWRHKCG4> <@U08TWRKGESG>'));
  });
});

describe('zomaSeatExemption / admitZomaSignup', () => {
  it('team domains are exempt without any read', async () => {
    expect(await zomaSeatExemption('Someone@AgentWeb.pro', noInvite)).toBe('team');
    expect(mockGet).not.toHaveBeenCalled();
  });
  it('a failed org-invite lookup is not an exemption', async () => {
    const deps = { hasPendingOrgInvite: async () => { throw new Error('ddb'); } };
    expect(await zomaSeatExemption('x@co.example', deps)).toBeNull();
  });
  it('pending org invite and legacy invite are exempt', async () => {
    expect(await zomaSeatExemption('x@co.example', { hasPendingOrgInvite: async () => true })).toBe('org_invite');
    rows.set('l@co.example', { status: 'invited' });
    expect(await zomaSeatExemption('l@co.example', noInvite)).toBe('legacy_invite');
  });
  it('databricks origin is exempt only when the launch flag is on and never overrides a Reject', async () => {
    expect(await zomaSeatExemption('d@co.example', noInvite, { databricks: true })).toBeNull();
    process.env.ZOMA_DATABRICKS_LAUNCH_ENABLED = 'true';
    process.env.ZOMA_OPEN_TESTER_UNTIL = '2000-01-01T00:00:00Z';
    expect(await zomaSeatExemption('d@co.example', noInvite, { databricks: true })).toBe('databricks');
    rows.set('r@co.example', { zomaStatus: 'rejected' });
    expect(await zomaSeatExemption('r@co.example', noInvite, { databricks: true })).toBeNull();
  });
  it('exempt signups are approved without consuming a seat', async () => {
    expect(await admitZomaSignup('x@co.example', { hasPendingOrgInvite: async () => true })).toBe('approved');
    expect(rows.get(COUNTER).approvedCount).toBe(0);
  });
  it('open tester window approves durably without a seat and does not override a rejection', async () => {
    process.env.ZOMA_DATABRICKS_LAUNCH_ENABLED = 'true';
    process.env.ZOMA_OPEN_TESTER_UNTIL = '2999-01-01T00:00:00Z';
    expect(await admitZomaSignup('o@co.example', noInvite)).toBe('approved');
    expect(rows.get('o@co.example')).toEqual(expect.objectContaining({ zomaStatus: 'approved', seatExempt: 'open_window' }));
    rows.set('r@co.example', { zomaStatus: 'rejected' });
    expect(await admitZomaSignup('r@co.example', noInvite)).toBe('rejected');
    expect(rows.get(COUNTER).approvedCount).toBe(0);
  });
});

describe('rejectZoma / applyZomaWaitlistDecision', () => {
  it('rejects only a waitlisted applicant and reports the existing state otherwise', async () => {
    rows.set('w@co.example', { zomaStatus: 'waitlisted' });
    expect(await rejectZoma('W@co.example', 'U1')).toBe('rejected');
    rows.set('a@co.example', { zomaStatus: 'approved' });
    expect(await rejectZoma('a@co.example', 'U1')).toBe('approved');
    expect(await rejectZoma('none@co.example', 'U1')).toBe('not_found');
  });
  it('is a no-op (null) when the gate is dark, the status is not a decision, or there is no row', async () => {
    expect(await applyZomaWaitlistDecision({ zomaStatus: 'waitlisted' }, 'w@co.example', 'invited', 'U1')).toBeNull();
    process.env.ZOMA_WAITLIST_ENABLED = 'true';
    expect(await applyZomaWaitlistDecision({ zomaStatus: 'waitlisted' }, 'w@co.example', 'pending', 'U1')).toBeNull();
    expect(await applyZomaWaitlistDecision(undefined, 'w@co.example', 'invited', 'U1')).toBeNull();
    expect(mockGet).not.toHaveBeenCalled();
  });
  it('requires an admin identity', async () => {
    process.env.ZOMA_WAITLIST_ENABLED = 'true';
    expect(await applyZomaWaitlistDecision({ zomaStatus: 'waitlisted' }, 'w@co.example', 'invited', undefined))
      .toEqual({ statusCode: 403, body: { message: 'Admin identity required' } });
  });
  it('returns deterministic 409 refusals for capacity and conflicting decisions', async () => {
    process.env.ZOMA_WAITLIST_ENABLED = 'true';
    process.env.ZOMA_FREE_USER_CAP = '1';
    rows.set(COUNTER, { approvedCount: 1 });
    rows.set('w@co.example', { zomaStatus: 'waitlisted' });
    expect(await applyZomaWaitlistDecision({ zomaStatus: 'waitlisted' }, 'w@co.example', 'invited', 'U1')).toEqual({
      statusCode: 409, body: { message: 'All free Zoma seats are taken; this applicant stays on the waitlist.', zomaStatus: 'capacity_exhausted' },
    });
    rows.set('a@co.example', { zomaStatus: 'approved' });
    expect(await applyZomaWaitlistDecision({ zomaStatus: 'approved' }, 'a@co.example', 'rejected', 'U1')).toEqual({
      statusCode: 409, body: { message: 'Zoma admission is already approved.', zomaStatus: 'approved' },
    });
  });
  it('a waitlist-form row without a decision is marked and then rejected', async () => {
    process.env.ZOMA_WAITLIST_ENABLED = 'true';
    rows.set('f@co.example', { requestReport: false });
    expect(await applyZomaWaitlistDecision({}, 'f@co.example', 'rejected', 'U1')).toBeNull();
    expect(rows.get('f@co.example').zomaStatus).toBe('rejected');
  });
  it('isZomaWaitlistApplicant distinguishes Zoma rows from waitlist-form rows', () => {
    expect(isZomaWaitlistApplicant({ zomaStatus: 'waitlisted' })).toBe(true);
    expect(isZomaWaitlistApplicant({ zomaStatus: 'waitlisted', requestReport: false })).toBe(false);
    expect(isZomaWaitlistApplicant({})).toBe(false);
    expect(isZomaWaitlistApplicant(null)).toBe(false);
  });
});

describe('admitZomaAuthorizationSignup', () => {
  beforeEach(() => {
    process.env.ZOMA_WAITLIST_ENABLED = 'true';
    process.env.ZOMA_WAITLIST_COHORT_STARTED_AT = '2026-11-13T00:00:00.000Z';
  });
  it('fails closed with generic messages that leak no user data', async () => {
    mockUser.mockResolvedValueOnce(null);
    await expect(admitZomaAuthorizationSignup('u1')).rejects.toThrow(/^Zoma authorization user is unavailable$/);
    mockUser.mockResolvedValueOnce({ email: 'secret@co.example', createdAt: 'not-a-date' });
    const err = await admitZomaAuthorizationSignup('u1').catch((e: Error) => e);
    expect((err as Error).message).toBe('Zoma authorization user creation date is invalid');
    expect((err as Error).message).not.toContain('secret');
  });
  it('grandfathers legacy rows without createdAt and pre-cohort accounts without touching the counter', async () => {
    mockUser.mockResolvedValueOnce({ email: 'old@co.example' });
    expect(await admitZomaAuthorizationSignup('u1')).toBe('approved');
    mockUser.mockResolvedValueOnce({ email: 'old@co.example', createdAt: '2026-11-12T23:59:59.999Z' });
    expect(await admitZomaAuthorizationSignup('u1')).toBe('approved');
    expect(mockGet).not.toHaveBeenCalled();
  });
  it('a new-cohort account at capacity is denied a seat (waitlisted)', async () => {
    process.env.ZOMA_FREE_USER_CAP = '1';
    rows.set(COUNTER, { approvedCount: 1 });
    mockUser.mockResolvedValueOnce({ email: 'new@co.example', createdAt: '2026-11-13T00:00:00.000Z' });
    expect(await admitZomaAuthorizationSignup('u1')).toBe('waitlisted');
  });
  it('a Databricks-origin authorization is admitted without a seat when the launch flag is on', async () => {
    process.env.ZOMA_DATABRICKS_LAUNCH_ENABLED = 'true';
    process.env.ZOMA_OPEN_TESTER_UNTIL = '2000-01-01T00:00:00Z';
    process.env.ZOMA_FREE_USER_CAP = '1';
    rows.set(COUNTER, { approvedCount: 1 });
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const { orgDb } = jest.requireMock('../services/db');
    orgDb.getOrgWithPendingInviteForEmail.mockResolvedValue(null);
    mockUser.mockResolvedValueOnce({ email: 'dbx@co.example', createdAt: '2026-12-01T00:00:00.000Z' });
    expect(await admitZomaAuthorizationSignup('u1', { databricks: true, clientId: 'c1' })).toBe('approved');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Databricks-origin'), { clientId: 'c1', userId: 'u1' });
    log.mockRestore();
    expect(rows.get(COUNTER).approvedCount).toBe(1);
  });
});
