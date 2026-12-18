/**
 * ENG-2840 (W2-11a): `POST /api/emma/crm-analysis` (routes/emmaCrmAnalysisRoutes.ts). The body is checked by name and value; access is
 * checked first (a list the caller cannot read answers exactly like a missing one); the shared analysis (services/crmAnalysis.ts, its own
 * tests in crmAnalysis.test.ts) runs as `req.user.userId` only, with this route's limits (the lead and event caps, and one deadline 8
 * minutes after the request started); the answer is built from fixed fields and Emma's raw error never leaves.
 */
import express, { Router } from 'express';
import request from 'supertest';

const mockGetList = jest.fn();
jest.mock('../services/db', () => ({ crmDb: { getLeadListById: (...a: unknown[]) => mockGetList(...a) } }));
const mockCanAccess = jest.fn();
jest.mock('../services/crmAccessControl', () => ({ canAccessCrmList: (...a: unknown[]) => mockCanAccess(...a) }));
const mockRun = jest.fn();
jest.mock('../services/crmAnalysis', () => ({
  ...jest.requireActual('../services/crmAnalysis'),
  runCrmAnalysis: (...a: unknown[]) => mockRun(...a),
}));
const mockEnforce = jest.fn();
jest.mock('../services/evaluationPolicy', () => ({
  ...jest.requireActual('../services/evaluationPolicy'),
  enforceEvaluationTool: (...a: unknown[]) => mockEnforce(...a),
}));

import { registerCrmAnalysisRoutes, checkCrmAnalysisArgs, CRM_ANALYSIS_DEADLINE_MS, MAX_ANALYSIS_CHARS } from '../routes/emmaCrmAnalysisRoutes';
import { EvaluationDenied } from '../services/evaluationPolicy';

let currentUser = 'caller-1';
const router = Router();
router.use((req: any, _res: any, next: any) => {
  req.user = { userId: currentUser, email: `${currentUser}@example.com`, isAdmin: true };
  req.delegateInfo = { adminUserId: 'admin-9', isDelegated: true };
  next();
});
registerCrmAnalysisRoutes(router);
const app = express();
app.use(express.json());
app.use('/api/emma', router);
const post = (body: unknown) => request(app).post('/api/emma/crm-analysis').send(body as any);
const TIMED_OUT_TEXT = 'The analysis did not finish in time. Ask for something narrower, or use a shorter time_range_days.';

const VALID = { list_id: 'list-1', instruction: 'Open, click and bounce rate by week' };
const OK_RESULT = {
  success: true,
  message: 'Data analysis completed successfully',
  analysis: '**Analysis:** open rate 41%',
  codeExecuted: true,
  formattedContent: 'should never leave',
  fileUrls: ['https://bucket.example/users/caller-1/weekly.csv'],
  error: 'should never leave',
};

beforeEach(() => {
  currentUser = 'caller-1';
  mockGetList.mockReset().mockResolvedValue({ listId: 'list-1', userId: 'caller-1', name: 'Q4 leads' });
  mockCanAccess.mockReset().mockResolvedValue(true);
  mockRun.mockReset().mockResolvedValue({ kind: 'analysed', result: OK_RESULT });
  mockEnforce.mockReset().mockResolvedValue(undefined);
});

