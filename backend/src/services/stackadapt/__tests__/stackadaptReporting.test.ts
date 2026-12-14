/**
 * Fixture tests for the StackAdapt reporting actions (ENG-2491). The fixtures follow the GraphQL shape documented
 * in stackadaptReporting.ts; that shape is ASSUMED and unverified until a real token (see that file's header).
 */
import { MAX_STATS_PAGES, normalizeMetrics, runStackAdaptAction } from '../stackadaptReporting';

const TOKEN = 'sa_test_token_abc123';

function fetchReturning(data: unknown) {
  return jest.fn().mockResolvedValue({
    status: 200,
    ok: true,
    headers: { get: () => null },
    json: async () => ({ data }),
  });
}

const sent = (fetchImpl: jest.Mock) => JSON.parse(fetchImpl.mock.calls[0][1].body);

describe('StackAdapt reporting actions (ENG-2491)', () => {
  it('list_advertisers returns ids and names with a next cursor', async () => {
    const fetchImpl = fetchReturning({
      advertisers: { nodes: [{ id: 101, name: 'Acme' }, { id: '102', name: 'Globex' }], pageInfo: { hasNextPage: true, endCursor: 'c2' } },
    });
    const out = await runStackAdaptAction(TOKEN, { action: 'list_advertisers', first: 500 }, { fetchImpl: fetchImpl as any });
    expect(out).toEqual({ action: 'list_advertisers', advertisers: [{ id: '101', name: 'Acme' }, { id: '102', name: 'Globex' }], next_cursor: 'c2' });
    expect(sent(fetchImpl).variables).toEqual({ first: 100, after: null });
  });

  it('list_campaigns filters by advertiser and flattens status', async () => {
    const fetchImpl = fetchReturning({
      campaigns: {
        nodes: [{ id: '9', name: 'Q4 Retargeting', campaignStatus: { state: 'LIVE' }, advertiser: { id: '101', name: 'Acme' } }],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    });
    const out = await runStackAdaptAction(TOKEN, { action: 'list_campaigns', advertiser_id: '101' }, { fetchImpl: fetchImpl as any });
    expect(out.campaigns).toEqual([{ id: '9', name: 'Q4 Retargeting', status: 'LIVE', advertiser_id: '101', advertiser_name: 'Acme' }]);
    expect(out.next_cursor).toBeNull();
    expect(sent(fetchImpl).variables.advertiserIds).toEqual(['101']);
  });

  it('campaign_stats normalizes spend, impressions, clicks, ctr, conversions and cpa and totals them', async () => {
    const fetchImpl = fetchReturning({
      campaignDelivery: {
        records: {
          nodes: [
            { campaign: { id: '9', name: 'A' }, metrics: { cost: '120.456', impressions: 10000, clicks: 50, ctr: 0.005, conversions: 4, cpa: 30.114 } },
            // ctr and cpa missing: recomputed; numeric strings accepted.
            { campaign: { id: '10', name: 'B' }, metrics: { cost: 80, impressions: '4000', clicks: '20', conversions: 0 } },
          ],
        },
      },
    });
    const out: any = await runStackAdaptAction(
      TOKEN,
      { action: 'campaign_stats', start_date: '2026-11-01', end_date: '2026-11-30', campaign_ids: ['9', '10'] },
      { fetchImpl: fetchImpl as any },
    );
    expect(out.date_range).toEqual({ start_date: '2026-11-01', end_date: '2026-11-30' });
    expect(out.rows).toEqual([
      { id: '9', name: 'A', spend: 120.46, impressions: 10000, clicks: 50, ctr: 0.005, conversions: 4, cpa: 30.11 },
      { id: '10', name: 'B', spend: 80, impressions: 4000, clicks: 20, ctr: 0.005, conversions: 0, cpa: null },
    ]);
    expect(out.totals).toEqual({ spend: 200.46, impressions: 14000, clicks: 70, ctr: 0.005, conversions: 4, cpa: 50.11 });
    expect(sent(fetchImpl).variables).toEqual({ from: '2026-11-01', to: '2026-11-30', advertiserIds: null, campaignIds: ['9', '10'], first: 100, after: null });
    expect(out.truncated).toBeUndefined();
    expect(sent(fetchImpl).query).toContain('campaignDelivery');
  });

  it.each([
    ['line_item_stats', 'lineItemDelivery', 'lineItem'],
    ['creative_stats', 'adDelivery', 'ad'],
  ])('%s reads %s rows keyed by %s', async (action, root, entity) => {
    const fetchImpl = fetchReturning({
      [root]: { records: { nodes: [{ [entity]: { id: 7, name: 'X' }, metrics: { cost: 10, impressions: 1000, clicks: 10, conversions: 2 } }] } },
    });
    const out: any = await runStackAdaptAction(TOKEN, { action, start_date: '2026-12-01', end_date: '2026-12-01' }, { fetchImpl: fetchImpl as any });
    expect(out.rows).toEqual([{ id: '7', name: 'X', spend: 10, impressions: 1000, clicks: 10, ctr: 0.01, conversions: 2, cpa: 5 }]);
    expect(sent(fetchImpl).query).toContain(root);
  });

  it('reads every page of stats records and totals across all of them', async () => {
    const page = (id: string, cost: number, endCursor: string | null) => ({
      status: 200, ok: true, headers: { get: () => null },
      json: async () => ({ data: { campaignDelivery: { records: {
        nodes: [{ campaign: { id, name: id }, metrics: { cost, impressions: 100, clicks: 1, conversions: 1 } }],
        pageInfo: { hasNextPage: endCursor != null, endCursor },
      } } } }),
    });
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(page('1', 10, 'p2'))
      .mockResolvedValueOnce(page('2', 20, 'p3'))
      .mockResolvedValueOnce(page('3', 30, null));
    const out: any = await runStackAdaptAction(TOKEN, { action: 'campaign_stats', start_date: '2026-11-01', end_date: '2026-11-30' }, { fetchImpl: fetchImpl as any });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl.mock.calls.map((c) => JSON.parse(c[1].body).variables.after)).toEqual([null, 'p2', 'p3']);
    expect(out.rows.map((r: any) => r.id)).toEqual(['1', '2', '3']);
    expect(out.totals.spend).toBe(60);
    expect(out.truncated).toBeUndefined();
  });

  it(`stops after ${MAX_STATS_PAGES} pages and says the answer is truncated`, async () => {
    let n = 0;
    const fetchImpl = jest.fn(async () => {
      n++;
      return {
        status: 200, ok: true, headers: { get: () => null },
        json: async () => ({ data: { adDelivery: { records: {
          nodes: [{ ad: { id: String(n), name: 'x' }, metrics: { cost: 1, impressions: 10, clicks: 1, conversions: 0 } }],
          pageInfo: { hasNextPage: true, endCursor: `c${n}` },
        } } } }),
      };
    });
    const out: any = await runStackAdaptAction(TOKEN, { action: 'creative_stats', start_date: '2026-11-01', end_date: '2026-11-30' }, { fetchImpl: fetchImpl as any });
    expect(fetchImpl).toHaveBeenCalledTimes(MAX_STATS_PAGES);
    expect(out.rows).toHaveLength(MAX_STATS_PAGES);
    expect(out.truncated).toBe(true);
    expect(out.truncation_note).toMatch(/Narrow the range/);
    expect(out.totals.spend).toBe(MAX_STATS_PAGES);
  });

  it('puts totals, truncated and truncation_note before rows so a 20,000-character cut keeps them', async () => {
    let n = 0;
    const fetchImpl = jest.fn(async () => {
      n++;
      return {
        status: 200, ok: true, headers: { get: () => null },
        json: async () => ({ data: { adDelivery: { records: {
          nodes: [{ ad: { id: String(n), name: 'x'.repeat(3000) }, metrics: { cost: 1, impressions: 10, clicks: 1, conversions: 0 } }],
          pageInfo: { hasNextPage: true, endCursor: `c${n}` },
        } } } }),
      };
    });
    const out: any = await runStackAdaptAction(TOKEN, { action: 'creative_stats', start_date: '2026-11-01', end_date: '2026-11-30' }, { fetchImpl: fetchImpl as any });
    const keys = Object.keys(out);
    const rowsAt = keys.indexOf('rows');
    expect(keys.indexOf('totals')).toBeLessThan(rowsAt);
    expect(keys.indexOf('truncated')).toBeLessThan(rowsAt);
    expect(keys.indexOf('truncation_note')).toBeLessThan(rowsAt);
    const head = JSON.stringify(out).slice(0, 20000);
    expect(JSON.stringify(out).length).toBeGreaterThan(20000);
    expect(head).toContain('"totals"');
    expect(head).toContain('"truncated":true');
    expect(head).toContain('"truncation_note"');
  });

  it('reports empty results plainly instead of failing', async () => {
    const empty = fetchReturning({ campaignDelivery: { records: { nodes: [] } } });
    const out: any = await runStackAdaptAction(TOKEN, { action: 'campaign_stats', start_date: '2026-11-01', end_date: '2026-11-02' }, { fetchImpl: empty as any });
    expect(out.rows).toEqual([]);
    expect(out.totals).toEqual({ spend: null, impressions: null, clicks: null, ctr: null, conversions: null, cpa: null });
    expect(out.note).toMatch(/No delivery/);

    const none = fetchReturning({ advertisers: { nodes: [] } });
    expect((await runStackAdaptAction(TOKEN, { action: 'list_advertisers' }, { fetchImpl: none as any })).note).toMatch(/No advertisers/);
  });

  it.each([
    ['list_advertisers', { advertisers: {} }],
    ['list_campaigns', { campaigns: null }],
    ['campaign_stats', { campaignDelivery: { records: {} } }],
    ['campaign_stats', {}],
  ])('%s: a response without a nodes list is an api_error, not an empty result (%j)', async (action, data) => {
    const fetchImpl = fetchReturning(data);
    await expect(runStackAdaptAction(TOKEN, { action, start_date: '2026-11-01', end_date: '2026-11-02' } as any, { fetchImpl: fetchImpl as any }))
      .rejects.toMatchObject({ kind: 'api_error' });
  });

  it('flags stats as truncated when StackAdapt says there is another page but gives no cursor', async () => {
    const fetchImpl = fetchReturning({ campaignDelivery: { records: {
      nodes: [{ campaign: { id: '1', name: 'x' }, metrics: { cost: 5, impressions: 100, clicks: 1, conversions: 0 } }],
      pageInfo: { hasNextPage: true, endCursor: null },
    } } });
    const out: any = await runStackAdaptAction(TOKEN, { action: 'campaign_stats', start_date: '2026-11-01', end_date: '2026-11-02' }, { fetchImpl: fetchImpl as any });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(out.rows).toHaveLength(1);
    expect(out.truncated).toBe(true);
  });

  it.each([
    [{ action: 'campaign_stats' }, /start_date/],
    [{ action: 'campaign_stats', start_date: '2026-11-30', end_date: '2026-11-01' }, /on or before/],
    [{ action: 'campaign_stats', start_date: '2025-01-01', end_date: '2026-11-01' }, /at most/],
    [{ action: 'campaign_stats', start_date: '11/01/2026', end_date: '2026-11-02' }, /YYYY-MM-DD/],
    [{ action: 'list_campaigns', advertiser_id: '1"){x}' }, /advertiser_id/],
    [{ action: 'pause_campaign' }, /action must be one of/],
  ])('refuses bad input %j before any request', async (args, message) => {
    const fetchImpl = jest.fn();
    await expect(runStackAdaptAction(TOKEN, args as any, { fetchImpl: fetchImpl as any })).rejects.toThrow(message);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('normalizeMetrics leaves unknown values null rather than guessing', () => {
    expect(normalizeMetrics({})).toEqual({ spend: null, impressions: null, clicks: null, ctr: null, conversions: null, cpa: null });
    expect(normalizeMetrics({ impressions: 0, clicks: 0 }).ctr).toBeNull();
  });
});
