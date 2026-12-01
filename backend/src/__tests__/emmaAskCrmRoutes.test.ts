/**
 * ENG-2840 (W2-11a): `POST /api/emma/ask-crm` (routes/emmaAskCrmRoutes.ts). The body is checked by name and value; Emma's own tool runs
 * through her registry with `{ userId: req.user.userId }` only; the answer is built from fixed fields and Emma's raw error never leaves.
 */
import express, { Router } from 'express';
import request from 'supertest';

const mockExecute = jest.fn();
jest.mock('../emma/registry', () => ({ emmaToolRegistry: { execute: (...args: unknown[]) => mockExecute(...args) } }));
jest.mock('../emma/tools', () => ({}));

import { registerAskCrmRoutes, checkAskCrmArgs, MAX_ASK_CRM_LIMIT } from '../routes/emmaAskCrmRoutes';
import { EvaluationDenied } from '../services/evaluationPolicy';

let currentUser = 'caller-1';
const router = Router();
router.use((req: any, _res: any, next: any) => {
  req.user = { userId: currentUser, email: `${currentUser}@example.com`, isAdmin: true };
  req.delegateInfo = { adminUserId: 'admin-9', isDelegated: true };
  next();
});
registerAskCrmRoutes(router);
const app = express();
app.use(express.json());
app.use('/api/emma', router);
const post = (body: unknown) => request(app).post('/api/emma/ask-crm').send(body as any);

const VALID = { question: 'Who should I reach out to today?' };
const ITEM = {
  leadId: 'lead-1', listId: 'list-1', name: 'Ann Lee', company: 'Acme', email: 'ann@acme.test', phone: null, status: 'contacted',
  lifecycle: 'in_deal', heatScore: 82, dealValue: 5000, lastEngagementAt: '2026-11-30T10:00:00.000Z',
  citationUrl: '/crm/lists/list-1/leads/lead-1', notes: 'should never leave',
};
const OK_RESULT = { intent: 'hot_leads', summary: 'Top 1 prospects ranked by heat score.', items: [ITEM], totalConsidered: 42, sessionId: 'never' };

beforeEach(() => {
  mockExecute.mockReset();
  currentUser = 'caller-1';
});

describe('arguments', () => {
  it.each([
    [{ ...VALID, userId: 'victim' }, /not accepted/],
    [{ ...VALID, load_limit: 500 }, /not accepted/],
    [{ ...VALID, session_id: 's' }, /not accepted/],
    [{}, /question is required/],
    [{ question: '   ' }, /question is required/],
    [{ question: 42 }, /question is required/],
    [{ question: 'x'.repeat(501) }, /at most 500/],
    [{ question: `who${String.fromCharCode(0)}is hot` }, /control or invisible/],
    [{ question: 'who is\nhot' }, /control or invisible/],
    [{ question: `who${String.fromCharCode(0x202e)}is hot` }, /control or invisible/],
    [{ question: `who${String.fromCharCode(0x200b)}is hot` }, /control or invisible/],
    [{ ...VALID, limit: 0 }, /limit must be a whole number from 1 to 25/],
    [{ ...VALID, limit: 26 }, /limit must be/],
    [{ ...VALID, limit: 2.5 }, /limit must be/],
    [{ ...VALID, limit: '5' }, /limit must be/],
  ])('refuses %j with 400 and calls nothing', async (body, message) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(message);
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('accepts a 500-character question and every limit from 1 to 25', () => {
    expect(checkAskCrmArgs({ question: 'q'.repeat(500) }).ok).toBe(true);
    for (let limit = 1; limit <= MAX_ASK_CRM_LIMIT; limit++) expect(checkAskCrmArgs({ ...VALID, limit }).ok).toBe(true);
  });
});

describe('running Emma', () => {
  it('runs Emma\'s tool with the checked arguments and { userId } only (no session, no delegate)', async () => {
    mockExecute.mockResolvedValue(OK_RESULT);
    const res = await post({ ...VALID, limit: 5 });
    expect(res.status).toBe(200);
    const [name, args, context] = mockExecute.mock.calls[0];
    expect(name).toBe('ask_crm');
    expect(args).toStrictEqual({ ...VALID, limit: 5 });
    expect(context).toStrictEqual({ userId: 'caller-1' });
  });

  it('never runs as another tenant: each caller is its own userId, whatever the body says', async () => {
    mockExecute.mockResolvedValue(OK_RESULT);
    currentUser = 'tenant-a';
    await post(VALID);
    currentUser = 'tenant-b';
    await post(VALID);
    expect((await post({ ...VALID, userId: 'tenant-a' })).status).toBe(400);
    expect(mockExecute.mock.calls.map((c) => c[2])).toStrictEqual([{ userId: 'tenant-a' }, { userId: 'tenant-b' }]);
  });

  it('answers from fixed fields only', async () => {
    mockExecute.mockResolvedValue(OK_RESULT);
    const res = await post(VALID);
    expect(res.body).toStrictEqual({
      success: true,
      intent: 'hot_leads',
      summary: 'Top 1 prospects ranked by heat score.',
      total_considered: 42,
      count: 1,
      leads: [{
        lead_id: 'lead-1', list_id: 'list-1', name: 'Ann Lee', company: 'Acme', email: 'ann@acme.test', phone: null, status: 'contacted',
        lifecycle: 'in_deal', heat_score: 82, deal_value: 5000, last_engagement_at: '2026-11-30T10:00:00.000Z',
      }],
    });
  });

  it('keeps at most 25 leads, cuts long text and drops malformed items', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ ...ITEM, leadId: `lead-${i}`, name: 'n'.repeat(400) }));
    mockExecute.mockResolvedValue({ ...OK_RESULT, items: [{ nope: true }, ...many], intent: 'made_up' });
    const res = await post(VALID);
    expect(res.body.count).toBe(25);
    expect(res.body.leads[0].lead_id).toBe('lead-0');
    expect(res.body.leads[0].name).toMatch(/cut at 300 characters/);
    expect(res.body.intent).toBe('unknown');
    expect(JSON.stringify(res.body).length).toBeLessThan(60_000);
  });

  it('hides Emma\'s raw error behind a fixed text (500)', async () => {
    mockExecute.mockResolvedValue({ error: 'DynamoDB throttled on AW-Users sk-123' });
    const res = await post(VALID);
    expect(res.status).toBe(500);
    expect(res.body).toStrictEqual({ message: 'The question could not be answered. Try again later.' });
  });

  it('refuses a sandbox workspace (403) and hides other failures behind a fixed text (500)', async () => {
    mockExecute.mockRejectedValueOnce(new EvaluationDenied());
    expect((await post(VALID)).status).toBe(403);
    mockExecute.mockRejectedValueOnce(new Error('dynamo exploded with secret'));
    const res = await post(VALID);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/secret/);
  });
});
