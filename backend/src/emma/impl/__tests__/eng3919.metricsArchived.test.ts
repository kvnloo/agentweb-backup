/**
 * ENG-3919: get_meta_ads_metrics dropped the spend of archived objects, which Meta's lists leave out, and its
 * "Top 10 by Spend" tables took the first ten rows in Meta's own order.
 */
const mockGraph = jest.fn();
jest.mock('../../../utils/metaApiFetch', () => ({ fetchWithRetryAndPaging: (url: string) => mockGraph(url) }));
jest.mock('../../../utils/s3Utils', () => ({ uploadFileToS3: jest.fn().mockResolvedValue({ success: false }) }));

import { formatMetricsSummary, getMetaAdsMetrics } from '../adsApis';

const numbers = (spend: number) => ({ spend: String(spend), impressions: '1000', clicks: '10', reach: '500', actions: [{ action_type: 'lead', value: '2' }] });

const ARCHIVED: Record<string, string> = { campaign: 'c2', adset: 's2', ad: 'a2' };

/** A fake ad account: `lists` is what Meta lists, `insights` what it reports. */
async function read(lists: Record<string, any[]>, insights: Record<string, any[]>) {
  mockGraph.mockImplementation(async (raw: string) => {
    const url = new URL(raw);
    const edge = url.pathname.split('/').pop()!;
    if (edge !== 'insights') return { data: lists[edge] ?? [] };
    const level = url.searchParams.get('level')!;
    const status = JSON.parse(url.searchParams.get('filtering')!).find((f: any) => f.field === `${level}.effective_status`);
    // Like Meta: a filtered read leaves out archived objects unless their status is asked for, and a row holds only the fields asked for.
    const rows = (insights[level] ?? []).filter((row) => row[`${level}_id`] !== ARCHIVED[level] || status?.value.includes('ARCHIVED'));
    if (url.searchParams.has('breakdowns')) return { data: rows };
    const fields = url.searchParams.get('fields')!.split(',');
    return { data: rows.map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => fields.includes(k)))) };
  });
  let formatted: any;
  const result = await getMetaAdsMetrics('7d', 'u1', ['c1', 'c2'], undefined, undefined, {
    getMetaCredentials: async () => ({ accountId: '123', accessToken: 'tok' }),
    formatMetricsSummary: async (data: any, userId: string) => { formatted = data; return formatMetricsSummary(data, userId); },
  } as any);
  return { result, formatted };
}

const listed = {
  campaigns: [{ id: 'c1', name: 'Running', status: 'ACTIVE' }],
  adsets: [{ id: 's1', name: 'Running set', status: 'ACTIVE', campaign_id: 'c1' }],
  ads: [{ id: 'a1', name: 'Running ad', status: 'ACTIVE', adset_id: 's1', campaign_id: 'c1' }],
};
const reported = {
  campaign: [{ campaign_id: 'c1', campaign_name: 'Running', ...numbers(10) }, { campaign_id: 'c2', campaign_name: 'Archived', ...numbers(90) }],
  adset: [{ campaign_id: 'c1', adset_id: 's1', adset_name: 'Running set', ...numbers(10) }, { campaign_id: 'c2', adset_id: 's2', adset_name: 'Archived set', ...numbers(90) }],
  ad: [{ campaign_id: 'c1', adset_id: 's1', ad_id: 'a1', ad_name: 'Running ad', ...numbers(10) }, { campaign_id: 'c2', adset_id: 's2', ad_id: 'a2', ad_name: 'Archived ad', ...numbers(90) }],
};

describe('ENG-3919 get_meta_ads_metrics', () => {
  it('counts an archived campaign, with its ad set and ad, under their own names', async () => {
    const { result, formatted } = await read(listed, reported);
    expect(result.success).toBe(true);
    expect(result.campaignSummary).toMatchObject({ totalCampaigns: 2, activeCampaigns: 1, totalSpend: 100, totalImpressions: 2000, totalClicks: 20, totalLeads: 4 });
    expect(formatted.adPerformance.find((c: any) => c.id === 'c2')).toMatchObject({ name: 'Archived', spend: 90, totalLeads: 2 });
    expect(formatted.adSetsData.find((s: any) => s.id === 's2')).toMatchObject({ name: 'Archived set', campaignName: 'Archived', spend: 90 });
    expect(formatted.adsData.find((a: any) => a.id === 'a2')).toMatchObject({ name: 'Archived ad', adSetName: 'Archived set', campaignName: 'Archived', spend: 90 });
    // The age, placement and device rows are read per campaign and hold the archived one too.
    for (const key of ['demographicsBreakdown', 'placementBreakdown', 'deviceBreakdown']) expect(formatted[key].map((r: any) => r.campaign_id)).toEqual(['c1', 'c2']);
    expect(result.formattedContent).toContain('| Total Spend | $100.00 |');
    expect(result.formattedContent).not.toContain('Unknown');
  });

  it('counts a listed object once, and keeps one without results at zero', async () => {
    const { result, formatted } = await read(
      { ...listed, campaigns: [...listed.campaigns, { id: 'c2', name: 'No delivery', status: 'PAUSED' }] },
      { campaign: [reported.campaign[0]], adset: [reported.adset[0]], ad: [reported.ad[0]] },
    );
    expect(result.campaignSummary).toMatchObject({ totalCampaigns: 2, activeCampaigns: 1, totalSpend: 10 });
    expect(formatted.adPerformance.map((c: any) => [c.id, c.spend])).toEqual([['c1', 10], ['c2', 0]]);
    expect(formatted.adsData).toHaveLength(1);
  });

  it('the top tables hold the ten biggest spenders, biggest first', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => i + 1);
    const { result } = await read(
      { campaigns: ids.map((i) => ({ id: `c${i}`, name: `Campaign-${i}.` })), adsets: ids.map((i) => ({ id: `s${i}`, name: `Set-${i}.`, campaign_id: `c${i}` })) },
      { campaign: ids.map((i) => ({ campaign_id: `c${i}`, ...numbers(i) })), adset: ids.map((i) => ({ adset_id: `s${i}`, campaign_id: `c${i}`, ...numbers(i) })) },
    );
    const names = (label: string) => [...result.formattedContent.matchAll(new RegExp(`^\\| (${label}-\\d+)\\.`, 'gm'))].map((m) => m[1]);
    const top = [12, 11, 10, 9, 8, 7, 6, 5, 4, 3];
    expect(names('Campaign')).toEqual(top.map((i) => `Campaign-${i}`));
    expect(names('Set')).toEqual(top.map((i) => `Set-${i}`));
  });
});
