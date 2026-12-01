/**
 * ENG-2840 (W2-11a): `DeepResearchService.performDeepResearch` with a deadline (the MCP research-report route), and without one (Emma).
 * Without a deadline nothing changes: the same timeouts, the same retry, the provider's own error text. With one, both attempts end by
 * the deadline, no retry starts without enough time, and running out answers a fixed refusal, never a provider's raw error. Fake timers
 * drive the clock; the gateway is a double.
 */
const mockCallLLM = jest.fn();
jest.mock('../services/agentModeService', () => ({
  agentModeService: {
    callLLM: (...args: any[]) => mockCallLLM(...args),
    getOpenRouterClient: jest.fn().mockResolvedValue({}),
  },
}));

import { DeepResearchService, DEEP_RESEARCH_OUT_OF_TIME, DEEP_RESEARCH_FAILED } from '../services/deepResearchService';

const MIN = 60_000;
const T0 = Date.parse('2026-12-01T10:00:00Z');
const REPORT = { choices: [{ message: { content: '# Report\n\nBody with sources.' } }] };
const timeoutError = () => Object.assign(new Error('Request timed out'), { name: 'TimeoutError' });
const timeouts = () => mockCallLLM.mock.calls.map((c) => c[2].timeoutMs);
const depths = () => mockCallLLM.mock.calls.map((c) => (c[1][0].content as string).match(/(800-1200|at least 2000|at least 4000)/)?.[1]);
/** The gateway "runs" for `ms` of the fake clock, then fails or answers. */
const takes = (ms: number, outcome: () => Promise<unknown>) => async () => {
  jest.setSystemTime(Date.now() + ms);
  return outcome();
};

let service: DeepResearchService;
beforeEach(() => {
  jest.useFakeTimers({ now: T0 });
  mockCallLLM.mockReset();
  service = new DeepResearchService();
});
afterEach(() => jest.useRealTimers());

describe('without a deadline (Emma): unchanged', () => {
  it('keeps the 7 + 2 minute split, the depth retry and the provider error text', async () => {
    mockCallLLM.mockRejectedValueOnce(timeoutError()).mockRejectedValueOnce(new Error('upstream exploded sk-123'));
    const result = await service.performDeepResearch({ topic: 'A', depth: 'detailed', userId: 'u1' });
    expect(timeouts()).toEqual([7 * MIN, 2 * MIN]);
    expect(depths()).toEqual(['at least 2000', '800-1200']);
    expect(result).toStrictEqual({ success: false, error: 'Deep research failed: Request timed out' });
  });

  it('gives a depth with nothing cheaper the whole 9 minutes, and passes a raw error on as before', async () => {
    mockCallLLM.mockRejectedValueOnce(new Error('upstream exploded'));
    const result = await service.performDeepResearch({ topic: 'A', depth: 'overview' });
    expect(timeouts()).toEqual([9 * MIN]);
    expect(result).toStrictEqual({ success: false, error: 'Deep research failed: upstream exploded' });
    expect(result).not.toHaveProperty('outOfTime');
  });
});

