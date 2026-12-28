/**
 * ENG-3675: no log line of the portal's Meta routes holds the user's access token or our app secret, and the lines keep
 * Meta's message. Real routes, services, axios and Meta SDK against a local server; only the logins and stores are fake.
 */
import { format } from 'util';
import http from 'http';
import express from 'express';
import request from 'supertest';

jest.mock('../middleware/auth', () => ({ authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'u1' }; next(); } }));
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() }, taskDb: {}, oauthSessionDb: {} }));
jest.mock('../services/metaTokenRefresh', () => ({ ensureFreshMetaAdAccountToken: jest.fn().mockResolvedValue({ attempted: false, refreshed: false }) }));
jest.mock('../services/creativeLineage', () => ({ stampMetaImageUpload: jest.fn(), stampMetaPublish: jest.fn() }));
jest.mock('../utils/secretsManager', () => ({
  ...jest.requireActual('../utils/secretsManager'),
  getMetaCredentials: async () => ({ clientId: 'app', clientSecret: 'app-secret-1' }),
  getInstagramCredentials: async () => ({ instagramClientId: 'app', instagramClientSecret: 'app-secret-1' }),
}));
jest.mock('../config/integrations', () => {
  const real = jest.requireActual('../config/integrations');
  return { ...real, getMetaFlowConfig: (flow: any) => ({ ...real.getMetaFlowConfig(flow), tokenUrl: `${process.env.ENG3675_META}/oauth` }) };
});

import jwt from 'jsonwebtoken';
import { FacebookAdsApi } from 'facebook-nodejs-business-sdk';
import { getJwtSecret } from '../config/jwt';
import { userDb } from '../services/db';
import { __clearPixelsCacheForTests } from '../services/metaPixelsCache';
import metaRouter from '../routes/meta';
import metaAuthRouter from '../routes/metaAuth';
import metaV2Router from '../routes/metaV2';

const TOKEN = `EAA${'b'.repeat(40)}`;
// Inline, because the URL guard (ENG-3863) refuses the local server's address.
const IMAGE = 'data:image/png;base64,iVBORw0KGgo=';
const SECRETS = [TOKEN, 'app-secret-1'];
const app = express().use(express.json()).use('/v2', metaV2Router).use('/auth', metaAuthRouter).use('/meta', metaRouter);

// What the fake Meta answers, by a part of the request path. Anything else is refused with `refusal`.
let refusal = {};
let answers: Record<string, unknown> = {};
const answerFor = (url: string): { status: number; body: unknown } => {
  const key = Object.keys(answers).find((part) => url.includes(part));
  return key ? { status: 200, body: answers[key] } : { status: 400, body: { error: refusal } };
};
const meta = http.createServer((req, res) => {
  const { status, body } = answerFor(req.url ?? '');
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
});

let base = '';
let logged: string[] = [];
const realFetch = global.fetch;
beforeAll(async () => {
  await new Promise<void>((done) => { meta.listen(0, '127.0.0.1', done); });
  base = `http://127.0.0.1:${(meta.address() as any).port}`;
  process.env.ENG3675_META = base;
});
afterAll(async () => {
  delete process.env.ENG3675_META;
  meta.closeAllConnections();
  await new Promise((done) => { meta.close(done); });
});
beforeEach(() => {
  answers = {};
  logged = [];
  __clearPixelsCacheForTests();
  (userDb.getUserById as jest.Mock).mockResolvedValue({
    userId: 'u1',
    connected_accounts: [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: TOKEN } }],
  });
  jest.spyOn(FacebookAdsApi as any, 'GRAPH', 'get').mockReturnValue(base);
  jest.spyOn(global, 'fetch').mockImplementation((url: any, init) => realFetch(String(url).replace('https://graph.facebook.com', base), init));
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    jest.spyOn(console, level).mockImplementation((...args) => { logged.push(format(...args)); });
  }
});
afterEach(() => { jest.restoreAllMocks(); });

const expectNoSecretLogged = () => {
  for (const secret of SECRETS) expect(logged.filter((line) => line.includes(secret))).toEqual([]);
};
const lineOf = (start: string) => logged.find((line) => line.startsWith(start));

