/**
 * ENG-3353 — aggregation/formatting contract for the Zoma report builders
 * (zomaAdsReport, zomaMeasurementReport, zomaWeeklyReport). Mock fixtures only: no Meta, DynamoDB or mail.
 * Invariants: totals are true sums, zero-spend / empty windows never yield NaN or Infinity, malformed
 * upstream rows normalize to zero or are refused with a stable shape.
 */
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn(), getUserByIdConsistent: jest.fn(), updateUser: jest.fn() } }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn(async () => []), createAccount: jest.fn() }));
jest.mock('../services/stripeService', () => ({ stripeService: {} }));

import { runZomaAdsReport, runZomaAdsDaily, type ZomaAdsReportDeps } from '../mcp/zomaAdsReport';
import { measurementFindings, type MeasurementCampaign } from '../mcp/zomaMeasurementReport';
import { adsWindows, combinePlatformWeeks, mergeAdsWeeks, pctChange, weekFromDaily, type ZomaAdsWeek } from '../mcp/zomaWeeklyReport';

const account = { config: { access_token: 'tok', currency: 'USD' } } as any;

function depsFor(...pages: any[]): ZomaAdsReportDeps & { urls: string[] } {
  const urls: string[] = [];
  let i = 0;
  return {
    urls,
    graphBaseUrl: 'https://graph.test/v25.0',
    fetch: async (url: string) => {
      urls.push(url);
      const body = pages[i++];
      return { ok: true, status: 200, json: async () => body };
    },
  };
}

const finiteDeep = (v: unknown): boolean =>
  typeof v === 'number' ? Number.isFinite(v) : Array.isArray(v) ? v.every(finiteDeep) : v && typeof v === 'object' ? Object.values(v).every(finiteDeep) : true;

describe('zomaAdsReport aggregation', () => {
  it('totals are the sum of rows across pages, metrics derive from summed raw counts', async () => {
    const deps = depsFor(
      {
        data: [{ campaign_id: '1', campaign_name: 'A', spend: '10', impressions: '1000', clicks: '20', account_currency: 'EUR',
          actions: [{ action_type: 'purchase', value: '2' }], action_values: [{ action_type: 'purchase', value: '50' }] }],
        paging: { next: 'https://graph.test/next' },
      },
      { data: [{ campaign_id: '2', campaign_name: 'B', spend: '30', impressions: '1000', clicks: '0',
        actions: [{ action_type: 'purchase', value: '1' }], action_values: [{ action_type: 'purchase', value: '30' }] }] },
    );
    const r = await runZomaAdsReport(account, '123', { date_preset: 'last_7d' }, deps);
    expect(deps.urls).toHaveLength(2);
    expect(r.currency).toBe('EUR');
    expect(r.conversion_event).toBe('purchase');
    expect(r.rows.map((x) => x.campaign_id)).toEqual(['2', '1']); // sorted by spend desc
    expect(r.totals).toEqual({ spend: 40, impressions: 2000, clicks: 20, ctr: 1, cpc: 2, conversions: 3, conversion_value: 80, roas: 2 });
    expect(r.rows[0]).toMatchObject({ clicks: 0, cpc: null, ctr: 0 });
    expect(finiteDeep(r)).toBe(true);
  });

  it('an empty window yields null ratios, zero totals and a no-delivery summary', async () => {
    const r = await runZomaAdsReport(account, '123', {}, depsFor({ data: [] }));
    expect(r.rows).toEqual([]);
    expect(r.totals).toEqual({ spend: 0, impressions: 0, clicks: 0, ctr: null, cpc: null, conversions: 0, conversion_value: 0, roas: null });
    expect(r.conversion_event).toBeNull();
    expect(r.currency).toBe('USD');
    expect(r.summary).toMatch(/No delivery in this range/);
  });

  it('malformed metric values normalize to zero instead of NaN', async () => {
    const r = await runZomaAdsReport(account, '123', { level: 'account' }, depsFor({
      data: [{ spend: 'abc', impressions: null, clicks: undefined, actions: 'nope', action_values: [{ action_type: 'purchase', value: 'x' }] }, null],
    }));
    expect(r.rows).toHaveLength(1); // the null row is dropped, not a TypeError
    expect(finiteDeep(r)).toBe(true);
    expect(r.totals.spend).toBe(0);
    expect(r.rows[0]).not.toHaveProperty('campaign_id');
  });

  it('a payload without a data array is refused, not reported as empty', async () => {
    await expect(runZomaAdsReport(account, '123', {}, depsFor({ foo: 1 }))).rejects.toThrow(/without data rows/);
  });

  it('daily rows drop malformed dates, sort ascending, and stay finite', async () => {
    const d = await runZomaAdsDaily(account, '123', { since: '2026-12-01', until: '2026-12-07' }, depsFor({
      data: [
        { date_start: '2026-12-03', spend: '5', impressions: '10', clicks: '1' },
        { date_start: 'bad', spend: '99' },
        { date_start: '2026-12-01', spend: 'NaN', impressions: '4', clicks: '0' },
      ],
    }));
    expect(d.rows.map((r) => r.date)).toEqual(['2026-12-01', '2026-12-03']);
    expect(d.rows[0].spend).toBe(0);
    expect(finiteDeep(d)).toBe(true);
  });
});

