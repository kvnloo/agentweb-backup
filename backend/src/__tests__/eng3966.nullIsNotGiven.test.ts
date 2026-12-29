/**
 * ENG-3966: some agents send `null` for a setting they don't use. A new audience and an Ad Library search read it as the
 * word "null": a website audience of people whose page address contains "null", or an advertiser that seems to have no ads.
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { executeMetaToolkitAudience, type MetaToolkitAudienceDeps } from '../mcp/metaToolkitAudiences';
import { runMetaPagesTool } from '../mcp/metaToolkitPages';

function setup() {
  const writes: Array<{ path: string; params: any }> = [];
  const audience: any = { id: '501', name: 'Buyers', description: 'Old', subtype: 'CUSTOM', account_id: '111' };
  const deps = {
    assertReady: async () => undefined,
    listAccounts: async () => [{ platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 't', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } }],
    graph: async (_u: string, _a: string, method: string, path: string, params: any) => {
      if (method === 'GET') return audience;
      writes.push({ path, params });
      Object.assign(audience, { name: params.name ?? audience.name, description: params.description ?? audience.description });
      return { id: '501' };
    },
    users: jest.fn(), previewAdSetUpdate: jest.fn(), dispatch: jest.fn(),
    secret: () => 's', now: () => 1_800_000_000_000, consumedTokens: new Map(), shadowClassify: () => undefined,
  } as unknown as MetaToolkitAudienceDeps;
  const call = (args: any): Promise<any> => executeMetaToolkitAudience('u1', { account_id: '111', ...args }, deps);
  /** Previews, confirms, and returns the preview and what Meta was sent. */
  const apply = async (args: any) => {
    const { preview, preview_token } = await call(args);
    const result = await call({ ...args, confirm: true, preview_token });
    return { preview, sent: writes[0], verification: result.verification };
  };
  return { call, apply };
}
const create = (source: any, params: any = {}) => ({ action: 'CREATE', source, params: { name: 'A', ...params } });
const PIXEL = { type: 'website', pixel_id: '900' };
const PAGE = { type: 'engagement', source_type: 'page', source_id: '7' };

describe('ENG-3966 a setting sent as null is not given', () => {
  it.each([
    ['url_contains', { ...PIXEL, url_contains: null }, PIXEL],
    ['event_name', { ...PIXEL, event_name: null }, PIXEL],
    ['retention_days', { ...PIXEL, retention_days: null }, PIXEL],
    ['event', { ...PAGE, event: null }, PAGE],
  ])('source.%s: null makes the same audience as leaving it out', async (_name, withNull, without) => {
    expect(await setup().apply(create(withNull))).toEqual(await setup().apply(create(without)));
  });

  it('reads source sent as JSON text the same way', async () => {
    expect((await setup().call(create(JSON.stringify({ ...PIXEL, url_contains: null })))).preview).toContain('any page visit');
  });

  it('does not store a null description', async () => {
    const { sent, verification } = await setup().apply(create({ type: 'customer_list' }, { description: null, emails: null }));
    expect(sent.params).not.toHaveProperty('description');
    expect(verification).toBe('CONFIRMED');
  });

  it('an update changes only the settings that have a value', async () => {
    const { preview, sent } = await setup().apply({ action: 'UPDATE', audience_id: '501', params: { name: 'New', description: null, rule: null } });
    expect(sent.params).toEqual({ name: 'New' });
    expect(preview).not.toContain('description');
  });

  it('an update without any value is refused like an empty one', async () => {
    await expect(setup().call({ action: 'UPDATE', audience_id: '501', params: { name: null, description: null } })).rejects.toThrow('UPDATE can change only: name, description, rule.');
  });

  it('an empty text still clears the description', async () => {
    const { sent } = await setup().apply({ action: 'UPDATE', audience_id: '501', params: { description: '' } });
    expect(sent.params).toEqual({ description: '' });
  });

  it('an Ad Library search by Page does not search for the word "null"', async () => {
    const readGraph = jest.fn(async (..._args: any[]) => ({ data: [] }));
    const search = (args: any) => runMetaPagesTool('ads_library_search', 'u1', '111', { ad_reached_countries: ['US'], ...args }, { readGraph, readGrantedPages: jest.fn() });
    await search({ search_terms: null, search_page_ids: ['7'] });
    expect(readGraph.mock.calls[0][3]).toEqual(expect.objectContaining({ search_page_ids: '["7"]' }));
    expect(readGraph.mock.calls[0][3]).not.toHaveProperty('search_terms');
    await expect(search({ search_terms: null })).rejects.toThrow('Provide search_terms or search_page_ids.');
  });
});
