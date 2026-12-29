/**
 * ENG-3968: some agents send `null` for a setting they don't use. Zoma's Meta lists and edits refused the whole call for it
 * ("limit must be an integer...", "status can only be set to ACTIVE or PAUSED."). A null has the result of leaving it out.
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { normalizeMetaMoney } from '../services/metaService';
import { runMetaCatalogTool } from '../mcp/metaToolkitCatalogs';
import { runMetaPagesTool } from '../mcp/metaToolkitPages';
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../mcp/metaToolkitWrites';

/** A list's answer, and everything it asked Meta for. */
const viaGraph = (run: (args: any, readGraph: any) => Promise<any>) => async (args: any) => {
  const readGraph = jest.fn(async (_u: string, _a: string, path: string, _p: any) =>
    (path === 'act_111' ? { id: 'act_111', business: { id: '900' } } : { data: [{ id: '501', name: 'A' }] }));
  const answer = await run(args, readGraph);
  return { answer, asked: readGraph.mock.calls };
};
const pages = (name: any, base: any = {}) => viaGraph((a, readGraph) => runMetaPagesTool(name, 'u', '111', { ...base, ...a }, { readGraph, readGrantedPages: jest.fn() }));
const catalogs = (name: any) => viaGraph((a, readGraph) => runMetaCatalogTool(name, 'u', '111', { catalog_id: '501', ...a }, { readGraph }));

describe('ENG-3968 a list reads a null argument as not given', () => {
  it.each<[string, (args: any) => Promise<any>, any]>([
    ['ads_get_ad_account_pages', pages('ads_get_ad_account_pages'), { limit: null }],
    ['ads_get_ig_accounts', pages('ads_get_ig_accounts'), { limit: null }],
    ['ads_library_search', pages('ads_library_search', { ad_reached_countries: ['US'], search_terms: 'shoes' }), { limit: null, search_page_ids: null }],
    ['meta_list_products', catalogs('meta_list_products'), { limit: null }],
  ])('%s', async (_name, call, nulls) => {
    const without = await call({});
    expect(without.asked.length).toBeGreaterThan(0);
    expect(await call(nulls)).toEqual(without);
  });

  it('a wrong limit is still refused', async () => {
    await expect(pages('ads_get_ig_accounts')({ limit: 0 })).rejects.toThrow('limit must be an integer between 1 and 100.');
  });
});

const ALL_NULL: Record<string, any> = {
  CAMPAIGN: { status: null, daily_budget: null, lifetime_budget: null, budget_amount: null, bid_strategy: null, spend_cap: null, name: null },
  AD_SET: { status: null, daily_budget: null, lifetime_budget: null, bid_amount: null, bid_strategy: null, targeting: null, start_time: null, name: null },
  AD: { status: null, creative_id: null, name: null },
};
const ID: Record<string, any> = { CAMPAIGN: { campaign_id: '5' }, AD_SET: { ad_set_id: '5' }, AD: { ad_id: '5' } };

function setup() {
  const live: any = { id: '5', status: 'PAUSED', name: 'Old', daily_budget: '2000', bid_strategy: 'COST_CAP', targeting: { geo_locations: { countries: ['US'] } } };
  const sent: any[] = [];
  const deps = {
    assertReady: async () => undefined,
    listAccounts: async () => [{ platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } }],
    // The real normalizer, which refuses an amount that is not a number.
    previewMoney: async (_u: string, _a: string, params: any) => {
      const minor = Object.fromEntries(['daily_budget', 'lifetime_budget', 'bid_amount', 'spend_cap'].filter((f) => params[f] !== undefined).map((f) => [f, normalizeMetaMoney(params[f], 'USD').minorUnits]));
      return { params: { ...params, ...minor }, currency: 'USD', confirmation: ` (${Object.keys(minor).join(', ')})` };
    },
    preview: async (_u: string, entity_type: string, action: string, account_id: string, campaign_id: any, ad_set_id: any, ad_id: any, params: any) => ({
      awaitingUserConfirmation: true, summary: `${action} ${entity_type}: ${Object.keys(params).join(', ')}`, metaWriteDispatch: { entity_type, action, account_id, campaign_id, ad_set_id, ad_id, params },
    }),
    dispatch: async (_u: string, d: any) => {
      sent.push(d.params);
      Object.assign(live, d.params, d.params.daily_budget ? { daily_budget: String(d.params.daily_budget * 100) } : {});
      return { result: { success: true, message: 'ok' } };
    },
    readBack: async () => ({ ...live }),
    assertCreativeOwned: async () => undefined,
    spendCeilingPolicy: () => null, secret: () => 's', now: () => 1_800_000_000_000, consumedTokens: new Map(), shadowClassify: () => undefined,
  } as unknown as MetaToolkitWriteDeps;
  const call = (args: any): Promise<any> => executeMetaToolkitWrite('u', { action: 'UPDATE', account_id: '111', ...args }, deps);
  return { call, sent };
}
async function apply(entity_type: string, params: any) {
  const { call, sent } = setup();
  const args = { entity_type, ...ID[entity_type], params };
  const { preview, review, preview_token } = await call(args);
  const { verification } = await call({ ...args, confirm: true, preview_token });
  return { preview, review, sent, verification };
}

describe('ENG-3968 a Meta edit reads a null setting as not given', () => {
  it.each([
    ['CAMPAIGN', { daily_budget: 50 }],
    ['CAMPAIGN', { status: 'ACTIVE' }],
    ['AD_SET', { daily_budget: 50 }],
    ['AD_SET', { name: 'New' }],
    ['AD', { creative_id: '200' }],
  ])('%s %j', async (entity, params) => {
    const withNulls = await apply(entity, { ...ALL_NULL[entity], ...params });
    expect(withNulls).toEqual(await apply(entity, params));
    expect(withNulls.sent).toEqual([params]);
    expect(withNulls.verification).toBe('CONFIRMED');
  });

  it.each(Object.keys(ALL_NULL))('%s: an edit with only null settings is refused like an empty one', async (entity) => {
    const edit = (params: any) => setup().call({ entity_type: entity, ...ID[entity], params }).catch((e) => e.message);
    const empty = await edit({});
    expect(empty).toContain('UPDATE via the Meta Toolkit can change only:');
    expect(await edit(ALL_NULL[entity])).toBe(empty);
  });

  it.each<[string, any, string]>([
    ['CAMPAIGN', { name: 'New', daily_budegt: null }, 'Not allowed: daily_budegt.'],
    ['AD_SET', { name: 'New', end_time: null }, 'end_time must be an ISO 8601 date-time'],
  ])('%s %j is still refused, not dropped without a word', async (entity, params, text) => {
    await expect(apply(entity, params)).rejects.toThrow(text);
  });

  it('a null inside a targeting spec is sent as it is', async () => {
    const targeting = { geo_locations: { countries: ['US'] }, custom_audiences: null };
    expect((await apply('AD_SET', { targeting })).sent).toEqual([{ targeting }]);
  });
});