const REFUSALS = [
  { message: '(#100) Bad field', code: 100 },
  { message: `Malformed access token ${TOKEN}`, code: 190 },
];
const ids = { campaign_id: '1', ad_set_id: '2', page_id: '3', ad_name: 'Ad' };
const v2Bodies = () => ({
  '/create-image-ad': { ...ids, image_url: IMAGE },
  '/create-carousel-ad': { ...ids, images: [{ url: IMAGE }, { url: IMAGE }] },
  '/create-video-ad': { ...ids, video_url: `${base}/v.mp4`, thumbnail_url: IMAGE },
});

describe('/api/meta/v2, when Meta refuses', () => {
  it.each(['/campaigns-and-adsets', '/create-image-ad', '/create-carousel-ad', '/create-video-ad'] as const)('%s logs the reason without the token', async (path) => {
    for (refusal of REFUSALS) {
      logged = [];
      const body = v2Bodies()[path as keyof ReturnType<typeof v2Bodies>];
      const res = await (body ? request(app).post(`/v2${path}`).send(body) : request(app).get(`/v2${path}`));
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(lineOf(`[MetaV2] ${path} error:`)).toContain((refusal as any).message.replace(TOKEN, '[redacted]'));
      expectNoSecretLogged();
    }
  });

  it('/pixels logs why it skipped the account, without the token', async () => {
    for (refusal of REFUSALS) {
      logged = [];
      const res = await request(app).get('/v2/pixels');
      __clearPixelsCacheForTests();
      expect([res.status, res.body]).toEqual([200, { pixels: [] }]);
      expect(lineOf('[MetaV2] /pixels: skipping account 123')).toContain((refusal as any).message.replace(TOKEN, '[redacted]'));
      expectNoSecretLogged();
    }
  });
});

describe('/api/auth/meta/finalize, when Meta refuses the login', () => {
  it.each(['marketing', 'instagram'])('%s: logs the failure without the app secret, and answers as before', async (flow) => {
    refusal = REFUSALS[0];
    const state = jwt.sign({ userId: 'u1', flow }, getJwtSecret());
    const res = await request(app).post('/auth/finalize').send({ code: 'c', state });
    expect([res.status, res.body]).toEqual([500, { error: 'Failed to finalize Meta OAuth' }]);
    expect(lineOf('[Meta Finalize] Error:')).toContain('Request failed with status code 400');
    expectNoSecretLogged();
  });
});

describe('/api/meta', () => {
  const ok = { data: [] };
  it('logs a page list without the token in its paging link', async () => {
    const next = `https://graph.facebook.com/v25.0/9/owned_pages?access_token=${TOKEN}&after=x`;
    answers = { '/campaigns': ok, '/adsets': ok, '/owned_pages': { data: [{ id: '3', name: 'P' }], paging: { next } }, '/act_123?': { business: { id: '9' } } };
    const res = await request(app).get('/meta/campaigns-and-adsets');
    expect([res.status, res.body.pages]).toEqual([200, [{ id: '3', name: 'P' }]]);
    expect(lineOf('Pages API Response:')).toContain('access_token=[redacted]&after=x');
    expectNoSecretLogged();
  });

  // Each row answers the calls before the refused one.
  const account = { '/act_123?': { name: 'A', account_status: 1, business: { id: '9' } } };
  const image = { '/adimages': { images: { a: { hash: 'h' } } } };
  it.each([
    ['get', '/ad-performance', {}],
    ['get', '/ad-performance', { '/me?': { id: '1' } }],
    ['get', '/campaigns-and-adsets', {}],
    ['get', '/campaigns-and-adsets', { '/campaigns': ok, '/adsets': ok }],
    ['get', '/campaigns-and-adsets', { '/campaigns': ok, '/adsets': ok, ...account }],
    ['post', '/create-ad', {}],
    ['post', '/create-ad', account],
    ['post', '/create-ad', { ...image, ...account }],
    ['post', '/create-ad', { ...image, ...account, '/adcreatives': { id: '5' } }],
  ] as ['get' | 'post', string, Record<string, unknown>][])('%s %s with %j answered logs the next refusal without the token', async (method, path, before) => {
    refusal = REFUSALS[1];
    answers = before;
    const res = await request(app)[method](`/meta${path}`).send(method === 'post' ? { imageUrl: IMAGE, campaignId: '1', adSetId: '2', adName: 'Ad', pageId: '3' } : undefined);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(logged.join('\n')).toContain('Malformed access token [redacted]');
    expectNoSecretLogged();
  });
});
