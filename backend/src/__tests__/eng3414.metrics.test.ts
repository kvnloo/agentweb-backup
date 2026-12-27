import { dates, normalize, summarize, topFive } from '../services/paidAdsDashboard/metrics';
test('last complete account-local days, month/year/DST boundaries', () => {
  expect(dates(7, 'America/Los_Angeles', new Date('2026-01-01T02:00:00Z'))).toEqual({ startDate: '2025-12-24', endDate: '2025-12-30' });
  expect(dates(7, 'America/Los_Angeles', new Date('2026-03-10T08:00:00Z'))).toEqual({ startDate: '2026-03-03', endDate: '2026-03-09' });
  expect(() => dates(7, 'invalid', new Date())).toThrow();
});
test('Google micros, missing metrics and ratios from sums', () => {
  const a = normalize('google', { campaign: { id: '1', name: 'A' }, metrics: { costMicros: '10000000', impressions: '100', clicks: '10', conversions: '2', conversionsValue: '40' } }, 'campaign');
  const b = normalize('google', { campaign: { id: '2' }, metrics: { costMicros: '20000000', impressions: '900', clicks: '9', conversions: '1', conversionsValue: '20' } }, 'campaign');
  expect(a).toMatchObject({ spend: 10, ctr: .1, cpa: 5, roas: 4 });
  expect(summarize([a, b])).toMatchObject({ spend: 30, ctr: .019, cpa: 10, roas: 2 });
  expect(normalize('google', { campaign: { id: '3' }, metrics: { costMicros: '0', impressions: 0, clicks: 0, conversions: 0 } }, 'campaign')).toMatchObject({ ctr: null, cpa: null, roas: null, conversionValue: null });
});
test('Meta uses one explicit conversion type, never sums overlapping actions', () => {
  expect(normalize('meta', { campaign_id: '1', spend: '5', impressions: '100', clicks: '2', actions: [{ action_type: 'purchase', value: '2' }, { action_type: 'omni_purchase', value: '8' }], action_values: [{ action_type: 'purchase', value: '15' }] }, 'campaign')).toMatchObject({ conversions: 2, conversionValue: 15, roas: 3 });
});
test('LinkedIn and StackAdapt preserve currency units; provider ratios ignored', () => {
  expect(normalize('linkedin', { pivotValues: ['urn:li:sponsoredCreative:1'], costInLocalCurrency: '12.5', impressions: 100, clicks: 5, externalWebsiteConversions: '2', conversionValueInLocalCurrency: '25' }, 'creative')).toMatchObject({ spend: 12.5, ctr: .05, cpa: 6.25, roas: 2 });
  expect(normalize('stackadapt', { id: '1', spend: 10, impressions: 200, clicks: 10, conversions: 2, ctr: 99, cpa: 99 }, 'campaign')).toMatchObject({ ctr: .05, cpa: 5, roas: null });
});
test.each([null, true, 'wrong', { metrics: {} }, { campaign: { id: {} }, metrics: {} }])('malformed rows fail closed %j', row => {
  expect(() => normalize('google', row, 'campaign')).toThrow();
});
test('missing any summand remains null; top five conversion ranking falls back to clicks', () => {
  const rows = Array.from({ length: 7 }, (_, n) => normalize('stackadapt', { id: String(n), spend: n, clicks: n, impressions: 10, conversions: null }, 'campaign'));
  expect(topFive(rows).map(r => r.id)).toEqual(['6','5','4','3','2']);
  rows[0].conversions = 10;
  expect(topFive(rows)[0].id).toBe('0');
  rows[0].spend = null;
  expect(summarize(rows).spend).toBeNull();
});
