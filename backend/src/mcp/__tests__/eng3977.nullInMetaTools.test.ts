/**
 * ENG-3977: in a Meta catalog, feed, event source, test or boost change, null for a setting the tool has is the same as leaving
 * the setting out. Runs through the Zoma gateway; the feed cases use the real feed tool with a fake Meta.
 */
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { runMetaCatalogFeedTool } from '../metaToolkitCatalogFeeds';
import { handleAuthenticatedMetaToolkitCall } from '../metaToolkitGateway';
import { getMetaToolkitManifest } from '../metaToolkitManifest';

const NOW = 1_800_000_000_000;
const WRITES = [
  'meta_catalog_create', 'meta_catalog_update', 'meta_catalog_delete', 'meta_product_feed_create', 'meta_product_feed_update',
  'meta_product_feed_delete', 'meta_feed_upload_create', 'meta_feed_rule_create', 'meta_feed_rule_delete',
  'meta_product_create', 'meta_update_product', 'meta_delete_product', 'meta_product_set_create', 'meta_product_set_update', 'meta_product_set_delete',
  'meta_event_source_connect', 'meta_event_source_disconnect',
  'ads_experiment_abtest_create_test', 'ads_experiment_abtest_update_test', 'ads_experiment_lift_create_test', 'ads_boost_ig_post',
];
const READS = ['meta_get_suggested_filter', 'meta_feed_upload_get', 'meta_event_source_get', 'ads_experiment_check_eligibility'];
const settings = (name: string) => {
  const found = getMetaToolkitManifest(undefined, { measurementReports: true }).filter((t: any) => t.name === name) as any[];
  expect(found).toHaveLength(1);
  return Object.keys(found[0].inputSchema.properties);
};

/** Calls a tool through the gateway; `run` stands in for every one of these tools unless a real one is given. */
async function call(toolName: string, args: Record<string, unknown>, tools: Record<string, unknown> = {}) {
  const run = jest.fn().mockResolvedValue({ success: true });
  const result: any = await handleAuthenticatedMetaToolkitCall({ userId: 'u1', authMethod: 'oauth' } as any, { toolName, args }, {
    listAccounts: jest.fn().mockResolvedValue([{ platform: 'meta', account_id: '111', config: { account_type: 'ad_account', ad_account_id: '111', access_token: 'x' } }]),
    now: () => NOW,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
    recordUsage: jest.fn(), recordWrite: jest.fn().mockResolvedValue(undefined), recordFailure: jest.fn(), recordRefusal: jest.fn(), reportBillableCall: jest.fn(),
    metaCatalogsEnabledFor: async () => true, unavailableToolMessage: () => undefined, assertCatalogWriteReady: async () => undefined,
    runCatalogWriteTool: run, runEventSourceTool: run, runCatalogFeedTool: run, runExperimentWriteTool: run, runBoostTool: run, ...tools,
  } as any);
  return { result, received: run.mock.calls[0]?.[3] };
}

it.each(WRITES)('%s: the tool does not get its settings that are null, and gets everything else', async (tool) => {
  const names = settings(tool).filter((s) => s !== 'account_id');
  const nulls = Object.fromEntries(names.map((s) => [s, null]));
  expect((await call(tool, nulls)).received).toEqual((await call(tool, {})).received);
  const kept = { name: '', hour: 0, cells: [{ name: null }], not_a_setting: null };
  expect((await call(tool, { ...nulls, ...kept })).received).toEqual((await call(tool, kept)).received);
  expect((await call(tool, { ...nulls, ...kept })).received).toMatchObject(kept);
});

it.each(READS)('%s: a read gets its arguments as sent', async (tool) => {
  const [setting] = settings(tool).filter((s) => s !== 'account_id');
  expect((await call(tool, { [setting]: null })).received).toMatchObject({ [setting]: null });
});

describe('a feed schedule', () => {
  const readGraph = async (_u: string, _a: string, path: string) =>
    (path === 'act_111' ? { business: { id: '900' } } : { data: path === '900/owned_product_catalogs' ? [{ id: '501', name: 'Main' }] : [] });
  const writeGraph = jest.fn();
  const deps = { readGraph, writeGraph, secret: () => 's', now: () => NOW, consumedTokens: new Map(), tokenOutcomes: new Map(), shadowClassify: jest.fn() };
  const feed = (schedule: Record<string, unknown>) => call('meta_product_feed_create', { catalog_id: '501', name: 'New', url: 'https://x.test/feed.csv', ...schedule }, {
    runCatalogFeedTool: (n: any, u: string, a: string, args: any) => runMetaCatalogFeedTool(n, u, a, args, deps as any),
  });

  it('DAILY with hour null is asked for the hour, and not set to midnight', async () => {
    await expect(feed({ interval: 'DAILY', hour: null })).rejects.toThrow('A DAILY schedule needs hour');
    expect((await feed({ interval: 'DAILY', hour: 0 })).result.preview).toContain('daily at 0:00 UTC');
  });

  it('HOURLY with hour and day null gives the same preview as without them', async () => {
    const plain = (await feed({ interval: 'HOURLY' })).result;
    expect(plain.preview_token).toEqual(expect.any(String));
    expect((await feed({ interval: 'HOURLY', hour: null, day_of_week: null })).result).toEqual(plain);
  });
});
