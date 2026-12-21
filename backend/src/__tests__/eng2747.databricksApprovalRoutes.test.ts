/**
 * Databricks stage 2: the approval page routes (GET /api/zoma/approve -> Zoma sign-in -> /approve/callback ->
 * POST /approve/decision). Invariants (auth): only the user the change belongs to, signed in through the same
 * browser that opened the link, sees the change and gets the approval code; the code is the one the gateway
 * accepts for that preview; nothing else (a forged review session, another account, a missing cookie) gets one.
 */
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: {} }));
jest.mock('../services/stripeService', () => ({ stripeService: {} }));
jest.mock('../services/db', () => ({ userDb: {} }));

import express from 'express';
import request from 'supertest';
import { createZomaRouter } from '../routes/zoma';
import {
  approvalCode,
  sealApprovalRequest,
  ZOMA_APPROVAL_CLIENT_ID,
  ZOMA_APPROVAL_REQUEST_COOKIE,
  ZOMA_APPROVAL_STATE_COOKIE,
  type ApprovalPageDeps,
} from '../mcp/zomaDatabricksApproval';
import { defaultZomaDeviceFlowDeps } from '../mcp/zomaDeviceFlow';
import { defaultZomaGoogleDeps } from '../mcp/zomaGoogleConnect';
import { defaultZomaLinkedInAdsDeps } from '../mcp/zomaLinkedInAdsConnect';
import { defaultZomaPlanStartDeps } from '../mcp/zomaPlanStart';

const NOW = Date.parse('2026-12-21T10:00:00Z');
const SECRET = 'test-secret';
const TOKEN = 'v1.9.tok';

function setup(userId = 'u1') {
  const deps: ApprovalPageDeps = {
    now: () => NOW,
    backendUrl: () => 'https://api.example.com',
    secret: () => SECRET,
    ensureClient: jest.fn().mockResolvedValue(undefined),
    consumeAuthCode: jest.fn().mockResolvedValue({ userId }),
  };
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.use('/api/zoma', createZomaRouter(defaultZomaDeviceFlowDeps, defaultZomaGoogleDeps, undefined, defaultZomaLinkedInAdsDeps, defaultZomaPlanStartDeps, deps));
  const d = sealApprovalRequest(SECRET, { userId: 'u1', previewToken: TOKEN, preview: 'Turn on campaign <b>Spring</b>', toolName: 'meta_ads_write', exp: NOW + 15 * 60_000 });
  return { app, deps, d };
}

const cookieValue = (setCookie: string[], name: string) => setCookie.find((c) => c.startsWith(`${name}=`))!.split(';')[0].slice(name.length + 1);

async function openAndSignIn(app: express.Express, d: string) {
  const start = await request(app).get('/api/zoma/approve').query({ d }).expect(302);
  const setCookie = start.headers['set-cookie'] as unknown as string[];
  const url = new URL(start.headers.location);
  expect(url.origin + url.pathname).toBe('https://api.example.com/oauth/authorize');
  expect(url.searchParams.get('client_id')).toBe(ZOMA_APPROVAL_CLIENT_ID);
  for (const c of setCookie) expect(c).toMatch(/Path=\/api\/zoma\/approve; Max-Age=900; HttpOnly; SameSite=Lax; Secure/);
  const state = url.searchParams.get('state')!;
  expect(cookieValue(setCookie, ZOMA_APPROVAL_STATE_COOKIE)).toBe(state);
  const cookies = `${ZOMA_APPROVAL_STATE_COOKIE}=${state}; ${ZOMA_APPROVAL_REQUEST_COOKIE}=${cookieValue(setCookie, ZOMA_APPROVAL_REQUEST_COOKIE)}`;
  return { state, cookies };
}

