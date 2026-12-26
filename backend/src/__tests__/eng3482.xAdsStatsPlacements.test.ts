/**
 * ENG-3482 — x_ads_read GET_STATS reads every placement X reports on (ALL_ON_TWITTER, SPOTLIGHT, TREND)
 * and adds them, so delivery outside ALL_ON_TWITTER is not left out. X is faked at the HTTP boundary.
 */
import {
  executeXAdsRead, sumStatsPlacements, X_ADS_STATS_MAX_RANGE_DAYS, X_ADS_STATS_PLACEMENTS, X_ADS_SYNC_STATS_MAX_DAYS,
} from '../mcp/xAdsToolkitManifest';

const credentials = { consumerKey: 'ck', consumerSecret: 'cs', token: 't', tokenSecret: 'ts' };
const ok = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) });
/** The requests for numbers; the lookup of a campaign without numbers (ENG-3822) comes after them and is not one. */
const statsUrls = (fetchImpl: jest.Mock): string[] => fetchImpl.mock.calls.map(([u]) => String(u)).filter((u) => u.includes('/stats/'));
const row = (id: string, metrics: Record<string, unknown>) => ({ id, id_data: [{ metrics }] });

/** Answers each stats request from `byPlacement`, keyed on the request's placement. */
const xByPlacement = (byPlacement: Record<string, (url: URL) => unknown>) =>
  jest.fn(async (u: string) => {
    const url = new URL(u);
    return ok(byPlacement[url.searchParams.get('placement') ?? '']?.(url) ?? { data: [] });
  });

const stats = (fetchImpl: any, extra: Record<string, unknown> = {}): Promise<any> => executeXAdsRead(
  { action: 'GET_STATS', entity: 'CAMPAIGN', entity_ids: ['c1'], start_date: '2026-11-01', end_date: '2026-11-03', ...extra },
  { accountId: 'acc1', credentials, fetchImpl },
);