describe('arguments', () => {
  it.each([
    [{ ...VALID, userId: 'victim' }, /not accepted/],
    [{ ...VALID, file_urls: [] }, /not accepted/],
    [{ ...VALID, list_id: '' }, /list_id is required/],
    [{ ...VALID, list_id: ' list-1' }, /list_id is not a valid id/],
    [{ ...VALID, list_id: 'x'.repeat(201) }, /list_id is not a valid id/],
    [{ ...VALID, instruction: '   ' }, /instruction is required/],
    [{ ...VALID, instruction: 'x'.repeat(2001) }, /at most 2000/],
    [{ ...VALID, instruction: `hi${String.fromCharCode(0)}there` }, /control or invisible/],
    [{ ...VALID, instruction: `hi${String.fromCharCode(0x202e)}there` }, /control or invisible/],
    [{ ...VALID, time_range_days: 0 }, /time_range_days must be a whole number of days from 1 to 365/],
    [{ ...VALID, time_range_days: 366 }, /time_range_days/],
    [{ ...VALID, time_range_days: 7.5 }, /time_range_days/],
    [{ ...VALID, time_range_days: 'x' }, /time_range_days/],
    [{ ...VALID, time_range_days: '30' }, /time_range_days/],
  ])('refuses %j with 400 and reads nothing', async (body, message) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(message);
    expect(mockGetList).not.toHaveBeenCalled();
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('keeps line breaks and tabs in an instruction, and accepts 1 and 365 days', () => {
    expect(checkCrmAnalysisArgs({ ...VALID, instruction: 'Line one\n\tLine two' }).ok).toBe(true);
    expect(checkCrmAnalysisArgs({ ...VALID, time_range_days: 1 })).toStrictEqual({ ok: true, args: { ...VALID, time_range_days: 1 } });
    expect(checkCrmAnalysisArgs({ ...VALID, time_range_days: 365 }).ok).toBe(true);
    expect(checkCrmAnalysisArgs({ ...VALID, time_range_days: null })).toStrictEqual({ ok: true, args: VALID });
  });
});

describe('access, before anything runs', () => {
  it('answers another tenant\'s list exactly like a missing one (404)', async () => {
    mockGetList.mockResolvedValue({ listId: 'list-1', userId: 'tenant-b', name: 'Theirs' });
    mockCanAccess.mockResolvedValue(false);
    const foreign = await post(VALID);
    mockGetList.mockResolvedValue(null);
    const missing = await post(VALID);
    expect(foreign.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(foreign.body).toEqual(missing.body);
    expect(foreign.body).toStrictEqual({ message: 'Lead list not found' });
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('checks access as req.user.userId', async () => {
    await post(VALID);
    expect(mockCanAccess).toHaveBeenCalledWith('caller-1', expect.objectContaining({ listId: 'list-1' }));
  });

  it('answers a failed list read as a failure (500), not as a missing list', async () => {
    mockGetList.mockRejectedValue(new Error('DynamoDB throttled'));
    const res = await post(VALID);
    expect(res.status).toBe(500);
    expect(res.body.message).toBe('The analysis could not be run. Try again later.');
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('refuses a sandbox workspace (403) before reading the list', async () => {
    mockEnforce.mockRejectedValue(new EvaluationDenied());
    const res = await post(VALID);
    expect(res.status).toBe(403);
    expect(mockEnforce).toHaveBeenCalledWith('caller-1', 'analyze_crm_data');
    expect(mockGetList).not.toHaveBeenCalled();
  });
});

describe('running the analysis', () => {
  it('runs as { userId } of the caller only, with the checked arguments, the caps and a deadline 8 minutes after the request started', async () => {
    const before = Date.now();
    const res = await post({ ...VALID, time_range_days: 30 });
    const after = Date.now();
    expect(res.status).toBe(200);
    expect(mockRun).toHaveBeenCalledTimes(1);
    expect(mockRun.mock.calls[0][0]).toStrictEqual({
      userId: 'caller-1',
      list: { listId: 'list-1', name: 'Q4 leads' },
      instruction: VALID.instruction,
      timeRangeDays: 30,
      limits: { maxLeads: 5000, maxEvents: 50_000, deadlineAt: expect.any(Number) },
    });
    const { deadlineAt } = mockRun.mock.calls[0][0].limits;
    expect(deadlineAt).toBeGreaterThanOrEqual(before + CRM_ANALYSIS_DEADLINE_MS);
    expect(deadlineAt).toBeLessThanOrEqual(after + CRM_ANALYSIS_DEADLINE_MS);
    expect(CRM_ANALYSIS_DEADLINE_MS).toBe(8 * 60_000);
  });

  it('counts the deadline from the start of the request, so the time the checks and the list read take comes out of it', async () => {
    const SLOW_READ_MS = 250;
    mockGetList.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ listId: 'list-1', userId: 'caller-1', name: 'Q4 leads' }), SLOW_READ_MS)));
    const before = Date.now();
    await post(VALID);
    const after = Date.now();
    expect(after - before).toBeGreaterThanOrEqual(SLOW_READ_MS - 5);
    const { deadlineAt } = mockRun.mock.calls[0][0].limits;
    expect(deadlineAt).toBeGreaterThanOrEqual(before + CRM_ANALYSIS_DEADLINE_MS);
    // Set before the slow read: counted from after it, it would be at least SLOW_READ_MS later.
    expect(deadlineAt).toBeLessThan(before + CRM_ANALYSIS_DEADLINE_MS + SLOW_READ_MS - 50);
  });

  it('never runs as another tenant: two callers run as themselves', async () => {
    currentUser = 'tenant-a';
    await post(VALID);
    currentUser = 'tenant-b';
    await post(VALID);
    expect(mockRun.mock.calls.map((c) => c[0].userId)).toStrictEqual(['tenant-a', 'tenant-b']);
  });

  it('answers from fixed fields only', async () => {
    const res = await post(VALID);
    expect(res.body).toStrictEqual({
      success: true,
      analysis: '**Analysis:** open rate 41%',
      codeExecuted: true,
      fileUrls: ['https://bucket.example/users/caller-1/weekly.csv'],
    });
  });

  it('cuts a huge analysis and keeps at most 20 links', async () => {
    const links = Array.from({ length: 30 }, (_, i) => `https://bucket.example/f${i}.csv`);
    mockRun.mockResolvedValue({ kind: 'analysed', result: { success: true, analysis: 'x'.repeat(MAX_ANALYSIS_CHARS + 10), codeExecuted: true, fileUrls: links } });
    const res = await post(VALID);
    expect(res.body.analysis).toMatch(/cut at 50000 characters/);
    expect(res.body.fileUrls).toHaveLength(20);
    expect(JSON.stringify(res.body).length).toBeLessThan(60_000);
  });

  it.each([
    [{ kind: 'busy' }, 429, 'An analysis of yours is still running. Try again when it finishes.'],
    [{ kind: 'too_many_leads' }, 400, 'This list has more than 5,000 leads, the most that can be analysed at once'],
    [{ kind: 'upload_failed' }, 500, 'The analysis could not be run. Try again later.'],
  ])('maps %j to %i', async (outcome, status, message) => {
    mockRun.mockResolvedValue(outcome);
    const res = await post(VALID);
    expect(res.status).toBe(status);
    expect(res.body).toStrictEqual({ message });
  });

  it('answers out_of_time (the reads reached the deadline, or too little time was left for the model) with 200 and the fixed text', async () => {
    mockRun.mockResolvedValue({ kind: 'out_of_time' });
    const res = await post(VALID);
    expect(res.status).toBe(200);
    expect(res.body).toStrictEqual({ success: false, message: TIMED_OUT_TEXT });
  });

  it('answers Emma\'s timeout with exactly the same body as out_of_time', async () => {
    mockRun.mockResolvedValue({ kind: 'out_of_time' });
    const outOfTime = await post(VALID);
    mockRun.mockResolvedValue({ kind: 'analysed', result: { success: false, errorClass: 'timeout', message: 'Gemini timed out after 480000 ms' } });
    const timeout = await post(VALID);
    expect(timeout.status).toBe(200);
    expect(timeout.body).toStrictEqual(outOfTime.body);
  });

  it.each([
    ['timeout', 200, /^The analysis did not finish in time\. Ask for something narrower, or use a shorter time_range_days\.$/],
    ['empty_result', 200, /without a usable result/],
    ['invalid_output', 200, /without a usable result/],
    ['upstream_5xx', 500, /could not be run/],
    ['invalid_args', 500, /could not be run/],
  ])('maps Emma\'s %s failure to a fixed answer (%i) without her raw error', async (errorClass, status, text) => {
    mockRun.mockResolvedValue({ kind: 'analysed', result: { success: false, errorClass, message: 'raw Gemini detail https://bucket/x', error: 'sk-123' } });
    const res = await post(VALID);
    expect(res.status).toBe(status);
    expect(res.body.message).toMatch(text);
    if (status === 200) expect(res.body.success).toBe(false);
    expect(JSON.stringify(res.body)).not.toMatch(/raw Gemini|sk-123|bucket/);
  });

  it('hides a thrown failure behind a fixed text (500)', async () => {
    mockRun.mockRejectedValue(new Error('AW-EmailEvents throttled with secret'));
    const res = await post(VALID);
    expect(res.status).toBe(500);
    expect(res.body).toStrictEqual({ message: 'The analysis could not be run. Try again later.' });
  });
});