describe('Databricks approval routes', () => {
  it('the owner signs in, sees the change (escaped), approves and gets the code the gateway accepts', async () => {
    const { app, d } = setup();
    const { state, cookies } = await openAndSignIn(app, d);
    const review = await request(app).get('/api/zoma/approve/callback').query({ code: 'c1', state }).set('Cookie', cookies).expect(200);
    expect(review.text).toContain('Turn on campaign &lt;b&gt;Spring&lt;/b&gt;');
    expect(review.text).not.toContain('<b>Spring</b>');
    // The sign-in cookies are cleared once used.
    for (const c of review.headers['set-cookie'] as unknown as string[]) expect(c).toMatch(/Max-Age=0/);
    const s = /name="s" value="([^"]+)"/.exec(review.text)![1];
    const sealed = /name="d" value="([^"]+)"/.exec(review.text)![1];

    const approved = await request(app).post('/api/zoma/approve/decision').type('form').send({ d: sealed, s, decision: 'approve' }).expect(200);
    expect(approved.text).toContain(approvalCode(SECRET, 'u1', TOKEN));
    const rejected = await request(app).post('/api/zoma/approve/decision').type('form').send({ d: sealed, s, decision: 'reject' }).expect(200);
    expect(rejected.text).toContain('Nothing was changed');
    expect(rejected.text).not.toMatch(/ZA-[0-9A-Z]{5}-[0-9A-Z]{5}/);
  });

  it('shows the change as a title and labelled rows with its notes, escaped, and no agent-facing text', async () => {
    const { app } = setup();
    const d = sealApprovalRequest(SECRET, {
      userId: 'u1', previewToken: TOKEN, preview: 'PAUSE_AND_VERIFY: agent text', toolName: 'meta_ads_write', exp: NOW + 15 * 60_000,
      review: { title: 'Raise the daily budget', rows: [{ label: 'Campaign', value: 'B2B <SaaS>' }, { label: 'Daily budget', value: '$30.00 → $31.00 (+$1.00 a day)' }], notes: ['Mind <this>.'] },
    });
    const { state, cookies } = await openAndSignIn(app, d);
    const page = await request(app).get('/api/zoma/approve/callback').query({ code: 'c1', state }).set('Cookie', cookies).expect(200);
    expect(page.text).toContain('<h1>Approve a change to your ads</h1>');
    expect(page.text).toContain('<section class="change"><h2>Raise the daily budget</h2><dl><dt>Campaign</dt><dd>B2B &lt;SaaS&gt;</dd><dt>Daily budget</dt><dd>$30.00 → $31.00 (+$1.00 a day)</dd></dl></section>');
    expect(page.text).toContain('<p class="warn">Mind &lt;this&gt;.</p>');
    expect(page.text).not.toContain('PAUSE_AND_VERIFY');
    expect(page.text).not.toContain('<pre');
  });

  it('another account signing in gets no review page and no code', async () => {
    const { app, d } = setup('someone-else');
    const { state, cookies } = await openAndSignIn(app, d);
    const res = await request(app).get('/api/zoma/approve/callback').query({ code: 'c1', state }).set('Cookie', cookies).expect(403);
    expect(res.text).not.toMatch(/ZA-|name="s"/);
  });

  it('a sign-in that did not start in this browser (no cookie, other state) is refused before the code is redeemed', async () => {
    const { app, deps, d } = setup();
    const { state, cookies } = await openAndSignIn(app, d);
    await request(app).get('/api/zoma/approve/callback').query({ code: 'c1', state }).expect(400);
    await request(app).get('/api/zoma/approve/callback').query({ code: 'c1', state: `${state}x` }).set('Cookie', cookies).expect(400);
    // A valid sign-in started in another browser does not match this browser's cookie.
    const other = await openAndSignIn(app, d);
    expect(other.state).not.toBe(state);
    await request(app).get('/api/zoma/approve/callback').query({ code: 'c1', state: other.state }).set('Cookie', cookies).expect(400);
    expect(deps.consumeAuthCode).not.toHaveBeenCalled();
  });

  it('a forged review session or an altered link gets no code', async () => {
    const { app, d } = setup();
    const res = await request(app).post('/api/zoma/approve/decision').type('form').send({ d, s: `${Math.floor(NOW / 1000) + 600}.forged`, decision: 'approve' }).expect(400);
    expect(res.text).not.toMatch(/ZA-[0-9A-Z]{5}-[0-9A-Z]{5}/);
    await request(app).get('/api/zoma/approve').query({ d: `${d.slice(0, -2)}AA` }).expect(400);
  });
});