describe('with a deadline', () => {
  it('splits 7 minutes of a detailed run into 5 + 2 and reports the depth delivered by the retry', async () => {
    mockCallLLM.mockImplementationOnce(takes(5 * MIN, () => Promise.reject(timeoutError()))).mockResolvedValueOnce(REPORT);
    const result = await service.performDeepResearch({ topic: 'A', depth: 'detailed', userId: 'u1' }, { deadlineAt: T0 + 7 * MIN });
    expect(timeouts()).toEqual([5 * MIN, 2 * MIN]);
    expect(depths()).toEqual(['at least 2000', '800-1200']);
    expect(result).toMatchObject({ success: true, degradedFrom: 'detailed', actualDepth: 'overview', markdownContent: '# Report\n\nBody with sources.' });
    expect(mockCallLLM.mock.calls[0][2].usageContext).toEqual({ userId: 'u1', feature: 'content_gen' });
  });

  it('gives an overview the whole time left, never more than its usual 9 minutes', async () => {
    mockCallLLM.mockResolvedValue(REPORT);
    await service.performDeepResearch({ topic: 'A', depth: 'overview' }, { deadlineAt: T0 + 7 * MIN });
    await service.performDeepResearch({ topic: 'A', depth: 'overview' }, { deadlineAt: T0 + 30 * MIN });
    expect(timeouts()).toEqual([7 * MIN, 9 * MIN]);
  });

  it('starts no retry when less than a minute is left, and answers the fixed out-of-time refusal', async () => {
    mockCallLLM.mockImplementationOnce(takes(6.5 * MIN, () => Promise.reject(timeoutError())));
    const result = await service.performDeepResearch({ topic: 'A', depth: 'detailed' }, { deadlineAt: T0 + 7 * MIN });
    expect(mockCallLLM).toHaveBeenCalledTimes(1);
    expect(result).toStrictEqual({ success: false, error: DEEP_RESEARCH_OUT_OF_TIME, outOfTime: true });
  });

  it('keeps no slice for a retry when the deadline is too close for one, and gives the first attempt what is left', async () => {
    mockCallLLM.mockResolvedValue(REPORT);
    await service.performDeepResearch({ topic: 'A', depth: 'detailed' }, { deadlineAt: T0 + 2.5 * MIN });
    expect(timeouts()).toEqual([2.5 * MIN]);
  });

  it('starts nothing when less than a minute is left, or the deadline is not a number', async () => {
    for (const deadlineAt of [T0 + 30_000, T0 - 1, Number.NaN, Infinity]) {
      expect(await service.performDeepResearch({ topic: 'A' }, { deadlineAt })).toStrictEqual({ success: false, error: DEEP_RESEARCH_OUT_OF_TIME, outOfTime: true });
    }
    expect(mockCallLLM).not.toHaveBeenCalled();
  });

  it('answers at the deadline even when the gateway is still running (its own retry could outlast its timeout)', async () => {
    mockCallLLM.mockImplementation(() => new Promise(() => undefined));
    const pending = service.performDeepResearch({ topic: 'A', depth: 'overview' }, { deadlineAt: T0 + 3 * MIN });
    let settled: unknown;
    void pending.then((r) => { settled = r; });
    await jest.advanceTimersByTimeAsync(3 * MIN - 1);
    expect(settled).toBeUndefined();
    await jest.advanceTimersByTimeAsync(1);
    expect(settled).toStrictEqual({ success: false, error: DEEP_RESEARCH_OUT_OF_TIME, outOfTime: true });
  });

  it('answers a deadline reached during the retry with the out-of-time refusal', async () => {
    mockCallLLM.mockImplementationOnce(takes(5 * MIN, () => Promise.reject(timeoutError()))).mockImplementationOnce(() => new Promise(() => undefined));
    const pending = service.performDeepResearch({ topic: 'A', depth: 'detailed' }, { deadlineAt: T0 + 7 * MIN });
    await jest.advanceTimersByTimeAsync(2 * MIN);
    await expect(pending).resolves.toStrictEqual({ success: false, error: DEEP_RESEARCH_OUT_OF_TIME, outOfTime: true });
    expect(mockCallLLM).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a provider error', () => Promise.reject(new Error('upstream exploded sk-123 at 10.0.0.1'))],
    ['an empty report', () => Promise.resolve({ choices: [{ message: { content: '' } }] })],
  ])('answers %s with the fixed failure text, never the raw one, and does not retry it', async (_label, outcome) => {
    mockCallLLM.mockImplementationOnce(outcome);
    const result = await service.performDeepResearch({ topic: 'A', depth: 'detailed' }, { deadlineAt: T0 + 7 * MIN });
    expect(result).toStrictEqual({ success: false, error: DEEP_RESEARCH_FAILED });
    expect(mockCallLLM).toHaveBeenCalledTimes(1);
  });

  it('answers a failed retry as out of time (the first attempt ran out), without its raw error', async () => {
    mockCallLLM.mockImplementationOnce(takes(5 * MIN, () => Promise.reject(timeoutError()))).mockRejectedValueOnce(new Error('raw retry detail'));
    const result = await service.performDeepResearch({ topic: 'A', depth: 'detailed' }, { deadlineAt: T0 + 7 * MIN });
    expect(result).toStrictEqual({ success: false, error: DEEP_RESEARCH_OUT_OF_TIME, outOfTime: true });
  });
});
