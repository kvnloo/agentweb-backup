/**
 * ENG-3434 (ENG-2912.bg) — contract tests for the Zoma launch scoreboard admin routes (routes/adminZomaScoreboard.ts).
 *
 * The scoreboard's definitions are covered in __tests__/eng2902.zomaScoreboard.test.ts. This file pins the HTTP layer:
 *   - both routes answer 401 without a signed-in user and 403 for a non-admin or a delegated admin session, before the
 *     scoreboard is built or any provider check runs;
 *   - an admin gets the scoreboard JSON, uncached;
 *   - an empty board and a board with no activity are well-formed zeros (no NaN, no null counts);
 *   - a failure answers 503 with a fixed message and nothing from the error.
 * The route runs with the real `isAdmin` middleware and the real `buildZomaScoreboard` over in-memory data.
 * Offline: sign-in is a stub that reads test headers; nothing reaches DynamoDB, Meta or Google Ads.
 */
import express, { type NextFunction, type Response } from 'express';
import request from 'supertest';

jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../../mcp/oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/db', () => ({ userDb: { getUserById: jest.fn(), getUsersByIds: jest.fn() } }));

// Sign-in stub: `x-test-user` is the user id, `x-test-admin: 1` makes them an admin, `x-test-delegated: 1` marks an
// admin acting as another user. No header means the real middleware's answer for a missing token: 401.
jest.mock('../../middleware/auth', () => ({
  authenticateToken: (req: { headers: Record<string, unknown>; user?: unknown; delegateInfo?: unknown }, res: Response, next: NextFunction) => {
    const userId = req.headers['x-test-user'];
    if (req.headers['x-test-anonymous-passthrough']) return next(); // signed-in check skipped: isAdmin must still refuse
    if (!userId) return res.status(401).json({ message: 'Access token required' });
    req.user = { userId: String(userId), isAdmin: req.headers['x-test-admin'] === '1' };
    if (req.headers['x-test-delegated'] === '1') req.delegateInfo = { isDelegated: true };
    next();
  },
}));

const mockBuild = jest.fn();
const mockVerify = jest.fn();
const mockDefaultFirstAdDeps = jest.fn();
jest.mock('../../services/zomaScoreboard', () => ({
  ...jest.requireActual('../../services/zomaScoreboard'),
  buildZomaScoreboard: (...a: unknown[]) => mockBuild(...a),
  verifyZomaFirstAds: (...a: unknown[]) => mockVerify(...a),
  defaultFirstAdDeps: (...a: unknown[]) => mockDefaultFirstAdDeps(...a),
}));

import router from '../adminZomaScoreboard';
import type { ScoreboardDeps, ZomaUserRecord, ZomaWriteEvent } from '../../services/zomaScoreboard';

const actual = jest.requireActual('../../services/zomaScoreboard') as typeof import('../../services/zomaScoreboard');

const NOW = Date.parse('2026-12-18T12:00:00Z');
const daysAgo = (d: number) => new Date(NOW - d * 86400000).toISOString();

/** The real scoreboard over in-memory users and write events. */
function boardOver(users: ZomaUserRecord[], events: ZomaWriteEvent[]) {
  const deps: ScoreboardDeps = {
    listZomaUsers: async () => users,
    getUser: async (id) => users.find((u) => u.userId === id),
    listWriteEvents: async (start, end) => events.filter((e) => e.ts >= start && e.ts <= end),
    now: () => NOW,
  };
  mockBuild.mockImplementation(() => actual.buildZomaScoreboard(deps));
}

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/admin', router);
  return a;
}

const ADMIN = { 'x-test-user': 'admin-1', 'x-test-admin': '1' };
const GET = '/api/admin/zoma/scoreboard';
const POST = '/api/admin/zoma/scoreboard/verify-first-ads';
const FIRST_AD_DEPS = { marker: 'first-ad-deps' };

let errorSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  boardOver([], []);
  mockVerify.mockResolvedValue([]);
  mockDefaultFirstAdDeps.mockReturnValue(FIRST_AD_DEPS);
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => errorSpy.mockRestore());

