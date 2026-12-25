/**
 * ENG-3679: when a Meta or Instagram login works and the next call fails, no log line holds the user's access token.
 * Real route, services, axios and Meta SDK against a local server; only the login and the stores are fake.
 */
import { format, inspect } from 'util';
import http from 'http';
import express from 'express';
import request from 'supertest';

jest.mock('../middleware/auth', () => ({ authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'u1' }; next(); } }));
jest.mock('../services/db', () => ({ userDb: {}, oauthSessionDb: { save: jest.fn() } }));
jest.mock('../utils/secretsManager', () => ({
  ...jest.requireActual('../utils/secretsManager'),
  getMetaCredentials: async () => ({ clientId: 'app', clientSecret: 'app-secret-1' }),
  getInstagramCredentials: async () => ({ instagramClientId: 'app', instagramClientSecret: 'app-secret-1' }),
}));
jest.mock('../config/integrations', () => {
  const real = jest.requireActual('../config/integrations');
  return { ...real, getMetaFlowConfig: (flow: any) => ({ ...real.getMetaFlowConfig(flow), tokenUrl: `${process.env.ENG3679_META}/oauth` }) };
});

import jwt from 'jsonwebtoken';
import { FacebookAdsApi } from 'facebook-nodejs-business-sdk';
import { INTEGRATION_CONFIG } from '../config/integrations';
import { getJwtSecret } from '../config/jwt';
import metaAuthRouter from '../routes/metaAuth';
import { instagramService } from '../services/instagramService';

const TOKENS = { marketing: `EAA${'b'.repeat(40)}`, instagram: `IGAA${'c'.repeat(40)}` };
type Flow = keyof typeof TOKENS;
type Failure = 'refused' | 'repeats the token' | 'drops the connection';
const app = express().use(express.json()).use('/auth', metaAuthRouter);

let token = '';
let failure: Failure = 'refused';
const reason = () => (failure === 'refused' ? '(#100) Bad field' : `Cannot use token ${token} here`);
const meta = http.createServer((req, res) => {
  const answer = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (req.url?.startsWith('/oauth')) return answer(200, { access_token: token, expires_in: 3600 });
  if (failure === 'drops the connection') return req.socket.destroy();
  return answer(400, { error: { message: reason(), code: 100 } });
});

let logged: string[] = [];
const realFetch = global.fetch;
const realInstagramUrl = INTEGRATION_CONFIG.meta.instagramApiBaseUrl;
let base = '';
beforeAll(async () => {
  await new Promise<void>((done) => { meta.listen(0, '127.0.0.1', done); });
  base = `http://127.0.0.1:${(meta.address() as any).port}`;
  process.env.ENG3679_META = base;
  (INTEGRATION_CONFIG.meta as any).instagramApiBaseUrl = base;
});
afterAll(async () => {
  delete process.env.ENG3679_META;
  (INTEGRATION_CONFIG.meta as any).instagramApiBaseUrl = realInstagramUrl;
  meta.closeAllConnections();
  await new Promise((done) => { meta.close(done); });
});
beforeEach(() => {
  logged = [];
  jest.spyOn(FacebookAdsApi as any, 'GRAPH', 'get').mockReturnValue(base);
  jest.spyOn(global, 'fetch').mockImplementation((url: any, init) => realFetch(String(url).replace('https://graph.facebook.com', base), init));
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    jest.spyOn(console, level).mockImplementation((...args) => { logged.push(format(...args)); });
  }
});
afterEach(() => { jest.restoreAllMocks(); });

const LINES: Record<Flow, string[]> = {
  instagram: ['[Meta Finalize] Failed to exchange for long-lived token', '[Meta Finalize] Failed to fetch Instagram account:'],
  marketing: ['[Meta Finalize] Could not determine Page access:', '[Meta Finalize] getAdAccounts failed'],
};
const ANSWERS: Record<Flow, object> = { instagram: { flow: 'instagram' }, marketing: { flow: 'marketing', adAccountsError: true } };

describe.each(['instagram', 'marketing'] as Flow[])('/finalize, %s login works and the next call', (flow) => {
  it.each(['refused', 'repeats the token', 'drops the connection'] as Failure[])('%s: the reason is logged, the token is not', async (how) => {
    failure = how;
    token = TOKENS[flow];
    const state = jwt.sign({ userId: 'u1', flow }, getJwtSecret());
    const res = await request(app).post('/auth/finalize').send({ code: 'c', state });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject(ANSWERS[flow]);
    for (const start of LINES[flow]) {
      const line = logged.find((l) => l.startsWith(start));
      expect(line).toBeDefined();
      if (how !== 'drops the connection') expect(line).toContain(reason().replace(token, '[redacted]'));
    }
    expect(logged.filter((l) => l.includes(token) || l.includes('app-secret-1'))).toEqual([]);
  });
});

it('a refused Instagram post logs and throws the reason without the token', async () => {
  failure = 'repeats the token';
  token = TOKENS.instagram;
  const error = await instagramService.createInstagramPost('9', token, 'https://x.co/a.png', 'hi').catch((e) => e);
  expect(error.message).toBe('Instagram API Error: Cannot use token [redacted] here');
  expect(inspect(error) + logged.join('\n')).not.toContain(token);
});
