/** ENG-3925: the totals of the YouTube report cover every row; only the list is cut at 200. */
jest.mock('../../services/googleAdsService', () => ({ googleAdsService: { getAccountCredentials: jest.fn(), search: jest.fn() } }));

import { googleAdsService } from '../../services/googleAdsService';
import { openYouTubeAdsSource, reportYouTubeCampaigns, YOUTUBE_LIST_LIMIT } from '../../services/youtubeAdsReadService';

const google = googleAdsService as unknown as { getAccountCredentials: jest.Mock; search: jest.Mock };

/** Row i costs (count - i) units, so the biggest spender comes first. */
const rowsOf = (count: number) => Array.from({ length: count }, (_, i) => ({
  campaign: { id: String(i + 1), name: `Campaign ${i + 1}`, advertisingChannelType: 'DEMAND_GEN' },
  metrics: { impressions: '10', clicks: '2', costMicros: String((count - i) * 1_000_000), conversions: 1, videoTrueviewViews: '4' },
}));

/** Like Google: a LIMIT in the query cuts the rows. */
async function report(count: number, split = false) {
  google.getAccountCredentials.mockResolvedValue({ accessToken: 't', loginCustomerId: '1' });
  google.search.mockImplementation(async (_customer: string, _token: string, gaql: string) => {
    if (gaql.includes('FROM customer')) return [{ customer: { currencyCode: 'USD' } }];
    const limit = gaql.match(/LIMIT (\d+)/);
    return rowsOf(count).slice(0, limit ? Number(limit[1]) : undefined);
  });
  return reportYouTubeCampaigns(await openYouTubeAdsSource('u', '1'), { range: { preset: 'LAST_7_DAYS' }, split });
}

describe('YouTube report totals (ENG-3925)', () => {
  it.each([false, true])('adds up every row and lists the 200 biggest spenders (split by surface: %s)', async (split) => {
    const answer = await report(250, split);
    expect(answer.totals).toEqual({ impressions: 2500, clicks: 500, cost: 31375, conversions: 250, trueview_views: 1000, cost_per_view: 31.375 });
    expect(answer.rows).toHaveLength(YOUTUBE_LIST_LIMIT);
    expect(answer.rows[0]).toMatchObject({ campaign_id: '1', cost: 250 });
    expect(answer.truncated).toBe(true);
  });

  it('does not say truncated when exactly 200 rows are all listed', async () => {
    const answer = await report(YOUTUBE_LIST_LIMIT);
    expect(answer.rows).toHaveLength(YOUTUBE_LIST_LIMIT);
    expect(answer.totals.cost).toBe(20100);
    expect(answer).not.toHaveProperty('truncated');
  });

  it('a small report is unchanged', async () => {
    const answer = await report(3);
    expect(answer.rows.map((r) => r.cost)).toEqual([3, 2, 1]);
    expect(answer.totals).toMatchObject({ cost: 6, conversions: 3 });
    expect(answer).not.toHaveProperty('truncated');
  });
});
