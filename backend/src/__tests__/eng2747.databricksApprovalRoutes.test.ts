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

function setup(userId = 'u1', opts: { executes?: boolean; run?: jest.Mock } = {}) {
  const deps: ApprovalPageDeps = {
    now: () => NOW,
    backendUrl: () => 'https://api.example.com',
    secret: () => SECRET,
    ensureClient: jest.fn().mockResolvedValue(undefined),
    consumeAuthCode: jest.fn().mockResolvedValue({ userId }),
  };
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  // Approve makes the change (zomaApprovalExecution.ts): a kept call for TOKEN, made by `run`.
  const kept: any = { userId: 'u1', toolName: 'meta_ads_write', args: { campaign_id: '1' }, caller: { userId: 'u1', databricksOrigin: true }, status: 'pending', expiresAt: NOW + 15 * 60_000 };
  const store = {
    putPending: async () => true,
    get: async () => ({ ...kept }),
    claim: async () => (kept.status === 'pending' ? ((kept.status = 'executing'), { ...kept }) : null),
    finish: async (_t: string, outcome: unknown) => { kept.status = 'done'; kept.outcome = outcome; },
  };
  const run = opts.run ?? jest.fn().mockResolvedValue({ success: true, status: 'CONFIRMED', verification: 'VERIFIED' });
  app.use('/api/zoma', createZomaRouter(defaultZomaDeviceFlowDeps, defaultZomaGoogleDeps, undefined, defaultZomaLinkedInAdsDeps, defaultZomaPlanStartDeps, deps,
    { now: () => NOW, secret: () => SECRET, store: () => store, run }));
  const d = sealApprovalRequest(SECRET, { userId: 'u1', previewToken: TOKEN, preview: 'Turn on campaign <b>Spring</b>', toolName: 'meta_ads_write', exp: NOW + 15 * 60_000, executes: opts.executes });
  return { app, deps, d, run };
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

/** Changes one character near the end. Not the last one: part of it can be unused bits, and the link stays valid. */
const altered = (link: string) => `${link.slice(0, -5)}${link.at(-5) === 'A' ? 'B' : 'A'}${link.slice(-4)}`;

describe('Databricks approval routes', () => {
  // Each test is its own visitor for the per-minute route limit (one approval takes 3 requests; the limit is 20).
  let clock = Date.now();
  beforeEach(() => {
    clock += 61_000;
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
  });
  afterEach(() => jest.restoreAllMocks());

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

  it('without a kept call, the review page says the code makes the change and nothing is run', async () => {
    const { app, d, run } = setup();
    const { state, cookies } = await openAndSignIn(app, d);
    const review = await request(app).get('/api/zoma/approve/callback').query({ code: 'c1', state }).set('Cookie', cookies).expect(200);
    expect(review.text).toContain('>Approve</button>');
    expect(review.text).toContain('Nothing changes until your assistant uses the code');
    const s = /name="s" value="([^"]+)"/.exec(review.text)![1];
    await request(app).post('/api/zoma/approve/decision').type('form').send({ d, s, decision: 'approve' }).expect(200);
    expect(run).not.toHaveBeenCalled();
  });

  it('with a kept call, Approve makes the change and the page shows it was made, with no code', async () => {
    const { app, d, run } = setup('u1', { executes: true });
    const { state, cookies } = await openAndSignIn(app, d);
    const review = await request(app).get('/api/zoma/approve/callback').query({ code: 'c1', state }).set('Cookie', cookies).expect(200);
    expect(review.text).toContain('Approve and make this change');
    expect(review.text).toContain('Approving makes this change right away');
    const s = /name="s" value="([^"]+)"/.exec(review.text)![1];
    const made = await request(app).post('/api/zoma/approve/decision').type('form').send({ d, s, decision: 'approve' }).expect(200);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][2]).toEqual({ campaign_id: '1', confirm: true, preview_token: TOKEN, approval_code: approvalCode(SECRET, 'u1', TOKEN) });
    expect(made.text).toContain('Change made');
    expect(made.text).toContain('Done. Zoma made this change, and the ad platform confirmed it.');
    expect(made.text).toContain('Turn on campaign &lt;b&gt;Spring&lt;/b&gt;');
    expect(made.text).not.toMatch(/ZA-[0-9A-Z]{5}-[0-9A-Z]{5}/);
    expect(made.text).toContain('class="result-icon result-good"');
    expect(made.text).toContain('Your assistant gets this result when it checks back.');
  });

  it('a change the platform refused shows "Change not made" with the reason, escaped', async () => {
    const run = jest.fn().mockResolvedValue({ success: false, message: 'Budget <too> low' });
    const { app, d } = setup('u1', { executes: true, run });
    const { state, cookies } = await openAndSignIn(app, d);
    const review = await request(app).get('/api/zoma/approve/callback').query({ code: 'c1', state }).set('Cookie', cookies).expect(200);
    const s = /name="s" value="([^"]+)"/.exec(review.text)![1];
    const page = await request(app).post('/api/zoma/approve/decision').type('form').send({ d, s, decision: 'approve' }).expect(200);
    expect(page.text).toContain('Change not made');
    expect(page.text).toContain('Budget &lt;too&gt; low');
    expect(page.text).toContain('class="result-icon result-bad"');
  });

  it('a change whose result is unknown shows "Change not confirmed"', async () => {
    const run = jest.fn().mockRejectedValue(new Error('socket hang up'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { app, d } = setup('u1', { executes: true, run });
    const { state, cookies } = await openAndSignIn(app, d);
    const review = await request(app).get('/api/zoma/approve/callback').query({ code: 'c1', state }).set('Cookie', cookies).expect(200);
    const s = /name="s" value="([^"]+)"/.exec(review.text)![1];
    const page = await request(app).post('/api/zoma/approve/decision').type('form').send({ d, s, decision: 'approve' }).expect(200);
    expect(page.text).toContain('Change not confirmed');
    expect(page.text).not.toContain('Change made');
    expect(page.text).toContain('class="result-icon result-other"');
  });

  it('a read-back mismatch shows "Change not confirmed" in plain words, never "Change not made"', async () => {
    const run = jest.fn().mockResolvedValue({ success: false, verification: 'MISMATCH', id: '1', message: 'Meta accepted the UPDATE, but the read-back does not match what was approved.' });
    const { app, d } = setup('u1', { executes: true, run });
    const { state, cookies } = await openAndSignIn(app, d);
    const review = await request(app).get('/api/zoma/approve/callback').query({ code: 'c1', state }).set('Cookie', cookies).expect(200);
    const s = /name="s" value="([^"]+)"/.exec(review.text)![1];
    const page = await request(app).post('/api/zoma/approve/decision').type('form').send({ d, s, decision: 'approve' }).expect(200);
    expect(page.text).toContain('Change not confirmed');
    expect(page.text).toContain('class="result-icon result-other"');
    expect(page.text).not.toMatch(/Change not made|read-back/);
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
    await request(app).get('/api/zoma/approve').query({ d: altered(d) }).expect(400);
  });
});
