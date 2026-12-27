/** ENG-3401: who may pause and who may resume, through the real auth middleware with really signed tokens. Only the records are in memory. */
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-outreach-pause';

const rows = new Map<string, string>();
const users: Record<string, any> = {
  owner: { userId: 'owner', email: 'owner@x.test', orgId: 'o1', orgRole: 'owner', roles: ['customer'] },
  orgadmin: { userId: 'orgadmin', email: 'orgadmin@x.test', orgId: 'o1', orgRole: 'admin', roles: ['customer'] },
  member: { userId: 'member', email: 'member@x.test', orgId: 'o1', orgRole: 'member', roles: ['customer'] },
  solo: { userId: 'solo', email: 'solo@x.test', roles: ['customer'] },
  staff: { userId: 'staff', email: 'staff@agentweb.test', isAdmin: true, roles: ['partner'] },
  limited: { userId: 'limited', email: 'limited@x.test', roles: ['customer'] },
};
const mockSetSetting = jest.fn(async () => ({}));
const mockDeleteSetting = jest.fn(async () => undefined);
jest.mock('../../services/settingsService', () => ({
  settingsService: {
    getSetting: jest.fn(async () => null),
    getSettingConsistent: jest.fn(async (n: string) => (rows.has(n) ? { settingName: n, settingValue: rows.get(n) } : null)),
    setSettingIfAbsent: jest.fn(async (n: string, v: string) => { if (rows.has(n)) return false; rows.set(n, v); return true; }),
    setSettingIfValueMatches: jest.fn(async (n: string, v: string) => { rows.set(n, v); }),
    setSetting: (...a: any[]) => (mockSetSetting as any)(...a),
    deleteSetting: (...a: any[]) => (mockDeleteSetting as any)(...a),
  },
}));
jest.mock('../../services/db', () => ({
  userDb: { getUserById: jest.fn(async (id: string) => users[id]), getUserByIdConsistent: jest.fn(async (id: string) => users[id]) },
  orgDb: { getOrgById: jest.fn(async () => ({ orgId: 'o1', ownerUserId: 'owner' })) },
}));
jest.mock('../../services/linkedInOutreachService', () => ({ linkedInOutreachService: {} }));
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));

import { getJwtSecret } from '../../config/jwt';
import { generateSelfCallToken } from '../../mcp/server/httpClient';
import { mintDelegateToken } from '../../services/delegateAccessToken';
import { carryOrgPauseToMembers } from '../../services/outreachPause';
import outreachPauseRoutes from '../outreachPause';
import settingsRoutes from '../settings';

const app = express();
app.use(express.json());
app.use('/api/outreach-pause', outreachPauseRoutes);
app.use('/api/settings', settingsRoutes);

const login = (id: string, extra: object = {}) => jwt.sign({ userId: id, email: users[id].email, ...extra }, getJwtSecret(), { expiresIn: '1h' });
const call = (path: string, token: string, body: object = { reason: 'because' }) => request(app).post(`/api/outreach-pause/${path}`).set('Authorization', `Bearer ${token}`).send(body);
const status = async (token: string) => (await request(app).get('/api/outreach-pause').set('Authorization', `Bearer ${token}`)).body;

const AGENTS: Array<[string, (id: string) => string, string]> = [
  ['an MCP or Emma self-call', (id) => generateSelfCallToken({ ...users[id], isAdmin: false }), 'mcp'],
  ['a self-call with admin rights', (id) => generateSelfCallToken({ ...users[id], isAdmin: true }), 'mcp'],
  ['an outside agent with an API key', (id) => generateSelfCallToken({ ...users[id], isAdmin: false }, undefined, undefined, true), 'api_key'],
  ['a staff or tool delegate session', (id) => mintDelegateToken(users.staff, users[id], '5m'), 'delegated'],
];

beforeEach(() => { rows.clear(); jest.clearAllMocks(); jest.spyOn(console, 'log').mockImplementation(() => undefined); jest.spyOn(console, 'warn').mockImplementation(() => undefined); });