describe('who may read the scoreboard or run the first-ad check', () => {
  const send = (method: 'get' | 'post', headers: Record<string, string>) =>
    method === 'get' ? request(app()).get(GET).set(headers) : request(app()).post(POST).set(headers).send({ userId: 'u1' });

  describe.each(['get', 'post'] as const)('%s', (method) => {
    it('no sign-in → 401', async () => {
      const res = await send(method, {});
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ message: 'Access token required' });
    });

    it('a request that reaches the admin check with no user → 401', async () => {
      const res = await send(method, { 'x-test-anonymous-passthrough': '1' });
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ message: 'Unauthorized' });
    });

    it('a signed-in customer → 403', async () => {
      const res = await send(method, { 'x-test-user': 'cust-1' });
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ message: 'Access denied. Admin privileges required.' });
    });

    it('an admin acting as another user (delegated session) → 403', async () => {
      const res = await send(method, { ...ADMIN, 'x-test-delegated': '1' });
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ message: 'Access denied. Delegated sessions cannot access admin routes.' });
    });

    afterEach(() => {
      // Refused before any work: no scoreboard built, no provider check started, no rows in the answer.
      expect(mockBuild).not.toHaveBeenCalled();
      expect(mockVerify).not.toHaveBeenCalled();
      expect(mockDefaultFirstAdDeps).not.toHaveBeenCalled();
    });
  });

  it('a refusal carries no scoreboard field', async () => {
    boardOver([{ userId: 'u1', email: 'ann@acme.co' }], []);
    const res = await request(app()).get(GET).set({ 'x-test-user': 'cust-1' });
    expect(Object.keys(res.body)).toEqual(['message']);
    expect(JSON.stringify(res.body)).not.toContain('acme.co');
  });
});

describe('GET /zoma/scoreboard as an admin', () => {
  it('answers the scoreboard as built, uncached', async () => {
    boardOver(
      [
        { userId: 'u1', email: 'ann@acme.co', signupProduct: 'zoma', createdAt: daysAgo(20) },
        { userId: 'u2', email: 'bob@beta.io' },
      ],
      [
        { userId: 'u1', ts: daysAgo(1), platform: 'meta', entityType: 'CAMPAIGN', action: 'CREATE', verification: 'CONFIRMED', objectId: 'c1' },
        { userId: 'u1', ts: daysAgo(2), platform: 'meta', entityType: 'CAMPAIGN', action: 'UPDATE', writeKind: 'pause', verification: 'CONFIRMED', objectId: 'c1' },
      ],
    );

    const res = await request(app()).get(GET).set(ADMIN);

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(mockBuild).toHaveBeenCalledTimes(1);
    expect(mockBuild).toHaveBeenCalledWith(); // the route passes nothing from the request into the build
    expect(Object.keys(res.body).sort()).toEqual(['activeWindowDays', 'definitions', 'generatedAt', 'rows', 'summary']);
    expect(res.body.generatedAt).toBe(new Date(NOW).toISOString());
    expect(res.body.activeWindowDays).toBe(7);
    expect(Object.keys(res.body.definitions).sort()).toEqual(['active', 'excluded', 'firstSuccessfulAd']);
    expect(res.body.summary).toEqual({ zomaUsers: 2, activeUsers7d: 1, firstAdUsers: 0, excludedAccounts: 0, palUsers: 0 });
    expect(res.body.rows).toHaveLength(2);
    expect(res.body.rows[0]).toMatchObject({
      userId: 'u1',
      email: 'ann@acme.co',
      active7d: true,
      writes7d: { create: 1, edit: 0, pause: 1, approve: 0, total: 2 },
      lastSuccessfulWriteAt: daysAgo(1),
      goLiveApprovalsAwaitingProof: 0,
    });
    expect(res.body.rows[1]).toMatchObject({ userId: 'u2', active7d: false, writes7d: { create: 0, edit: 0, pause: 0, approve: 0, total: 0 } });
  });

  it('query parameters and a body cannot change what is built', async () => {
    const res = await request(app()).get(`${GET}?userId=u9&days=9999&includeExcluded=1`).set(ADMIN);
    expect(res.status).toBe(200);
    expect(mockBuild).toHaveBeenCalledWith();
    expect(res.body.activeWindowDays).toBe(7);
  });
});

