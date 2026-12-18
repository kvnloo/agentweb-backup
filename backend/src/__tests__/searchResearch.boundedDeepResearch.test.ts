/**
 * ENG-2840 (W2-11a): `performDeepResearchTool` (emma/impl/searchResearch.ts) with a run (the MCP research-report route) and without one
 * (Emma), and how Emma's registered tool forwards it. Without a run Emma's call is exactly as before: the service gets one argument and
 * the answer keeps its shape and texts. With one, the service gets the deadline minus the upload's slice, the report comes back, every
 * failure is a fixed text, and the answer comes by the deadline even if the upload hangs.
 */
const mockIsAvailable = jest.fn();
const mockPerform = jest.fn();
jest.mock('../services/deepResearchService', () => ({
  deepResearchService: {
    isAvailable: (...a: unknown[]) => mockIsAvailable(...a),
    performDeepResearch: (...a: unknown[]) => mockPerform(...a),
  },
}));
const mockUpload = jest.fn();
jest.mock('../utils/s3Utils', () => ({
  uploadFileToS3: (...a: unknown[]) => mockUpload(...a),
  getS3ObjectAsString: jest.fn(),
}));

import { performDeepResearchTool, DEEP_RESEARCH_RUN_OUT_OF_TIME } from '../emma/impl/searchResearch';

const T0 = Date.parse('2026-12-01T10:00:00Z');
const URL = 'https://agentweb-user-files.s3.amazonaws.com/users/u1/files/research.md';
const MARKDOWN = '# Market map\n\nOne two three four five.';
const OK = { success: true, markdownContent: MARKDOWN, title: 'Market map', researchSummary: 'Summary' };

beforeEach(() => {
  jest.useFakeTimers({ now: T0 });
  mockIsAvailable.mockReset().mockResolvedValue(true);
  mockPerform.mockReset().mockResolvedValue(OK);
  mockUpload.mockReset().mockResolvedValue({ success: true, url: URL });
});
afterEach(() => jest.useRealTimers());

describe('without a run (Emma): unchanged', () => {
  it('calls the service with exactly one argument and answers the same shape, with no report', async () => {
    const result = await performDeepResearchTool('AI market', 'Be brief', 'technical', 'overview', ['pricing'], 'u1');
    expect(mockPerform.mock.calls[0]).toStrictEqual([{ topic: 'AI market', prompt: 'Be brief', tone: 'technical', depth: 'overview', focus_areas: ['pricing'], userId: 'u1' }]);
    expect(result).toStrictEqual({
      success: true,
      message: 'Deep research completed successfully. Generated 8 words of content and saved to S3.',
      data: { research_url: URL, title: 'Market map', summary: 'Summary', word_count: 8, research_depth: 'overview', topic: 'AI market' },
    });
  });

  it('still passes the service\'s own error text and uploads with no user under "anonymous", as before', async () => {
    mockPerform.mockResolvedValueOnce({ success: false, error: 'Deep research failed: raw provider text' });
    expect(await performDeepResearchTool('A')).toStrictEqual({
      success: false, message: 'Deep research failed: raw provider text', error: 'Deep research failed: raw provider text',
    });
    await performDeepResearchTool('A');
    expect(mockUpload.mock.calls[0][2]).toBe('anonymous');
  });
});

describe('with a run', () => {
  const run = { deadlineAt: T0 + 450_000, includeReport: true };

  it('gives the service the deadline minus the upload\'s slice and hands the report back', async () => {
    const result = await performDeepResearchTool('AI market', undefined, 'professional', 'detailed', undefined, 'u1', run);
    expect(mockPerform.mock.calls[0]).toStrictEqual([
      { topic: 'AI market', prompt: undefined, tone: 'professional', depth: 'detailed', focus_areas: undefined, userId: 'u1' },
      { deadlineAt: T0 + 420_000 },
    ]);
    expect(mockUpload).toHaveBeenCalledWith(MARKDOWN, expect.stringMatching(/^research-ai-market-\d+\.md$/), 'u1', 'text/markdown');
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ research_url: URL, title: 'Market map', word_count: 8, research_depth: 'detailed', report_markdown: MARKDOWN });
  });

  it('reports the depth the cheaper retry delivered, and leaves the report out unless asked', async () => {
    mockPerform.mockResolvedValueOnce({ ...OK, degradedFrom: 'detailed', actualDepth: 'overview' });
    const result = await performDeepResearchTool('A', undefined, 'professional', 'detailed', undefined, 'u1', { deadlineAt: T0 + 450_000 });
    expect(result.data.research_depth).toBe('overview');
    expect(result.data).not.toHaveProperty('report_markdown');
  });

  it('marks running out of time, with a fixed text', async () => {
    mockPerform.mockResolvedValueOnce({ success: false, error: 'Deep research did not finish within its time limit.', outOfTime: true });
    const result = await performDeepResearchTool('A', undefined, 'professional', 'detailed', undefined, 'u1', run);
    expect(result).toStrictEqual({ success: false, message: DEEP_RESEARCH_RUN_OUT_OF_TIME, error: DEEP_RESEARCH_RUN_OUT_OF_TIME, out_of_time: true });
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it.each([
    ['a service failure', () => mockPerform.mockResolvedValueOnce({ success: false, error: 'Deep research failed: sk-123 raw' })],
    ['a thrown error', () => mockPerform.mockRejectedValueOnce(new Error('dynamo sk-123 raw'))],
    ['an upload failure', () => mockUpload.mockResolvedValueOnce({ success: false, error: 'AccessDenied sk-123 raw' })],
    ['an unavailable service', () => mockIsAvailable.mockResolvedValueOnce(false)],
  ])('answers %s with a fixed text, never the raw one', async (_label, arrange) => {
    arrange();
    const result = await performDeepResearchTool('A', undefined, 'professional', 'detailed', undefined, 'u1', run);
    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty('out_of_time');
    expect(JSON.stringify(result)).not.toMatch(/sk-123|raw/);
  });

  it('refuses a run with no user or no usable deadline before calling anything (never stored under "anonymous")', async () => {
    for (const [userId, r] of [[undefined, run], ['', run], ['u1', { deadlineAt: Number.NaN }], ['u1', { deadlineAt: 'soon' }], ['u1', null]] as const) {
      const result = await performDeepResearchTool('A', undefined, 'professional', 'detailed', undefined, userId as any, r as any);
      expect(result).toMatchObject({ success: false, message: 'Deep research failed.' });
    }
    expect(mockPerform).not.toHaveBeenCalled();
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('answers by the deadline even when the upload hangs', async () => {
    mockUpload.mockImplementationOnce(() => new Promise(() => undefined));
    const pending = performDeepResearchTool('A', undefined, 'professional', 'detailed', undefined, 'u1', run);
    let settled: any;
    void pending.then((r) => { settled = r; });
    await jest.advanceTimersByTimeAsync(450_000 - 1);
    expect(settled).toBeUndefined();
    await jest.advanceTimersByTimeAsync(1);
    expect(settled).toMatchObject({ success: false, out_of_time: true });
  });
});