describe.each(AGENTS)('%s', (_name, token, via) => {
  it.each(['owner', 'solo'])('can pause but not resume, for %s', async (id) => {
    const paused = await call('pause', token(id));
    expect(paused.status).toBe(200);
    expect(paused.body).toEqual(expect.objectContaining({ paused: true, recentChanges: [expect.objectContaining({ action: 'pause', via, reason: 'because' })] }));
    const before = [...rows.values()];
    const refused = await call('unpause', token(id));
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('unpause_not_allowed');
    expect([...rows.values()]).toEqual(before);
    expect((await status(token(id))).canResume).toBe(false);
  });
});

it('a delegate pause is recorded as the staff member behind it', async () => {
  const r = await call('pause', mintDelegateToken(users.staff, users.solo, '5m'));
  expect(r.body.recentChanges[0]).toEqual(expect.objectContaining({ actorUserId: 'staff', actorEmail: 'staff@agentweb.test' }));
});

it.each(['owner', 'orgadmin', 'solo'])('%s can resume in their own login session, and it is recorded', async (id) => {
  await call('pause', login(id));
  expect((await status(login(id))).canResume).toBe(true);
  const r = await call('unpause', login(id), { reason: 'list is clean' });
  expect(r.status).toBe(200);
  expect(r.body).toEqual(expect.objectContaining({ paused: false, changed: true }));
  expect(r.body.recentChanges).toContainEqual(expect.objectContaining({ action: 'unpause', actorUserId: id, actorKind: 'human', via: 'session', reason: 'list is clean' }));
});

it('a plain member can pause the org but not resume it', async () => {
  expect((await call('pause', login('member'))).status).toBe(200);
  expect((await status(login('owner'))).paused).toBe(true);
  expect((await call('unpause', login('member'))).status).toBe(403);
});

it('claims a caller writes into the body, the headers or an ordinary token do not help', async () => {
  await call('pause', login('member'));
  const r = await request(app).post('/api/outreach-pause/unpause').set('Authorization', `Bearer ${login('member', { isAdmin: true, orgRole: 'owner' })}`)
    .set('x-user-id', 'owner').send({ reason: 'x', userId: 'owner', orgRole: 'owner', isSelfCall: false, scopes: [{ kind: 'org', id: 'o1' }] });
  expect(r.status).toBe(403);
  expect((await call('unpause', 'not-a-token')).status).toBe(401);
});

it('a share-link visitor can neither read, pause nor resume', async () => {
  const visitor = generateSelfCallToken({ ...users.solo, isAdmin: false }, 'share_visitor');
  expect((await call('pause', visitor)).status).toBe(403);
  expect((await call('unpause', visitor)).status).toBe(403);
  expect((await request(app).get('/api/outreach-pause').set('Authorization', `Bearer ${visitor}`)).status).toBe(403);
  expect(rows.size).toBe(0);
});

it.each([{}, { reason: '' }, { reason: ' \u200b ' }, { reason: 5 }, { reason: ['x'] }])('a change needs a reason (%p)', async (body) => {
  expect((await call('pause', login('solo'), body)).status).toBe(400);
  expect(rows.size).toBe(0);
});

it('the generic admin settings routes cannot write or delete a pause', async () => {
  const admin = { Authorization: `Bearer ${login('staff')}` };
  const name = 'outreach_pause:user:solo';
  const off = JSON.stringify({ paused: false, audit: [] });
  expect((await request(app).post('/api/settings').set(admin).send({ settingName: name, settingValue: off })).status).toBe(403);
  expect((await request(app).put(`/api/settings/${encodeURIComponent(name)}`).set(admin).send({ settingValue: off })).status).toBe(403);
  expect((await request(app).delete(`/api/settings/${encodeURIComponent(name)}`).set(admin)).status).toBe(403);
  const refused = await request(app).post('/api/settings').set(admin).send({ settingName: name, settingValue: off });
  expect(refused.body).toEqual({ error: 'The outreach pause cannot be changed here. An owner or admin resumes it in their own settings.', code: 'outreach_pause_protected' });
  expect(mockSetSetting).not.toHaveBeenCalled();
  expect(mockDeleteSetting).not.toHaveBeenCalled();
  expect((await request(app).put('/api/settings/some-setting').set(admin).send({ settingValue: 'x' })).status).toBe(200);
});