describe('empty and zero-activity boards are well-formed zeros', () => {
  const noBadNumbers = (body: unknown) => {
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/NaN|Infinity/);
    const walk = (v: unknown, path: string) => {
      if (typeof v === 'number') expect(Number.isFinite(v)).toBe(true);
      else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
    };
    walk(body, '$');
  };

  it('no Zoma users and no writes', async () => {
    const res = await request(app()).get(GET).set(ADMIN);
    expect(res.status).toBe(200);
    expect(res.body.summary).toEqual({ zomaUsers: 0, activeUsers7d: 0, firstAdUsers: 0, excludedAccounts: 0, palUsers: 0 });
    expect(res.body.rows).toEqual([]);
    noBadNumbers(res.body);
  });

  it('users with no writes, old writes and unconfirmed writes all count zero', async () => {
    boardOver(
      [{ userId: 'u1', email: 'ann@acme.co' }, { userId: 'u2', email: 'bob@beta.io' }, { userId: 'u3', email: 'cy@gamma.dev' }],
      [
        { userId: 'u2', ts: daysAgo(30), platform: 'meta', entityType: 'CAMPAIGN', action: 'CREATE', verification: 'CONFIRMED', objectId: 'c1' },
        { userId: 'u3', ts: daysAgo(1), platform: 'meta', entityType: 'CAMPAIGN', action: 'CREATE', verification: 'UNCONFIRMED', objectId: 'c2' },
        { userId: 'u3', ts: daysAgo(1), platform: 'meta', entityType: 'CAMPAIGN', action: 'CREATE', verification: 'MISMATCH', objectId: 'c3' },
      ],
    );
    const res = await request(app()).get(GET).set(ADMIN);
    expect(res.status).toBe(200);
    expect(res.body.summary).toEqual({ zomaUsers: 3, activeUsers7d: 0, firstAdUsers: 0, excludedAccounts: 0, palUsers: 0 });
    expect(res.body.rows).toHaveLength(3);
    for (const row of res.body.rows) {
      expect(row.active7d).toBe(false);
      expect(row.writes7d).toEqual({ create: 0, edit: 0, pause: 0, approve: 0, total: 0 });
      expect(row.goLiveApprovalsAwaitingProof).toBe(0);
      expect(row).not.toHaveProperty('lastSuccessfulWriteAt');
      expect(row).not.toHaveProperty('firstAdLive');
    }
    noBadNumbers(res.body);
  });

  it('a board of excluded accounts only counts zero users but still lists them', async () => {
    boardOver([{ userId: 'a1', email: 'boss@acme.co', isAdmin: true }], [
      { userId: 'a1', ts: daysAgo(1), platform: 'meta', entityType: 'CAMPAIGN', action: 'CREATE', verification: 'CONFIRMED', objectId: 'c1' },
    ]);
    const res = await request(app()).get(GET).set(ADMIN);
    expect(res.body.summary).toEqual({ zomaUsers: 0, activeUsers7d: 0, firstAdUsers: 0, excludedAccounts: 1, palUsers: 0 });
    expect(res.body.rows).toHaveLength(1);
    expect(res.body.rows[0].active7d).toBe(false);
    expect(res.body.rows[0].excluded).toEqual(expect.any(String));
    noBadNumbers(res.body);
  });
});

