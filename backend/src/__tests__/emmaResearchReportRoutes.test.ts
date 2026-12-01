/**
 * ENG-2840 (W2-11a): `POST /api/emma/research-report` (routes/emmaResearchReportRoutes.ts). The body is checked by name and value; Emma's
 * own tool runs through her registry with `{ userId: req.user.userId, deepResearchRun }` only (a deadline 7.5 minutes after the request,
 * and the report handed back); the answer is built from fixed fields and Emma's raw error never leaves.
 */
import express, { Router } from 'express';
import request from 'supertest';

const mockExecute = jest.fn();
jest.mock('../emma/registry', () => ({ emmaToolRegistry: { execute: (...args: unknown[]) => mockExecute(...args) } }));
jest.mock('../emma/tools', () => ({}));

import {
  registerResearchReportRoutes,
  checkResearchReportArgs,
  MAX_REPORT_CHARS,
  RESEARCH_REPORT_BUDGET_MS,
  OUT_OF_TIME_TEXT,
} from '../routes/emmaResearchReportRoutes';
import { EvaluationDenied } from '../services/evaluationPolicy';

const router = Router();
router.use((req: any, _res: any, next: any) => {
  req.user = { userId: 'caller-1', email: 'caller@example.com', isAdmin: true };
  req.delegateInfo = { adminUserId: 'admin-9', isDelegated: true };
  next();
});
registerResearchReportRoutes(router);
const app = express();
app.use(express.json());
app.use('/api/emma', router);
const post = (body: unknown) => request(app).post('/api/emma/research-report').send(body as any);

const VALID = { topic: 'B2B marketing automation in 2026' };
const URL = 'https://agentweb-user-files.s3.amazonaws.com/users/caller-1/files/research.md';
const OK_RESULT = {
  success: true,
  message: 'Deep research completed successfully.',
  data: {
    research_url: URL, title: 'Automation 2026', summary: 'should never leave', word_count: 2100, research_depth: 'detailed',
    topic: VALID.topic, report_markdown: '# Automation 2026\n\nBody.',
  },
  error: 'should never leave',
};

beforeEach(() => mockExecute.mockReset());

