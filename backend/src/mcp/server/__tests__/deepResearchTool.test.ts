/**
 * ENG-2840 (W2-11a): the MCP tool `perform_deep_research` (deepResearchTool.ts). What it sends to its route, what is refused before
 * anything is called, the wait, the fixed-field answer, error handling and the per-caller guard. No network: the self-call is a double;
 * the route has its own tests (src/__tests__/emmaResearchReportRoutes.test.ts).
 */
jest.mock('../httpClient', () => ({ mcpFetch: jest.fn() }));

import { mcpFetch } from '../httpClient';
import { mcpToolRegistry } from '../registry';
import { DEEP_RESEARCH_GUARD, DEEP_RESEARCH_TIMEOUT_MS } from '../deepResearchTool';
import { RESEARCH_REPORT_BUDGET_MS } from '../../../routes/emmaResearchReportRoutes';

const mockFetch = mcpFetch as jest.Mock;
const ctxFor = (userId: string) => ({ userId, sessionId: 'sess-1', apiKeyId: 'key-1', externalMcp: true, authMethod: 'api_key' });
const call = (args: unknown, userId = 'user-1') => (mcpToolRegistry.getTool('perform_deep_research') as any).execute(args, ctxFor(userId));
const parse = (r: any) => JSON.parse(r.content[0].text);
const VALID = { topic: 'B2B marketing automation in 2026' };
const URL = 'https://agentweb-user-files.s3.amazonaws.com/users/user-1/files/research.md';
const ROUTE_OK = { success: true, research_url: URL, title: 'Automation', research_depth: 'overview', word_count: 1000, report: '# Automation', extra: 'never leaves' };

beforeEach(() => {
  mockFetch.mockReset();
  DEEP_RESEARCH_GUARD.reset();
});

it('is registered for user accounts, not read-only, and says it spends, saves a public-by-URL file and returns third-party text', () => {
  const tool = mcpToolRegistry.getTool('perform_deep_research') as any;
  expect(tool.requiresUserAccount).toBe(true);
  expect(tool.readOnly).toBeUndefined();
  expect(tool.definition.description).toMatch(/anyone holding research_url can open it/);
  expect(tool.definition.description).toMatch(/monthly usage/);
  expect(tool.definition.description).toMatch(/other people's words/);
  expect(tool.definition.description).toMatch(/6 an hour/);
  expect(tool.definition.description).toMatch(/Any other argument is refused by name/);
  expect(tool.definition.inputSchema.properties.depth.enum).toEqual(['overview', 'detailed']);
  expect(tool.definition.inputSchema.properties.tone.enum).toEqual(['professional', 'casual', 'technical', 'executive']);
});

it('waits just past the route\'s own deadline and under the 600 s cut', () => {
  expect(DEEP_RESEARCH_TIMEOUT_MS).toBeGreaterThan(RESEARCH_REPORT_BUDGET_MS);
  expect(DEEP_RESEARCH_TIMEOUT_MS).toBe(510_000);
  expect(DEEP_RESEARCH_TIMEOUT_MS).toBeLessThan(570_000);
  expect(DEEP_RESEARCH_GUARD.processMax).toBe(4);
  expect(DEEP_RESEARCH_GUARD.perHour).toBe(6);
});

it('sends the checked arguments to its route as the caller, with its wait, and answers fixed fields', async () => {
  mockFetch.mockResolvedValue(ROUTE_OK);
  const args = { ...VALID, depth: 'overview', tone: 'casual', focus_areas: ['pricing'], prompt: 'Short' };
  const r = await call(args);
  expect(mockFetch).toHaveBeenCalledWith(expect.objectContaining({
    method: 'POST', path: '/api/emma/research-report', body: args, timeoutMs: DEEP_RESEARCH_TIMEOUT_MS,
  }));
  expect(mockFetch.mock.calls[0][0].context).toMatchObject({ userId: 'user-1' });
  expect(parse(r)).toStrictEqual({ research_url: URL, title: 'Automation', research_depth: 'overview', word_count: 1000, report: '# Automation' });
});

it.each([
  [{ ...VALID, userId: 'victim' }, /is not an input/],
  [{ ...VALID, session_id: 's' }, /is not an input/],
  [{ ...VALID, llm_model: 'x' }, /is not an input/],
  [{}, /topic is required/],
  [undefined, /topic is required/],
  [{ ...VALID, depth: 'comprehensive' }, /depth must be/],
  [{ ...VALID, tone: 'snarky' }, /tone must be one of/],
  [{ ...VALID, focus_areas: Array.from({ length: 11 }, () => 'a') }, /at most 10/],
  [{ topic: 'x'.repeat(501) }, /at most 500/],
])('refuses %j before calling anything', async (args, message) => {
  await expect(call(args)).rejects.toThrow(message);
  await expect(call(args)).rejects.toThrow(/Nothing was changed/);
  expect(mockFetch).not.toHaveBeenCalled();
});

it('turns the route\'s out-of-time answer into an error with the route\'s words', async () => {
  mockFetch.mockResolvedValue({ success: false, message: 'The research did not finish within its time limit (about 7 minutes), so no report is returned.' });
  await expect(call(VALID)).rejects.toThrow('perform_deep_research: The research did not finish within its time limit (about 7 minutes), so no report is returned.');
});

it('passes a 4xx through, and gives a 5xx or no answer a fixed text without the raw error', async () => {
  mockFetch.mockRejectedValueOnce(new Error('API error (403): This tool is not available in this sandbox workspace'));
  await expect(call(VALID)).rejects.toThrow('API error (403): This tool is not available in this sandbox workspace');
  mockFetch.mockRejectedValueOnce(new Error('API error (500): upstream sk-123'));
  const fiveHundred = call(VALID);
  await expect(fiveHundred).rejects.toThrow(/HTTP 500\)\. A report file may or may not have been saved/);
  await expect(fiveHundred).rejects.not.toThrow(/sk-123/);
  mockFetch.mockRejectedValueOnce(new Error('The operation was aborted'));
  await expect(call(VALID)).rejects.toThrow(/could not be reached or did not answer in time/);
});

it('allows one call at a time per caller and frees the slot afterwards', async () => {
  let release: (v: unknown) => void = () => undefined;
  mockFetch.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
  const first = call(VALID, 'user-9');
  await expect(call(VALID, 'user-9')).rejects.toThrow(/another call of yours to this tool is still running/);
  release(ROUTE_OK);
  await first;
  mockFetch.mockResolvedValueOnce(ROUTE_OK);
  await expect(call(VALID, 'user-9')).resolves.toBeDefined();
});

it('allows 6 calls an hour per caller', async () => {
  mockFetch.mockResolvedValue(ROUTE_OK);
  for (let i = 0; i < 6; i++) await call(VALID, 'user-7');
  await expect(call(VALID, 'user-7')).rejects.toThrow(/6 calls to this tool in the last hour/);
  expect(mockFetch).toHaveBeenCalledTimes(6);
});
