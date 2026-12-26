/** ENG-3737: by day, X stats have one entry per day of the range. X answers null for a 6-day part without delivery, and one null for it moved later days to an earlier date. */
import { executeXAdsRead } from '../mcp/xAdsToolkitManifest';

const nulls = (n: number) => Array(n).fill(null);
const part = (metrics: Record<string, unknown>, id = 'c1') => ({ id, id_data: [{ metrics }] });
/** GET_STATS from 1 December; `parts` is X's answer for each 6-day part of the range. ENG-3482 reads three placements a part: only the first has rows here. */
const stats = async (end_date: string, parts: unknown[][], granularity = 'DAY') => {
  const fetchImpl = jest.fn();
  for (const data of parts.flatMap((rows) => [rows, [], []])) fetchImpl.mockResolvedValueOnce({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ data }), json: async () => ({ data }) });
  // ENG-3822: a campaign without numbers is looked up afterwards; both are in the account.
  fetchImpl.mockResolvedValue({ status: 200, text: async () => JSON.stringify({ data: [{ id: 'c1' }, { id: 'c2' }] }) });
  const res: any = await executeXAdsRead(
    { action: 'GET_STATS', entity: 'CAMPAIGN', entity_ids: ['c1', 'c2'], start_date: '2026-12-01', end_date, granularity },
    { accountId: 'a1', credentials: { consumerKey: 'a', consumerSecret: 'b', token: 'c', tokenSecret: 'd' }, fetchImpl: fetchImpl as any },
  );
  expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes('/stats/'))).toHaveLength(parts.length * 3);
  return Object.fromEntries(res.data.map((row: any) => [row.id, row.metrics]));
};

describe('ENG-3737 X Ads stats by day', () => {
  it('keeps the days after a part without delivery on their own date', async () => {
    expect(await stats('2026-12-11', [[part({ impressions: null })], [part({ impressions: [5, 6, 7, 8] })]]))
      .toEqual({ c1: { impressions: [...nulls(6), 5, 6, 7, 8] } });
  });

  it('has one entry per day when no part has delivery', async () => {
    expect(await stats('2026-12-11', [[part({ impressions: null })], [part({ impressions: null })]])).toEqual({ c1: { impressions: nulls(10) } });
  });

  it('fills the days of a part that leaves out the campaign or the metric', async () => {
    expect(await stats('2026-12-15', [
      [part({ impressions: [1, 1, 1, 1, 1, 1] })],
      [part({ clicks: [2, 2, 2, 2, 2, 2] }), part({ impressions: [3, 3, 3, 3, 3, 3] }, 'c2')],
      [part({ impressions: [4, 4] })],
    ])).toEqual({
      c1: { impressions: [...Array(6).fill(1), ...nulls(6), 4, 4], clicks: [...nulls(6), ...Array(6).fill(2), ...nulls(2)] },
      c2: { impressions: [...nulls(6), ...Array(6).fill(3), ...nulls(2)] },
    });
  });

  it('does the same for a conversion metric, which holds several lists', async () => {
    expect(await stats('2026-12-15', [
      [part({ conversion_purchases: null })],
      [part({ conversion_purchases: { metric: [1, 0, 0, 0, 0, 2], sale_amount: null } })],
      [part({ conversion_purchases: null })],
    ])).toEqual({ c1: { conversion_purchases: { metric: [...nulls(6), 1, 0, 0, 0, 0, 2, null, null], sale_amount: nulls(14) } } });
  });

  it('TOTAL is still one number', async () => {
    expect(await stats('2026-12-11', [[part({ impressions: null, clicks: null })], [part({ impressions: [26], clicks: null })]], 'TOTAL'))
      .toEqual({ c1: { impressions: 26, clicks: null } });
  });
});
