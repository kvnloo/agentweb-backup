/**
 * ENG-2840: the ClickUp callback has no session and passes the provider's code on to a frontend named in the state. Only a state this
 * server signed may name one, and only one of our own: /init takes the name from the browser, so a good signature alone proves nothing.
 */
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'user-1' }; next(); },
}));
jest.mock('../services/db', () => ({ userDb: {}, orgDb: {} }));
jest.mock('../config/integrations', () => ({
  getClickUpConfig: async () => ({ clientId: 'client', redirectUri: 'https://api.example.test/cb', authorizationUrl: 'https://provider.example.test/auth' }),
}));

import router from '../routes/clickupAuth';
import { getJwtSecret } from '../config/jwt';

const app = express();
app.use('/clickup', router);

const CONFIGURED = 'https://portal.example.test';
const HOME = `${CONFIGURED}/oauth/clickup/callback?`;
const ENV = ['JWT_SECRET', 'CUSTOMER_FRONTEND_URL', 'FRONTEND_URL', 'BACKEND_URL', 'NODE_ENV', 'CORS_ALLOW_NGROK'] as const;
const previous = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));

beforeEach(() => {
  Object.assign(process.env, {
    JWT_SECRET: 'unit-test-placeholder',
    CUSTOMER_FRONTEND_URL: CONFIGURED,
    FRONTEND_URL: 'https://partner.example.test',
    BACKEND_URL: 'https://api.example.test',
    NODE_ENV: 'test',
  });
  delete process.env.CORS_ALLOW_NGROK;
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => {
  for (const name of ENV) {
    if (previous[name] === undefined) delete process.env[name];
    else process.env[name] = previous[name];
  }
});

/** What /init signed before this change too, so these also stand for a connect that was in progress during the deploy. */
const stateNaming = (frontendUrl: string, key = getJwtSecret(), expiresIn: jwt.SignOptions['expiresIn'] = '10m') =>
  jwt.sign({ userId: 'user-1', nonce: 'n', frontendUrl }, key, { expiresIn });
const unsigned = (frontendUrl: string) =>
  `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ userId: 'user-1', frontendUrl })).toString('base64url')}.`;

const callback = async (query: object): Promise<string> => (await request(app).get('/clickup/callback').query(query)).headers.location;
const sentTo = async (state: string) => new URL(await callback({ code: 'the-code', state })).origin;

describe('a state this server did not sign, or that has expired', () => {
  it.each<[string, () => string]>([
    ['signed with another key', () => stateNaming('https://evil.example', 'someone-elses-key')],
    ['not signed at all', () => unsigned('https://evil.example')],
    ['signed with another key, naming one of our own', () => stateNaming('https://app.agentweb.pro', 'someone-elses-key')],
    ['expired', () => stateNaming('https://app.agentweb.pro', getJwtSecret(), -60)],
  ])('%s names no destination', async (_label, make) => {
    const state = make();
    expect(await callback({ code: 'the-code', state })).toBe(`${HOME}code=the-code&state=${state}`);
    expect(await callback({ error: 'access_denied', state })).toContain(HOME);
    expect(await callback({ state })).toBe(`${HOME}error=no_code_provided`);
  });
});

describe('a state this server signed', () => {
  it.each([
    CONFIGURED,
    'https://partner.example.test',
    'https://app.agentweb.pro',
    'https://agentweb.pro',
    'https://www.hireemma.ai',
    'http://localhost:5174',
    'http://127.0.0.1:3000',
  ])('sends the code to our frontend %s', async (origin) => {
    const state = stateNaming(origin);
    expect(await callback({ code: 'the-code', state })).toBe(`${origin}/oauth/clickup/callback?code=the-code&state=${state}`);
  });

  it.each([
    'https://evil.example',
    'https://portal.example.test.evil.example',
    'https://app.agentweb.pro.evil.example',
    'https://evilagentweb.pro',
    'https://app.agentweb.pro@evil.example',
    'https://someone:secret@app.agentweb.pro',
    'http://app.agentweb.pro',
    'https://a-customers-page.agentwebforms.com',
    'http://203.0.113.9:5174',
    'http://192.168.1.20:5174',
    'https://someone.ngrok-free.app',
    'javascript:alert(1)',
    '//evil.example',
    'not a url',
  ])('does not send the code to %s', async (destination) => {
    expect(await callback({ code: 'the-code', state: stateNaming(destination) })).toContain(HOME);
  });

  it('allows a test box that serves the portal and the API from one address, and no other address', async () => {
    process.env.BACKEND_URL = 'http://203.0.113.9:3001';
    expect(await sentTo(stateNaming('http://203.0.113.9:5174'))).toBe('http://203.0.113.9:5174');
    expect(await sentTo(stateNaming('http://203.0.113.10:5174'))).toBe(CONFIGURED);
  });

  it.each<[string, string]>([['CORS_ALLOW_NGROK', '1'], ['NODE_ENV', 'development']])(
    'allows a tunnel or a private-network frontend when %s=%s opts in, as the API\'s CORS list does',
    async (name, value) => {
      process.env[name] = value;
      for (const origin of ['https://someone.ngrok-free.app', 'http://192.168.1.20:5174', 'http://10.0.0.7:5174', 'http://172.20.0.3:5174']) {
        expect(await sentTo(stateNaming(origin))).toBe(origin);
      }
      expect(await sentTo(stateNaming('https://evil.example'))).toBe(CONFIGURED);
      expect(await sentTo(stateNaming('http://203.0.113.9:5174'))).toBe(CONFIGURED);
    },
  );
});

describe('a connect from /init to the callback', () => {
  async function connect(query: string) {
    const res = await request(app).get(`/clickup/init${query}`);
    const state = new URL(res.body.url).searchParams.get('state')!;
    return { state, claims: jwt.verify(state, getJwtSecret()) as any, location: await callback({ code: 'the-code', state }) };
  }

  it('returns to the frontend that started it', async () => {
    const { claims, location } = await connect('?frontend_url=https%3A%2F%2Fapp.agentweb.pro%2F');
    expect(claims.frontendUrl).toBe('https://app.agentweb.pro');
    expect(location).toMatch(/^https:\/\/app\.agentweb\.pro\/oauth\/clickup\/callback\?code=the-code&state=/);
  });

  it.each([
    ['names none', ''],
    ['names a foreign one', '?frontend_url=https%3A%2F%2Fevil.example'],
    ['names two', '?frontend_url=https%3A%2F%2Fapp.agentweb.pro&frontend_url=https%3A%2F%2Fevil.example'],
  ])('returns to the configured portal when it %s', async (_label, query) => {
    const { claims, location } = await connect(query);
    expect(claims).not.toHaveProperty('frontendUrl');
    expect(location).toContain(HOME);
  });
});
