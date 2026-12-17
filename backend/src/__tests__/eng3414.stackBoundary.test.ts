import { runStackAdaptAction } from '../services/stackadapt/stackadaptReporting';
const opts = (data: any) => ({ requireCompletePageInfo: true, fetchImpl: jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ data }) }) as any });
test('advertiser continuation without cursor is incomplete', async () => {
  const result = await runStackAdaptAction('fixture', { action: 'list_advertisers' }, opts({ advertisers: { nodes: [{ id: 'a' }], pageInfo: { hasNextPage: true } } }));
  expect(result.truncated).toBe(true);
});
test.each(['advertisers','campaigns'])('%s malformed node never normalized to a plausible row', async root => {
  await expect(runStackAdaptAction('fixture', { action: root === 'advertisers' ? 'list_advertisers' : 'list_campaigns' }, opts({ [root]: { nodes: [null], pageInfo: { hasNextPage: false } } }))).rejects.toBeDefined();
});
test.each(['campaign_stats','creative_stats'])('%s missing pagination evidence cannot be complete', async action => {
  const root = action === 'campaign_stats' ? 'campaignDelivery' : 'adDelivery';
  await expect(runStackAdaptAction('fixture', { action, start_date: '2026-12-01', end_date: '2026-12-07' }, opts({ [root]: { records: { nodes: [] } } }))).rejects.toBeDefined();
});