describe('arguments', () => {
  it.each([
    [{ ...VALID, userId: 'victim' }, /not accepted/],
    [{ ...VALID, session_id: 's' }, /not accepted/],
    [{ ...VALID, style: 'substack' }, /not accepted/],
    [{}, /topic is required/],
    [{ topic: '   ' }, /topic is required/],
    [{ topic: 42 }, /topic is required/],
    [{ topic: 'x'.repeat(501) }, /at most 500/],
    [{ topic: 'line one\nline two' }, /one line/],
    [{ topic: `a${String.fromCharCode(0x202e)}b` }, /one line, without control or invisible/],
    [{ ...VALID, prompt: 'x'.repeat(2001) }, /at most 2000/],
    [{ ...VALID, prompt: 7 }, /prompt must be text/],
    [{ ...VALID, prompt: `hi${String.fromCharCode(0)}` }, /control or invisible/],
    [{ ...VALID, prompt: `hi${String.fromCharCode(0x200b)}` }, /control or invisible/],
    [{ ...VALID, depth: 'comprehensive' }, /depth must be "overview" or "detailed"/],
    [{ ...VALID, tone: 'friendly' }, /tone must be one of/],
    [{ ...VALID, focus_areas: 'pricing' }, /focus_areas must be a list/],
    [{ ...VALID, focus_areas: Array.from({ length: 11 }, () => 'a') }, /at most 10/],
    [{ ...VALID, focus_areas: ['ok', ''] }, /focus_areas\[1\]/],
    [{ ...VALID, focus_areas: ['x'.repeat(101)] }, /focus_areas\[0\]/],
    [{ ...VALID, focus_areas: [3] }, /focus_areas\[0\]/],
    [{ ...VALID, focus_areas: [`a${String.fromCharCode(0x2066)}`] }, /focus_areas\[0\] must be one line/],
  ])('refuses %j with 400 and runs nothing', async (body, message) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(message);
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('accepts every field of Emma\'s real enums, keeps line breaks in prompt, and drops empty optional fields', () => {
    for (const tone of ['professional', 'casual', 'technical', 'executive']) {
      for (const depth of ['overview', 'detailed']) {
        expect(checkResearchReportArgs({ ...VALID, tone, depth }).ok).toBe(true);
      }
    }
    expect(checkResearchReportArgs({ ...VALID, prompt: 'Line one\n\tLine two' })).toEqual({ ok: true, args: { ...VALID, prompt: 'Line one\n\tLine two' } });
    expect(checkResearchReportArgs({ ...VALID, prompt: '', focus_areas: [], depth: null })).toEqual({ ok: true, args: VALID });
  });
});

describe('running Emma', () => {
  it('runs Emma\'s tool with the checked arguments and { userId, deepResearchRun } only (no session, no delegate)', async () => {
    mockExecute.mockResolvedValue(OK_RESULT);
    const before = Date.now();
    const body = { ...VALID, prompt: 'Executive summary first', depth: 'overview', tone: 'executive', focus_areas: ['pricing', 'churn'] };
    const res = await post(body);
    expect(res.status).toBe(200);
    const [name, args, context] = mockExecute.mock.calls[0];
    expect(name).toBe('perform_deep_research');
    expect(args).toStrictEqual(body);
    expect(Object.keys(context).sort()).toEqual(['deepResearchRun', 'userId']);
    expect(context.userId).toBe('caller-1');
    expect(context.deepResearchRun.includeReport).toBe(true);
    expect(context.deepResearchRun.deadlineAt).toBeGreaterThanOrEqual(before + RESEARCH_REPORT_BUDGET_MS);
    expect(context.deepResearchRun.deadlineAt).toBeLessThanOrEqual(Date.now() + RESEARCH_REPORT_BUDGET_MS);
  });

  it('keeps the deadline at 7.5 minutes: inside the 600 s cut with room for the tool\'s wait', () => {
    expect(RESEARCH_REPORT_BUDGET_MS).toBe(450_000);
  });

  it('answers from fixed fields only', async () => {
    mockExecute.mockResolvedValue(OK_RESULT);
    const res = await post(VALID);
    expect(res.body).toStrictEqual({
      success: true, research_url: URL, title: 'Automation 2026', research_depth: 'detailed', word_count: 2100, report: '# Automation 2026\n\nBody.',
    });
  });

  it('cuts a huge report with a marker, and drops a depth outside the offered ones', async () => {
    mockExecute.mockResolvedValue({ ...OK_RESULT, data: { ...OK_RESULT.data, research_depth: 'comprehensive', report_markdown: 'x'.repeat(MAX_REPORT_CHARS + 10) } });
    const res = await post(VALID);
    expect(res.body.report.length).toBeLessThan(MAX_REPORT_CHARS + 60);
    expect(res.body.report).toMatch(/cut at 50000 characters\]$/);
    expect(res.body.research_depth).toBeNull();
  });

  it('answers running out of time with its fixed text (HTTP 200, success false)', async () => {
    mockExecute.mockResolvedValue({ success: false, out_of_time: true, message: 'raw sk-123', error: 'raw sk-123' });
    const res = await post(VALID);
    expect(res.status).toBe(200);
    expect(res.body).toStrictEqual({ success: false, message: OUT_OF_TIME_TEXT });
  });

  it.each([
    [{ success: false, message: 'Deep research failed: upstream sk-123', error: 'upstream sk-123' }],
    [{ success: true, data: { research_url: 'javascript:alert(1)', report_markdown: 'x' } }],
    [{ success: true }],
    [null],
    [['not', 'an', 'object']],
  ])('answers %j with a fixed 500 text and no raw detail', async (result) => {
    mockExecute.mockResolvedValue(result);
    const res = await post(VALID);
    expect(res.status).toBe(500);
    expect(res.body).toStrictEqual({ message: 'The research could not be completed. Try again later.' });
  });

  it('refuses a sandbox workspace (403) and hides a thrown error behind a fixed text (500)', async () => {
    mockExecute.mockRejectedValueOnce(new EvaluationDenied());
    const denied = await post(VALID);
    expect(denied.status).toBe(403);
    expect(denied.body.message).toBe('This tool is not available in this sandbox workspace');
    mockExecute.mockRejectedValueOnce(new Error('dynamo exploded with secret sk-123'));
    const res = await post(VALID);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/sk-123|exploded/);
  });

  it('refuses a request with no user (401)', async () => {
    const bare = express();
    bare.use(express.json());
    const r = Router();
    registerResearchReportRoutes(r);
    bare.use('/api/emma', r);
    const res = await request(bare).post('/api/emma/research-report').send(VALID);
    expect(res.status).toBe(401);
    expect(mockExecute).not.toHaveBeenCalled();
  });
});
