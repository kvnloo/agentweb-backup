/** ENG-3731: zoma_ads_report refuses an argument it doesn't take, instead of reporting on every campaign or the last 7 days. */
import { runZomaAdsReport, ZOMA_ADS_REPORT_DEFINITION } from '../zomaAdsReport';

const fetch = jest.fn();
const report = (args: Record<string, unknown>) =>
  runZomaAdsReport({ config: { access_token: 't' } } as any, '1', args, { fetch, graphBaseUrl: 'https://graph.test' });

beforeEach(() => fetch.mockReset().mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: [], currency: 'USD' }) }));

it.each([
  [{ campaign_id: '999' }, 'campaign_id'],
  [{ time_range: { since: '2026-12-01', until: '2026-12-02' } }, 'time_range'],
  [{ level: 'account', timeframe: '30d', status: 'ACTIVE' }, 'timeframe, status'],
])('refuses %j before Meta is asked', async (args, names) => {
  await expect(report(args)).rejects.toThrow(`zoma_ads_report does not take ${names}.`);
  expect(fetch).not.toHaveBeenCalled();
});

it('takes every advertised argument, limit and empty leftovers', async () => {
  const args = { since: '2026-12-01', until: '2026-12-02', date_preset: 'last_7d', campaign_ids: ['9'], level: 'campaign', conversion_event: 'lead', account_id: '1' };
  expect(Object.keys(args).sort()).toEqual(Object.keys(ZOMA_ADS_REPORT_DEFINITION.inputSchema.properties).sort());
  await expect(report({ ...args, limit: 10, campaign_id: '', time_range: {}, status: null })).resolves.toMatchObject({ rows: [] });
  expect(fetch).toHaveBeenCalled();
});
