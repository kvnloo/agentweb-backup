/**
 * ENG-3335 (child of ENG-2912) — Meta rate-limit header parsing and bounded backoff contract.
 * Complements metaToolkitBackoff.test.ts. Offline: global.fetch is mocked and sleep is injected.
 */
import { parseBusinessUseCaseUsage } from '../metaBusinessUsage';
import { fetchWithRetry } from '../metaApiFetch';
import { withMetaToolkitBackoff, toolkitMetaFetch, META_TOOLKIT_BUC_THRESHOLD_PCT, META_TOOLKIT_MAX_BACKOFF_MS } from '../metaToolkitBackoff';

const url = 'https://graph.facebook.com/v25.0/act_1/campaigns';
const header = (raw: string | null) => ({ headers: { get: (n: string) => (n === 'x-business-use-case-usage' ? raw : null) } });
const reply = (opts: { buc?: string | null; status?: number; data?: any; extra?: Record<string, string> }) => {
  const data = opts.data ?? { data: [{ id: '1' }] };
  return {
    ok: (opts.status ?? 200) < 400, status: opts.status ?? 200,
    headers: { get: (n: string) => (n.toLowerCase() === 'x-business-use-case-usage' ? opts.buc ?? null : opts.extra?.[n.toLowerCase()] ?? null) },
    json: async () => data, clone() { return this; },
  } as unknown as Response;
};
const buc = (pct: number, estimate?: unknown) =>
  JSON.stringify({ '1': [{ call_count: pct, total_cputime: 1, total_time: 1, ...(estimate === undefined ? {} : { estimated_time_to_regain_access: estimate }) }] });

describe('ENG-3335 X-Business-Use-Case-Usage parsing', () => {
  it('parses valid JSON and is inconclusive (undefined) for malformed, empty, missing or non-array headers', () => {
    expect(parseBusinessUseCaseUsage(header(buc(81, 4)))).toEqual({ callCountPct: 81, totalCpuTimePct: 1, totalTimePct: 1, estimatedMinutesToRegainAccess: 4 });
    for (const raw of [null, '', '{not json', '"string"', '{}', '{"1":{"call_count":99}}', 'null']) {
      expect(parseBusinessUseCaseUsage(header(raw))).toBeUndefined();
    }
  });

  it('clamps non-numeric and negative values to 0 instead of NaN', () => {
    const usage = parseBusinessUseCaseUsage(header(JSON.stringify({ '1': [{ call_count: 'x', total_cputime: -5, total_time: null, estimated_time_to_regain_access: 'soon' }] })));
    expect(usage).toEqual({ callCountPct: 0, totalCpuTimePct: 0, totalTimePct: 0, estimatedMinutesToRegainAccess: 0 });
  });

  it('ignores X-App-Usage on the toolkit path (only BUC is read)', () => {
    expect(parseBusinessUseCaseUsage({ headers: { get: (n: string) => (n === 'x-app-usage' ? '{"call_count":99}' : null) } })).toBeUndefined();
  });
});