describe('a failure answers 503 with a fixed message', () => {
  const SECRET = 'AKIAEXAMPLESECRET at /srv/app/dist/services/zomaScoreboard.js:140:11 table AW-Users';

  it.each([
    ['an Error', new Error(SECRET)],
    ['a thrown string', SECRET],
    ['a thrown object', { code: 'ProvisionedThroughputExceededException', detail: SECRET }],
    ['undefined', undefined],
  ])('GET: %s', async (_name, thrown) => {
    mockBuild.mockImplementation(async () => { throw thrown; });
    const res = await request(app()).get(GET).set(ADMIN);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ message: 'Scoreboard unavailable' });
    expect(res.text).not.toContain('AKIA');
    expect(res.text).not.toContain('zomaScoreboard.js');
    expect(res.text).not.toContain('AW-Users');
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('GET: a failed read inside the real scoreboard build is a 503, not a partial board', async () => {
    mockBuild.mockImplementation(() => actual.buildZomaScoreboard({
      listZomaUsers: async () => [{ userId: 'u1', email: 'ann@acme.co' }],
      getUser: async () => undefined,
      listWriteEvents: async () => { throw new Error(SECRET); },
      now: () => NOW,
    }));
    const res = await request(app()).get(GET).set(ADMIN);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ message: 'Scoreboard unavailable' });
    expect(res.text).not.toContain('acme.co');
  });

  it('GET: an Error is logged by message only, without its stack', async () => {
    mockBuild.mockRejectedValue(new Error('read failed'));
    await request(app()).get(GET).set(ADMIN);
    expect(errorSpy).toHaveBeenCalledWith('[zoma-scoreboard] build failed:', 'read failed');
  });

  it('POST: a failed provider check', async () => {
    mockVerify.mockRejectedValue(new Error(SECRET));
    const res = await request(app()).post(POST).set(ADMIN).send({});
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ message: 'First-ad verification unavailable' });
    expect(res.text).not.toContain('AKIA');
    expect(errorSpy).toHaveBeenCalledWith('[zoma-scoreboard] first-ad verification failed:', SECRET);
  });

  it('POST: failing to set up the provider reads is a 503 too', async () => {
    mockDefaultFirstAdDeps.mockImplementation(() => { throw new Error(SECRET); });
    const res = await request(app()).post(POST).set(ADMIN).send({});
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ message: 'First-ad verification unavailable' });
    expect(mockVerify).not.toHaveBeenCalled();
  });
});

describe('POST /zoma/scoreboard/verify-first-ads as an admin', () => {
  it('answers the check results under `results`, uncached', async () => {
    const results = [
      { userId: 'u1', outcome: 'verified', campaignId: 'c1', effectiveStatus: 'ACTIVE', impressions: 12, evidence: ['delivered'] },
      { userId: 'u2', outcome: 'not_yet', campaignId: 'c2', impressions: 0 },
    ];
    mockVerify.mockResolvedValue(results);
    const res = await request(app()).post(POST).set(ADMIN).send({});
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ results });
    expect(mockVerify).toHaveBeenCalledTimes(1);
    expect(mockVerify).toHaveBeenCalledWith(FIRST_AD_DEPS, { userId: undefined });
  });

  it('no pending approvals answers an empty list', async () => {
    const res = await request(app()).post(POST).set(ADMIN).send({});
    expect(res.body).toEqual({ results: [] });
  });

  it('a string userId narrows the check to that user', async () => {
    await request(app()).post(POST).set(ADMIN).send({ userId: 'u7' });
    expect(mockVerify).toHaveBeenCalledWith(FIRST_AD_DEPS, { userId: 'u7' });
  });

  it.each([
    ['an empty string', { userId: '' }],
    ['a number', { userId: 7 }],
    ['a list', { userId: ['u7'] }],
    ['an object', { userId: { $ne: null } }],
    ['null', { userId: null }],
    ['no body', undefined],
  ])('a userId that is %s is ignored (all users), never passed through', async (_name, body) => {
    const req = request(app()).post(POST).set(ADMIN);
    const res = await (body === undefined ? req : req.send(body));
    expect(res.status).toBe(200);
    expect(mockVerify).toHaveBeenCalledWith(FIRST_AD_DEPS, { userId: undefined });
  });

  it('only userId is read from the body: the caller cannot raise the bounds', async () => {
    await request(app()).post(POST).set(ADMIN).send({ userId: 'u7', maxUsers: 100000, lookbackDays: 9999, timeBudgetMs: 0 });
    expect(mockVerify.mock.calls[0][1]).toEqual({ userId: 'u7' });
  });
});
