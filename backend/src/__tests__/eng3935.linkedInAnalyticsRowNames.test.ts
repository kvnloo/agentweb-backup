/**
 * ENG-3935: LinkedIn answers only the analytics fields a request names. This fake does the same, so a row
 * without pivotValues or dateRange is one whose campaign or day can't be told.
 */
const mockAxios = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: (...args: any[]) => mockAxios(...args) }));

import { getAdAnalytics } from '../services/linkedInAdsService';
import { executeLinkedInAdsRead } from '../mcp/linkedInAdsToolkitManifest';

const day = { year: 2026, month: 12, day: 1 };
const ROW: Record<string, unknown> = {
  impressions: 5, clicks: 1, costInLocalCurrency: '2.50', dateRange: { start: day, end: day }, pivotValues: ['urn:li:sponsoredCampaign:7'],
};
const urls = (): string[] => mockAxios.mock.calls.map(([request]) => request.url);
const askedFields = () => /[?&]fields=([^&]*)/.exec(urls()[0])![1].split(',');
const analytics = (granularity: string, fields: string[]) => getAdAnalytics('t', '1', 'CAMPAIGN', granularity, { start: day, end: day }, fields);
const metrics = (n: number) => Array.from({ length: n }, (_, i) => `metric${i}`);

beforeEach(() => {
  mockAxios.mockReset();
  mockAxios.mockImplementation(async ({ url }) => {
    const asked = /[?&]fields=([^&]*)/.exec(url)?.[1].split(',') ?? [];
    return { status: 200, headers: {}, data: { elements: [Object.fromEntries(Object.entries(ROW).filter(([k]) => asked.includes(k)))] } };
  });
});

it('a row names its campaign when the caller asked for metrics only', async () => {
  const result = await analytics('ALL', ['impressions', 'clicks']);
  expect(askedFields()).toEqual(['impressions', 'clicks', 'pivotValues']);
  expect(result.data.elements).toEqual([{ impressions: 5, clicks: 1, pivotValues: ['urn:li:sponsoredCampaign:7'] }]);
});

it.each(['DAILY', 'MONTHLY', 'YEARLY'])('a %s row also names its dates', async (granularity) => {
  const result = await analytics(granularity, ['impressions']);
  expect(askedFields()).toEqual(['impressions', 'pivotValues', 'dateRange']);
  expect(result.data.elements[0].dateRange).toEqual({ start: day, end: day });
});

it('asks for no field twice', async () => {
  await analytics('DAILY', ['dateRange', 'impressions', 'pivotValues']);
  expect(askedFields()).toEqual(['dateRange', 'impressions', 'pivotValues']);
});

it.each([[18, 2], [19, 1], [20, 0], [25, 0]])('with %i fields asked for, adds %i, so it never goes past the 20 LinkedIn takes', async (given, added) => {
  await analytics('DAILY', metrics(given));
  expect(askedFields()).toEqual([...metrics(given), ...['pivotValues', 'dateRange'].slice(0, added)]);
});

it('Zoma: a campaign that has a row is not looked up as if it had none', async () => {
  const answer: any = await executeLinkedInAdsRead(
    { action: 'GET_ANALYTICS', pivot: 'CAMPAIGN', start_date: '2026-12-01', end_date: '2026-12-01', campaign_ids: ['7'], fields: ['impressions'] },
    { accountId: '1', accessToken: 't' } as any,
  );
  expect(answer.data).toEqual([{ impressions: 5, pivotValues: ['urn:li:sponsoredCampaign:7'] }]);
  expect(urls()).toHaveLength(1);
});
