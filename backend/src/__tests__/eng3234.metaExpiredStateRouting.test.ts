/**
 * ENG-3234 review fix: Meta's OAuth state expires after 10 minutes. A Zoma user who returns late
 * must land on Zoma's own callback (which renders Zoma's "link expired" page), never the AgentWeb
 * portal. Portal (Emma) states keep routing byte-identically, and no consumer accepts an expired
 * state for anything beyond choosing the page.
 */
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'u1' };
    next();
  },
}));
jest.mock('../services/connectedAccountsDb', () => ({ createAccount: jest.fn() }));
jest.mock('../services/metaOAuthFinalize', () => ({
  META_PRECONNECT_INSTRUCTIONS: '',
  MetaTokenSessionError: class extends Error {},
  connectMetaAdAccounts: jest.fn(),
  finalizeMetaOAuth: jest.fn().mockResolvedValue({ flow: 'marketing' }),
  retrieveTokenSession: jest.fn(),
  safeAutoResolve: jest.fn(),
}));
jest.mock('../utils/secretsManager', () => ({ getMetaCredentials: jest.fn(), getInstagramCredentials: jest.fn() }));

import metaAuthRouter from '../routes/metaAuth';
import { readMetaStateRoute } from '../services/metaConnectUrl';
import { finalizeMetaOAuth } from '../services/metaOAuthFinalize';
import { defaultZomaDeviceFlowDeps } from '../mcp/zomaDeviceFlow';

const SECRET = 'test-secret-eng3234';
const PORTAL = 'https://app.example.test';
const app = express();
app.use(express.json());
app.use('/api/oauth/meta', metaAuthRouter);

const sign = (claims: Record<string, unknown>, opts: jwt.SignOptions = { expiresIn: '10m' }, secret = SECRET) =>
  jwt.sign({ userId: 'u1', nonce: 'n', ...claims }, secret, opts);
const expired = (claims: Record<string, unknown>) =>
  sign({ ...claims, iat: Math.floor(Date.now() / 1000) - 3600 }, { expiresIn: '10m' });

beforeAll(() => {
  process.env.JWT_SECRET = SECRET;
  process.env.CUSTOMER_FRONTEND_URL = PORTAL;
});

describe('GET /api/oauth/meta/callback — expired-state routing (ENG-3234)', () => {
  it('routes an EXPIRED Zoma state to the Zoma callback, not the portal', async () => {
    const state = expired({ flow: 'marketing', zoma: 'mcp' });
    const res = await request(app).get('/api/oauth/meta/callback').query({ code: 'c1', state });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`/api/zoma/meta/callback?code=c1&state=${encodeURIComponent(state)}`);
  });

  it('routes an expired Zoma device-flow state (zoma: deviceId) to the Zoma callback too', async () => {
    const state = expired({ flow: 'marketing', zoma: 'a'.repeat(64) });
    const res = await request(app).get('/api/oauth/meta/callback').query({ error: 'access_denied', state });
    expect(res.headers.location).toMatch(/^\/api\/zoma\/meta\/callback\?/);
  });

  it('still routes a valid Zoma state to the Zoma callback', async () => {
    const state = sign({ flow: 'marketing', zoma: 'mcp' });
    const res = await request(app).get('/api/oauth/meta/callback').query({ code: 'c1', state });
    expect(res.headers.location).toMatch(/^\/api\/zoma\/meta\/callback\?/);
  });

  it('Emma/portal output unchanged: a valid portal state redirects to the exact portal URL', async () => {
    const state = sign({ flow: 'marketing' });
    const res = await request(app).get('/api/oauth/meta/callback').query({ code: 'c1', state });
    expect(res.headers.location).toBe(`${PORTAL}/oauth/meta/callback?code=c1&state=${state}`);
  });

  it('Emma/portal output unchanged: an expired portal state routes as it did before, even for Instagram', async () => {
    const state = expired({ flow: 'instagram' });
    const res = await request(app).get('/api/oauth/meta/callback').query({ code: 'c1', state });
    expect(res.headers.location).toBe(`${PORTAL}/oauth/meta/callback?code=c1&state=${state}`);
  });

  it('a live portal Instagram state still redirects to the Instagram page', async () => {
    const state = sign({ flow: 'instagram' });
    const res = await request(app).get('/api/oauth/meta/callback').query({ code: 'c1', state });
    expect(res.headers.location).toBe(`${PORTAL}/oauth/instagram/callback?code=c1&state=${state}`);
  });

  it('a forged (wrong-secret) state carrying zoma is NOT trusted for routing', async () => {
    const state = sign({ flow: 'marketing', zoma: 'mcp' }, { expiresIn: '10m' }, 'attacker-secret');
    const res = await request(app).get('/api/oauth/meta/callback').query({ code: 'c1', state });
    expect(res.headers.location).toBe(`${PORTAL}/oauth/meta/callback?code=c1&state=${state}`);
  });
});

describe('state security is unchanged (ENG-3234)', () => {
  it('portal /finalize still rejects an expired state', async () => {
    const res = await request(app).post('/api/oauth/meta/finalize').send({ code: 'c1', state: expired({ flow: 'marketing' }) });
    expect(res.status).toBe(400);
    expect(finalizeMetaOAuth).not.toHaveBeenCalled();
  });

  it("Zoma's callback still treats an expired state as invalid (it renders the expired page)", () => {
    expect(defaultZomaDeviceFlowDeps.verifyMetaState(expired({ flow: 'marketing', zoma: 'mcp' }))).toBeNull();
    expect(defaultZomaDeviceFlowDeps.verifyMetaState(sign({ flow: 'marketing', zoma: 'mcp' }))).toMatchObject({ zoma: 'mcp' });
  });

  it('readMetaStateRoute exposes only routing claims, never userId', () => {
    expect(readMetaStateRoute(expired({ flow: 'marketing', zoma: 'mcp' }))).toEqual({ flow: 'marketing', zoma: 'mcp' });
    expect(readMetaStateRoute('not-a-jwt')).toBeNull();
    // A login token (no nonce) is never read, even one that names Zoma.
    expect(readMetaStateRoute(jwt.sign({ userId: 'u1', zoma: 'mcp' }, SECRET, { expiresIn: '10m' }))).toBeNull();
    expect(readMetaStateRoute(undefined)).toBeNull();
  });
});
