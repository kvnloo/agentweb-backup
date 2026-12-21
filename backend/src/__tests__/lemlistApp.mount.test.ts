/**
 * The Lemlist routes as the REAL app mounts them (mount order, global middleware, body parsers): what Lemlist and the browser actually reach.
 * The webhook must never answer 404 or 410 (Lemlist switches a webhook off for good after either), whatever the flag; the body cap and the token
 * check come before the global parsers.
 */
jest.mock('aws-sdk', () => ({
  config: { update: jest.fn() },
  EC2: jest.fn(() => ({})), SSM: jest.fn(() => ({})), IAM: jest.fn(() => ({})),
  DynamoDB: { DocumentClient: jest.fn(() => ({ query: jest.fn().mockReturnThis(), put: jest.fn().mockReturnThis(), delete: jest.fn().mockReturnThis(), get: jest.fn().mockReturnThis(), update: jest.fn().mockReturnThis(), scan: jest.fn().mockReturnThis(), promise: jest.fn() })) },
  S3: jest.fn(() => ({ getObject: jest.fn().mockReturnThis(), putObject: jest.fn().mockReturnThis(), promise: jest.fn() })),
  SES: jest.fn(() => ({})),
}));
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn(), getUserByEmail: jest.fn(), getAllUsers: jest.fn() } }));
import { userDb } from '../services/db';
jest.mock('../utils/secretsManager', () => ({ getMetaAccessToken: jest.fn().mockResolvedValue('mock-token'), getSecret: jest.fn().mockResolvedValue('mock-secret') }));
const mockHandle = jest.fn();
const mockRemember = jest.fn();
jest.mock('../services/lemlistRuntime', () => ({
  getLemlistEventService: () => ({ handle: mockHandle, rememberIgnored: mockRemember }),
  getLemlistAccountService: jest.fn(), getLemlistPushService: jest.fn(), removeLemlistWebhooksBeforeDisconnect: jest.fn(), prepareLemlistWebhookCleanup: jest.fn(), pollLemlistEvents: jest.fn(),
}));

import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../app';
import { getJwtSecret } from '../config/jwt';
import { signLemlistWebhookToken, lemlistWebhookSecret } from '../services/lemlistWebhookToken';

const ACC = 'lemlist-u1';
const tok = (t = 'emailsReplied') => signLemlistWebhookToken(lemlistWebhookSecret(), ACC, t);
const hook = (token = tok(), type = 'emailsReplied') => `/api/webhooks/lemlist/${ACC}/${type}/${token}`;
const reply = { _id: 'act_appmount1', type: 'emailsReplied', campaignId: 'cam_abcd1234', leadEmail: 'ann@x.com', subject: 'Re: hi', text: 'yes' };
const post = (path: string, body: unknown) => request(app).post(path).set('content-type', 'application/json').send(typeof body === 'string' ? body : JSON.stringify(body));

beforeEach(() => {
  mockHandle.mockReset().mockResolvedValue({ matched: 0, changed: 0, duplicates: 0 });
  mockRemember.mockReset();
  delete process.env.LEMLIST_INTEGRATION_ENABLED;
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => { jest.restoreAllMocks(); delete process.env.LEMLIST_INTEGRATION_ENABLED; delete process.env.LEMLIST_PUSH_ENABLED; });

describe('the Lemlist webhook through the real app', () => {
  it('a bad token is 401, never 404 or 410, with the flag on or off', async () => {
    for (const flag of [undefined, 'true']) {
      if (flag) process.env.LEMLIST_INTEGRATION_ENABLED = flag; else delete process.env.LEMLIST_INTEGRATION_ENABLED;
      expect((await post(hook('nope'), reply)).status).toBe(401);
    }
  });

  it('a good token with the flag off is 200 and nothing is handled', async () => {
    const res = await post(hook(), reply);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, ignored: 'disabled' });
    expect(mockHandle).not.toHaveBeenCalled();
  });

  it('a good token with the flag on reaches the event service through the real parsers', async () => {
    process.env.LEMLIST_INTEGRATION_ENABLED = 'true';
    const res = await post(hook(), reply);
    expect(res.status).toBe(200);
    expect(mockHandle).toHaveBeenCalledWith({ accountId: ACC }, expect.objectContaining({ eventKey: 'act_appmount1', kind: 'reply' }));
  });

  it('the body cap is 256 kb: 257 kb with a good token is 413 and never reaches the service; a bad token is a bare 401 before the body is read', async () => {
    process.env.LEMLIST_INTEGRATION_ENABLED = 'true';
    const big = JSON.stringify({ ...reply, text: 'x'.repeat(257 * 1024) });
    expect((await post(hook(), big)).status).toBe(413);
    expect((await post(hook('nope'), big)).status).toBe(401);
    expect(mockHandle).not.toHaveBeenCalled();
    // just under the cap is read
    const ok = JSON.stringify({ ...reply, _id: 'act_appmount2', text: 'x'.repeat(250 * 1024) });
    expect((await post(hook(), ok)).status).toBe(200);
    expect(mockHandle).toHaveBeenCalledTimes(1);
  });

  it('a parser error (a body the raw parser refuses) is answered with a bare 4xx, not 404, 410 or 500', async () => {
    process.env.LEMLIST_INTEGRATION_ENABLED = 'true';
    const res = await request(app).post(hook()).set('content-type', 'application/json').set('content-encoding', 'gzip').send(Buffer.from('definitely not gzip'));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect([404, 410]).not.toContain(res.status);
    expect(res.body).toEqual({});
  });

  it('malformed JSON with a good token is a 200 that says so (a retry cannot fix it)', async () => {
    process.env.LEMLIST_INTEGRATION_ENABLED = 'true';
    const res = await post(hook(), '{not json');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, ignored: 'bad_json' });
  });
});

