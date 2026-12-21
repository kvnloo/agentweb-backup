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
// ENG-3414 review fix: the strict page checks belong to the dashboard only; Emma's own StackAdapt tool is unchanged.
const emma = (data: any) => ({ fetchImpl: jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ data }) }) as any });
test('Emma path still tolerates a malformed node and a large page', async () => {
  const odd = await runStackAdaptAction('fixture', { action: 'list_advertisers' }, emma({ advertisers: { nodes: [null, { id: 'a' }], pageInfo: { hasNextPage: false } } }));
  expect((odd as any).advertisers).toHaveLength(2);
  const big = await runStackAdaptAction('fixture', { action: 'list_advertisers' }, emma({ advertisers: { nodes: Array.from({ length: 101 }, (_, n) => ({ id: `a${n}` })), pageInfo: { hasNextPage: false } } }));
  expect((big as any).advertisers).toHaveLength(101);
});
test('dashboard strict mode rejects an oversized page', async () => {
  await expect(runStackAdaptAction('fixture', { action: 'list_advertisers' }, opts({ advertisers: { nodes: Array.from({ length: 101 }, (_, n) => ({ id: `a${n}` })), pageInfo: { hasNextPage: false } } }))).rejects.toBeDefined();
});
