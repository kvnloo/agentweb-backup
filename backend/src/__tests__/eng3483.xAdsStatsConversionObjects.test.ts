/**
 * ENG-3483: x_ads_read GET_STATS keeps X's WEB_CONVERSION metrics.
 *
 * X returns those metrics as an object of series (conversion_purchases: { metric, sale_amount,
 * order_quantity }), not a bare series. mergeStatsWindows kept a metric only when it was an array, so
 * every conversion metric came back null. Pure: hand-built responses, no network.
 */
import { mergeStatsWindows } from '../mcp/xAdsToolkitManifest';

const win = (metrics: Record<string, unknown>, id = 'c1') => ({ data: [{ id, id_data: [{ metrics }] }] });

describe('ENG-3483 mergeStatsWindows keeps metrics that are an object of series', () => {
  const w1 = win({ impressions: [10, 20], conversion_purchases: { metric: [3, 4], sale_amount: [10, null], order_quantity: [null, null] } });
  const w2 = win({ impressions: [5], conversion_purchases: { metric: [1], sale_amount: [2.5], order_quantity: [null] } });

  it('DAY: each inner series is concatenated across windows in order', () => {
    expect(mergeStatsWindows([w1, w2], 'DAY')).toEqual([{
      id: 'c1',
      metrics: { impressions: [10, 20, 5], conversion_purchases: { metric: [3, 4, 1], sale_amount: [10, null, 2.5], order_quantity: [null, null, null] } },
    }]);
  });

  it('TOTAL: each inner series is summed, and one that is null in every window stays null', () => {
    expect(mergeStatsWindows([w1, w2], 'TOTAL')).toEqual([{
      id: 'c1',
      metrics: { impressions: 35, conversion_purchases: { metric: 8, sale_amount: 12.5, order_quantity: null } },
    }]);
  });

  it('a single window (the issue\'s evidence case) is not nulled', () => {
    const one = win({ conversion_purchases: { metric: [3, 4], sale_amount: [10, null], order_quantity: [1, 1] } });
    expect(mergeStatsWindows([one], 'DAY')[0].metrics.conversion_purchases).toEqual({ metric: [3, 4], sale_amount: [10, null], order_quantity: [1, 1] });
    expect(mergeStatsWindows([one], 'TOTAL')[0].metrics.conversion_purchases).toEqual({ metric: 7, sale_amount: 10, order_quantity: 2 });
  });

  it('a window where the metric is null contributes one null to each inner series, before or after', () => {
    const empty = win({ conversion_purchases: null });
    const full = win({ conversion_purchases: { metric: [2], sale_amount: [9] } });
    expect(mergeStatsWindows([empty, full, empty], 'DAY')[0].metrics.conversion_purchases).toEqual({ metric: [null, 2, null], sale_amount: [null, 9, null] });
    expect(mergeStatsWindows([empty, full, empty], 'TOTAL')[0].metrics.conversion_purchases).toEqual({ metric: 2, sale_amount: 9 });
  });

  it('an inner value that is not a series becomes one null, and entities stay separate', () => {
    const a = win({ conversion_purchases: { metric: [1], sale_amount: 'n/a' } }, 'c1');
    const b = win({ conversion_purchases: { metric: [5], sale_amount: [4] } }, 'c2');
    expect(mergeStatsWindows([a, b], 'DAY')).toEqual([
      { id: 'c1', metrics: { conversion_purchases: { metric: [1], sale_amount: [null] } } },
      { id: 'c2', metrics: { conversion_purchases: { metric: [5], sale_amount: [4] } } },
    ]);
  });

  it('array metrics return exactly what they returned before (control)', () => {
    const a = win({ impressions: [10, 20], billed_charge_local_micro: [1000000, null], likes: null });
    const b = win({ impressions: [5], billed_charge_local_micro: [500000], likes: null });
    expect(mergeStatsWindows([a, b], 'DAY')).toEqual([{ id: 'c1', metrics: { impressions: [10, 20, 5], billed_charge_local_micro: [1000000, null, 500000], likes: [null, null] } }]);
    expect(mergeStatsWindows([a, b], 'TOTAL')).toEqual([{ id: 'c1', metrics: { impressions: 35, billed_charge_local_micro: 1500000, likes: null } }]);
  });
});