describe('ENG-3482 GET_STATS covers all three placements', () => {
  it('asks X once per placement for each window, one request at a time', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchImpl = jest.fn(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setImmediate(r));
      inFlight -= 1;
      return ok({ data: [] });
    });
    await stats(fetchImpl, { end_date: '2026-11-11' });
    const asked = statsUrls(fetchImpl).map((u) => { const s = new URL(u).searchParams; return [s.get('start_time'), s.get('placement')]; });
    expect(asked).toEqual([
      ['2026-11-01', 'ALL_ON_TWITTER'], ['2026-11-01', 'SPOTLIGHT'], ['2026-11-01', 'TREND'],
      ['2026-11-07', 'ALL_ON_TWITTER'], ['2026-11-07', 'SPOTLIGHT'], ['2026-11-07', 'TREND'],
    ]);
    expect(maxInFlight).toBe(1);
  });

  it('a campaign with numbers only under SPOTLIGHT does not come back as all null', async () => {
    const fetchImpl = xByPlacement({
      ALL_ON_TWITTER: () => ({ data: [row('c1', { impressions: null, billed_charge_local_micro: null })] }),
      SPOTLIGHT: () => ({ data: [row('c1', { impressions: [100, 50], billed_charge_local_micro: [2000000, null] })] }),
      TREND: () => ({ data: [row('c1', { impressions: null, billed_charge_local_micro: null })] }),
    });
    expect((await stats(fetchImpl)).data).toEqual([{ id: 'c1', metrics: { impressions: [100, 50], billed_charge_local_micro: [2000000, null] } }]);
    expect((await stats(fetchImpl, { granularity: 'TOTAL' })).data).toEqual([{ id: 'c1', metrics: { impressions: 150, billed_charge_local_micro: 2000000 } }]);
  });

  it('a campaign with numbers in two placements returns their sum, day by day', async () => {
    const fetchImpl = xByPlacement({
      ALL_ON_TWITTER: () => ({ data: [row('c1', { impressions: [10, null], clicks: [1, 2], likes: null })] }),
      TREND: () => ({ data: [row('c1', { impressions: [5, 7], clicks: null, likes: null })] }),
    });
    expect((await stats(fetchImpl)).data).toEqual([{ id: 'c1', metrics: { impressions: [15, 7], clicks: [1, 2], likes: [null, null] } }]);
    expect((await stats(fetchImpl, { granularity: 'TOTAL' })).data).toEqual([{ id: 'c1', metrics: { impressions: 22, clicks: 3, likes: null } }]);
  });

  it('keeps DAY series aligned across windows when a placement is silent in one of them', async () => {
    const fetchImpl = xByPlacement({
      ALL_ON_TWITTER: (url) => (url.searchParams.get('start_time') === '2026-11-01'
        ? { data: [row('c1', { impressions: [1, 1, 1, 1, 1, 1] })] }
        : { data: [row('c1', { impressions: null })] }),
      SPOTLIGHT: (url) => (url.searchParams.get('start_time') === '2026-11-07'
        ? { data: [row('c1', { impressions: [2, 2, 2, 2] })] }
        : { data: [row('c1', { impressions: null })] }),
    });
    const result = await stats(fetchImpl, { end_date: '2026-11-11' });
    expect(result.data).toEqual([{ id: 'c1', metrics: { impressions: [1, 1, 1, 1, 1, 1, 2, 2, 2, 2] } }]);
  });

  it('adds a conversion metric (an object of series) across placements and keeps it through the window merge (ENG-3483)', async () => {
    const fetchImpl = xByPlacement({
      ALL_ON_TWITTER: (url) => ({ data: [row('c1', { conversion_purchases: url.searchParams.get('start_time') === '2026-11-01'
        ? { metric: [1, 0, 2, 0, 0, 0], sale_amount: [100, null, 50, null, null, null] }
        : { metric: [3], sale_amount: null } })] }),
      SPOTLIGHT: (url) => ({ data: [row('c1', { conversion_purchases: url.searchParams.get('start_time') === '2026-11-01'
        ? { metric: [0, 4, 0, 0, 0, 1], sale_amount: null }
        : { metric: [1], sale_amount: [20] } })] }),
    });
    const args = { metric_groups: ['WEB_CONVERSION'], end_date: '2026-11-11' };
    expect((await stats(fetchImpl, args)).data).toEqual([{ id: 'c1', metrics: { conversion_purchases: {
      metric: [1, 4, 2, 0, 0, 1, 4, null, null, null], sale_amount: [100, null, 50, null, null, null, 20, null, null, null],
    } } }]);
    expect((await stats(fetchImpl, { ...args, granularity: 'TOTAL' })).data).toEqual([{ id: 'c1', metrics: { conversion_purchases: { metric: 12, sale_amount: 170 } } }]);
  });

  it('says in the result which placements the numbers cover', async () => {
    const result = await stats(xByPlacement({}));
    expect(result.placements).toEqual(['ALL_ON_TWITTER', 'SPOTLIGHT', 'TREND']);
    expect(X_ADS_STATS_PLACEMENTS).toEqual(['ALL_ON_TWITTER', 'SPOTLIGHT', 'TREND']);
  });

  it('fails the read when one placement fails, rather than return a partial total', async () => {
    const fetchImpl = jest.fn(async (u: string) => (new URL(u).searchParams.get('placement') === 'TREND'
      ? { status: 503, text: async () => JSON.stringify({ errors: [{ code: 'SERVICE_UNAVAILABLE', message: 'down' }] }) }
      : ok({ data: [row('c1', { impressions: [1, 1] })] })));
    await expect(stats(fetchImpl)).rejects.toThrow();
  });

  it('the longest allowed range with 20 ids stays inside X\'s 250 stats requests per 15 minutes', async () => {
    const fetchImpl = xByPlacement({});
    const result = await stats(fetchImpl, { entity_ids: Array.from({ length: 20 }, (_, i) => `c${i}`), start_date: '2026-01-01', end_date: '2026-04-01' });
    expect(result.windows).toBe(Math.ceil(X_ADS_STATS_MAX_RANGE_DAYS / X_ADS_SYNC_STATS_MAX_DAYS));
    expect(statsUrls(fetchImpl)).toHaveLength(45);
  });
});

describe('ENG-3482 sumStatsPlacements', () => {
  it('adds series by position; a null plus a number is the number; null everywhere stays null', () => {
    const summed = sumStatsPlacements([
      { data: [row('c1', { impressions: [1, null, null], likes: null })] },
      { data: [row('c1', { impressions: [2, 3, null], likes: null })] },
    ]);
    expect(summed).toEqual({ data: [row('c1', { impressions: [3, 3, null], likes: null })] });
  });

  it('adds nested metrics (X\'s conversion metrics are objects of series)', () => {
    const summed = sumStatsPlacements([
      { data: [row('c1', { conversion_purchases: { metric: [1, 0], sale_amount: null } })] },
      { data: [row('c1', { conversion_purchases: { metric: [2, 4], sale_amount: [10, null] } })] },
    ]);
    expect(summed.data[0].id_data[0].metrics).toEqual({ conversion_purchases: { metric: [3, 4], sale_amount: [10, null] } });
  });

  it('keeps an entity one placement returned and another did not, and skips malformed rows', () => {
    const summed = sumStatsPlacements([
      { data: [row('c1', { impressions: [1] })] },
      { data: [row('c2', { impressions: [4] }), { id: 7 }, null, { id: 'c3' }] },
      { data: [row('c1', { impressions: 'x' })] },
    ]);
    expect(summed).toEqual({ data: [row('c1', { impressions: [1] }), row('c2', { impressions: [4] }), row('c3', {})] });
  });

  it.each([[null], [{}], [{ data: 'nope' }]])('a placement answer without a list (%j) is a failed read, not a placement without numbers', (body) => {
    expect(() => sumStatsPlacements([{ data: [row('c1', { impressions: [1] })] }, body])).toThrow('the answer has no list');
  });
});