describe('the other Lemlist routes are mounted', () => {
  it('the REST routes answer 404 with the integration off, and ask for a login with it on', async () => {
    const off = await request(app).get('/api/lemlist/campaigns');
    expect(off.status).toBe(404);
    expect(off.body.error).toMatch(/not enabled/i);
    process.env.LEMLIST_INTEGRATION_ENABLED = 'true';
    expect((await request(app).get('/api/lemlist/campaigns')).status).toBe(401);
  });

  it('the connect routes are mounted too', async () => {
    expect((await request(app).post('/api/oauth/lemlist/connect').send({ apiKey: 'x' })).status).toBe(404); // off
    process.env.LEMLIST_INTEGRATION_ENABLED = 'true';
    expect((await request(app).post('/api/oauth/lemlist/connect').send({ apiKey: 'x' })).status).toBe(401); // on: needs a login
  });
});

describe('GET /api/oauth/lemlist/status through the real app (the portal card asks it before anything else)', () => {
  const login = () => `Bearer ${jwt.sign({ userId: 'u1', email: 'u1@x.com' }, getJwtSecret())}`;
  beforeEach(() => { (userDb.getUserById as jest.Mock).mockReset().mockResolvedValue({ userId: 'u1', email: 'u1@x.com', isAdmin: false, isActive: true }); });

  it('answers a signed-in user 200 {enabled:false} with the integration off, while every other Lemlist route is still 404', async () => {
    const status = await request(app).get('/api/oauth/lemlist/status').set('Authorization', login());
    expect(status.status).toBe(200);
    expect(status.body).toEqual({ enabled: false });
    for (const [method, path] of [['get', '/api/lemlist/campaigns'], ['get', '/api/lemlist/senders'], ['post', '/api/lemlist/push/preview'], ['post', '/api/oauth/lemlist/connect'], ['delete', '/api/oauth/lemlist/disconnect']] as const) {
      const res = await (request(app) as any)[method](path).set('Authorization', login());
      expect([method, path, res.status]).toEqual([method, path, 404]);
    }
  });

  it('answers {enabled:true} with the integration on, and the flag alone is read (the push switch does not change it)', async () => {
    process.env.LEMLIST_INTEGRATION_ENABLED = 'true';
    expect((await request(app).get('/api/oauth/lemlist/status').set('Authorization', login())).body).toEqual({ enabled: true });
    process.env.LEMLIST_PUSH_ENABLED = 'true';
    expect((await request(app).get('/api/oauth/lemlist/status').set('Authorization', login())).body).toEqual({ enabled: true });
    delete process.env.LEMLIST_INTEGRATION_ENABLED;
    expect((await request(app).get('/api/oauth/lemlist/status').set('Authorization', login())).body).toEqual({ enabled: false });
  });

  it('asks for a login, flag on or off (never a 404 that would tell an anonymous caller anything)', async () => {
    for (const flag of [undefined, 'true']) {
      if (flag) process.env.LEMLIST_INTEGRATION_ENABLED = flag; else delete process.env.LEMLIST_INTEGRATION_ENABLED;
      expect((await request(app).get('/api/oauth/lemlist/status')).status).toBe(401);
      expect((await request(app).get('/api/oauth/lemlist/status').set('Authorization', 'Bearer not-a-token')).status).toBe(401);
    }
  });

  it('is read only: no other method answers 200', async () => {
    for (const method of ['post', 'put', 'delete'] as const) {
      const res = await (request(app) as any)[method]('/api/oauth/lemlist/status').set('Authorization', login());
      expect([method, res.status === 200]).toEqual([method, false]);
    }
  });
});