describe('zomaMeasurementReport findings', () => {
  const c = (id: string, spend: number, conversions: number, extra: Partial<MeasurementCampaign> = {}): MeasurementCampaign => ({
    campaign_id: id, campaign_name: `C${id}`, objective: 'OUTCOME_SALES', new_delivery: false, spend, impressions: 100, clicks: 1,
    ctr: null, cpc: null, conversions, roas: null, crm_leads: null, cost_per_lead: null, ...extra,
  });
  const opts = { conversionEvent: 'purchase', newAccount: false, withDestination: new Set<string>(), currency: 'USD' };

  it('zero-spend campaigns never produce a no-conversions finding or a cost per conversion', () => {
    const out = measurementFindings([c('1', 0, 0), c('2', 0, 0)], opts);
    expect(out.findings).toEqual([]);
  });

  it('fractional conversions below one are not priced (no divide-by-near-zero)', () => {
    const out = measurementFindings([c('1', 50, 0.4), c('2', 20, 2)], opts);
    expect(out.findings.filter((f) => f.type !== 'no_conversions')).toEqual([]);
  });

  it('lowest/highest cost per conversion are deterministic', () => {
    const out = measurementFindings([c('1', 100, 2), c('2', 30, 3), c('3', 90, 1)], opts);
    expect(out.findings.map((f) => [f.type, f.campaign_id])).toEqual([
      ['lowest_cost_per_conversion', '2'],
      ['highest_cost_per_conversion', '3'],
    ]);
  });

  it('a new account returns only the account caveat', () => {
    const out = measurementFindings([c('1', 100, 0)], { ...opts, newAccount: true });
    expect(out.findings).toEqual([]);
    expect(out.caveats).toHaveLength(1);
  });
});

describe('zomaWeeklyReport aggregation', () => {
  const end = Date.parse('2026-12-08T12:00:00Z');
  const win = adsWindows(end);
  const extra = { currency: 'USD', conversionEvent: 'purchase', topCampaigns: [] };

  it('pctChange has no baseline for zero, negative or missing previous values', () => {
    expect(pctChange(10, 0)).toBeUndefined();
    expect(pctChange(10, undefined)).toBeUndefined();
    expect(pctChange(10, -5)).toBeUndefined();
    expect(pctChange(15, 10)).toBe(50);
  });

  it('an empty or zero-delivery window is null, not a zeroed week', () => {
    expect(weekFromDaily([], win, extra)).toBeNull();
    expect(weekFromDaily([{ date: win.since, spend: 0, impressions: 0, clicks: 3, conversions: 0 }], win, extra)).toBeNull();
  });

  it('splits current vs previous windows, fills missing days, and keeps ROAS finite', () => {
    const w = weekFromDaily([
      { date: win.since, spend: 10, impressions: 100, clicks: 5, conversions: 1, conversion_value: 30 },
      { date: win.until, spend: 10, impressions: 100, clicks: 5, conversions: 1 },
      { date: win.prevSince, spend: 7, impressions: 70, clicks: 1, conversions: 0 },
      { date: '1999-01-01', spend: 999, impressions: 1, clicks: 1, conversions: 1 },
    ], win, extra)!;
    expect(w).toMatchObject({ spend: 20, impressions: 200, clicks: 10, conversions: 2, roas: 1.5 });
    expect(w.previous).toEqual({ spend: 7, impressions: 70, clicks: 1, conversions: 0 });
    expect(w.daily).toHaveLength(7);
    expect(finiteDeep(w)).toBe(true);
  });

  it('merging and combining sums totals, drops ROAS, and counts other currencies as not included', () => {
    const wk = (spend: number, currency: string): ZomaAdsWeek => ({
      currency, spend, impressions: 10, clicks: 1, conversions: 1, roas: 2, conversionEvent: 'purchase',
      daily: [{ date: win.since, spend, conversions: 1 }], previous: { spend: 1, impressions: 1, clicks: 0, conversions: 0 }, topCampaigns: [],
    });
    const m = mergeAdsWeeks(wk(5, 'USD'), wk(7, 'USD'));
    expect(m).toMatchObject({ spend: 12, impressions: 20, roas: null, daily: [{ date: win.since, spend: 12, conversions: 2 }] });
    const combined = combinePlatformWeeks('meta', [
      { platform: 'meta', status: 'delivered', ads: wk(5, 'USD') },
      { platform: 'meta', status: 'delivered', ads: wk(7, 'USD') },
      { platform: 'meta', status: 'delivered', ads: wk(100, 'EUR') },
    ] as any);
    expect(combined).toMatchObject({ status: 'delivered', ads: { spend: 12, notIncluded: 1 } });
    expect(combinePlatformWeeks('meta', [], {})).toEqual({ platform: 'meta', status: 'no_delivery' });
  });
});