describe('ENG-3335 bounded backoff', () => {
  const original = global.fetch;
  let mocked: jest.Mock;
  let sleep: jest.Mock;
  beforeEach(() => { mocked = jest.fn(); global.fetch = mocked; sleep = jest.fn().mockResolvedValue(undefined); });
  afterEach(() => { global.fetch = original; });
  const run = () => withMetaToolkitBackoff(false, sleep, async () => (await fetchWithRetry(url)).json());

  it('threshold: 80% passes through, 95% backs off', async () => {
    expect(META_TOOLKIT_BUC_THRESHOLD_PCT).toBeGreaterThan(80);
    expect(META_TOOLKIT_BUC_THRESHOLD_PCT).toBeLessThanOrEqual(95);
    mocked.mockResolvedValue(reply({ buc: buc(80, 1) }));
    expect(await run()).toEqual({ data: [{ id: '1' }] });
    expect(sleep).not.toHaveBeenCalled();
    mocked.mockReset().mockResolvedValueOnce(reply({ buc: buc(95, 1) })).mockResolvedValueOnce(reply({ buc: buc(1) }));
    expect(await run()).toEqual({ data: [{ id: '1' }] });
    expect(sleep).toHaveBeenCalledWith(60_000 > META_TOOLKIT_MAX_BACKOFF_MS ? META_TOOLKIT_MAX_BACKOFF_MS : 60_000);
  });

  it.each([
    ['huge estimate', 1e9],
    ['negative estimate', -10],
    ['non-numeric estimate', 'later'],
    ['no estimate', undefined],
  ])('never sleeps NaN or past the cap (%s)', async (_label, estimate) => {
    mocked.mockResolvedValueOnce(reply({ buc: buc(100, estimate) })).mockResolvedValueOnce(reply({ buc: buc(1) }));
    await run();
    expect(sleep).toHaveBeenCalledTimes(1);
    const ms = sleep.mock.calls[0][0];
    expect(Number.isFinite(ms)).toBe(true);
    expect(ms).toBeGreaterThanOrEqual(0);
    expect(ms).toBeLessThanOrEqual(META_TOOLKIT_MAX_BACKOFF_MS);
  });

  it('a 429 with an invalid Retry-After and no BUC header backs off a bounded, finite delay', async () => {
    mocked.mockResolvedValueOnce(reply({ status: 429, data: { error: { code: 4 } }, extra: { 'retry-after': 'abc' } }))
      .mockResolvedValueOnce(reply({}));
    expect(await run()).toEqual({ data: [{ id: '1' }] });
    const ms = sleep.mock.calls[0][0];
    expect(Number.isFinite(ms) && ms >= 0 && ms <= META_TOOLKIT_MAX_BACKOFF_MS).toBe(true);
  });

  it('exhausted retries resolve to a structured, non-throwing rate-limit payload', async () => {
    mocked.mockResolvedValue(reply({ buc: buc(100, 7) }));
    await expect(run()).resolves.toEqual({
      success: false, rate_limited: true, estimated_time_to_regain_access: 7, retryAfterSeconds: 420,
      message: expect.stringContaining('7 minute(s)'),
    });
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('Graph error codes alone (no header) also yield the structured payload when retries run out', async () => {
    mocked.mockResolvedValue(reply({ status: 400, data: { error: { code: 17, message: 'User request limit reached' } } }));
    await expect(run()).resolves.toMatchObject({ success: false, rate_limited: true, estimated_time_to_regain_access: 1, retryAfterSeconds: 60 });
  });
});

describe('ENG-3040 concurrent rate limits inside one call', () => {
  const original = global.fetch;
  afterEach(() => { global.fetch = original; });
  const u = (n: number) => `https://graph.facebook.com/v25.0/act_${n}?fields=id`;

  it('a second read limited while the first waits to retry keeps the call rate limited', async () => {
    let wake!: () => void;
    const sleep = jest.fn(() => new Promise<void>(resolve => { wake = resolve; }));
    let releaseSecond!: (r: Response) => void;
    const calls: string[] = [];
    const mocked = jest.fn((target: string): Promise<Response> => {
      calls.push(target);
      if (target === u(1)) return Promise.resolve(calls.filter(c => c === u(1)).length === 1 ? reply({ status: 429, data: {} }) : reply({}));
      return new Promise<Response>(resolve => { releaseSecond = resolve; });
    });
    global.fetch = mocked as any;
    const result = await withMetaToolkitBackoff(false, sleep, async () => {
      const first = toolkitMetaFetch(u(1)).then(r => r.json(), () => 'failed');
      const second = toolkitMetaFetch(u(2)).then(r => r.json(), () => 'failed');
      while (!sleep.mock.calls.length) await new Promise(resolve => setImmediate(resolve));
      releaseSecond(reply({ status: 429, data: {} }));   // limited while the first is still asleep
      expect(await second).toBe('failed');
      wake();
      return [await first, await second];
    });
    expect(result).toMatchObject({ success: false, rate_limited: true });
    expect(calls.filter(c => c === u(1))).toHaveLength(1);   // the retry was refused, not sent
  });

  it('one read limited, retried and cleared still returns the result', async () => {
    const sleep = jest.fn().mockResolvedValue(undefined);
    const mocked = jest.fn().mockResolvedValueOnce(reply({ status: 429, data: {} })).mockResolvedValue(reply({}));
    global.fetch = mocked as any;
    const result = await withMetaToolkitBackoff(false, sleep, async () => (await toolkitMetaFetch(u(1))).json());
    expect(result).toEqual({ data: [{ id: '1' }] });
    expect(mocked).toHaveBeenCalledTimes(2);
  });
});