it('a pause while already paused changes nothing and says so (no second entry)', async () => {
  expect((await call('pause', login('solo'), { reason: 'first' })).body).toEqual(expect.objectContaining({ paused: true, changed: true }));
  const again = await call('pause', generateSelfCallToken({ ...users.solo, isAdmin: false }), { reason: 'again' });
  expect(again.status).toBe(200);
  expect(again.body).toEqual(expect.objectContaining({ paused: true, changed: false }));
  expect(again.body.recentChanges.map((e: any) => e.reason)).toEqual(['first']);
});

it('a delegate session has its own change limit: it cannot use up the owner\'s', async () => {
  const delegate = mintDelegateToken(users.staff, users.limited, '5m');
  for (let i = 0; i < 20; i++) expect((await call('pause', delegate)).status).toBe(200);
  expect((await call('pause', delegate)).status).toBe(429);
  expect((await call('pause', login('limited'))).status).toBe(200);
});

describe('GET: whether the caller may resume is a separate question from the pause state', () => {
  const { orgDb, userDb } = jest.requireMock('../../services/db');
  const get = (token: string) => request(app).get('/api/outreach-pause').set('Authorization', `Bearer ${token}`);

  it.each([[false, 'not paused'], [true, 'paused']])('when only the org read fails, it answers 200 with the real state (paused %p) and canResume false, unknown', async (paused) => {
    if (paused) await call('pause', login('owner'));
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    orgDb.getOrgById.mockRejectedValueOnce(new Error('dynamo down'));
    const r = await get(login('owner'));
    error.mockRestore();
    expect(r.status).toBe(200);
    expect(r.body).toEqual(expect.objectContaining({ paused, canResume: false, canResumeUnknown: true }));
  });

  it('when the allowance reads fine there is no unknown flag', async () => {
    const r = await get(login('owner'));
    expect(r.status).toBe(200);
    expect(r.body.canResumeUnknown).toBeUndefined();
    expect(r.body.canResume).toBe(true);
  });

  it('when the pause state itself cannot be read, 503', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    userDb.getUserByIdConsistent.mockRejectedValueOnce(new Error('dynamo down')).mockRejectedValueOnce(new Error('dynamo down'));
    const r = await get(login('solo'));
    error.mockRestore();
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('outreach_pause_unavailable');
  });
});

it('the refusal for an agent says an owner or admin may resume, not only the account owner', async () => {
  await call('pause', login('owner'));
  const r = await call('unpause', generateSelfCallToken({ ...users.owner, isAdmin: false }));
  expect(r.status).toBe(403);
  expect(r.body.error).toMatch(/^Only an owner or admin can resume outreach, signed in to AgentWeb themselves\./);
  expect(JSON.stringify(r.body)).not.toMatch(/account owner/i);
});

it('a pause carried to a person who left shows plain words and never the organization id, in the change list', async () => {
  await call('pause', login('owner'), { reason: 'org-wide stop' });
  expect(await carryOrgPauseToMembers('o1', ['solo'], { userId: 'solo', kind: 'human', via: 'session' }, 'left')).toEqual(['solo']);
  const shown = await status(login('solo'));
  expect(shown.recentChanges).toEqual([expect.objectContaining({ action: 'pause', reason: 'Outreach was paused for your organization when you left it. Leaving an organization does not resume outreach.' })]);
  expect(JSON.stringify(shown)).not.toMatch(/carriedFromOrgId|"o1"/);
  expect(JSON.parse(rows.get('outreach_pause:user:solo')!).audit[0].carriedFromOrgId).toBe('o1'); // kept on the stored row for support
});
