/**
 * ENG-3734: a Meta audience call refuses a setting it doesn't use and names it. Before, a website audience with
 * `event: "Purchase"` (it is `event_name` there) was previewed and created as "any page visit".
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { executeMetaToolkitAudience, type MetaToolkitAudienceDeps } from '../mcp/metaToolkitAudiences';

const WEBSITE = { type: 'website', pixel_id: '900' };

function setup() {
  const nodes: Record<string, any> = {
    '501': { id: '501', name: 'Buyers', subtype: 'CUSTOM', account_id: '111' },
    '701': { id: '701', name: 'Prospecting', account_id: '111', status: 'PAUSED', targeting: {} },
  };
  const graph = jest.fn(async (_u: string, _a: string, method: string, path: string) => {
    if (method !== 'GET') throw new Error('a preview must not write');
    return nodes[path] ?? { data: [nodes['501']] };
  });
  const deps = {
    assertReady: async () => undefined,
    listAccounts: async () => [{ platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 't', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } }],
    graph, users: jest.fn(), previewAdSetUpdate: jest.fn(), dispatch: jest.fn(),
    secret: () => 's', now: () => 1_800_000_000_000, consumedTokens: new Map(), shadowClassify: () => undefined,
  } as unknown as MetaToolkitAudienceDeps;
  const call = (action: string, args: any = {}): Promise<any> => executeMetaToolkitAudience('u1', { account_id: '111', action, ...args }, deps);
  return { call, graph };
}
const create = (source: any, params: any = {}) => setup().call('CREATE', { source, params: { name: 'A', ...params } });

describe('ENG-3734 audience settings are used or refused, never dropped', () => {
  it.each([
    ['event on a website source', { ...WEBSITE, event: 'Purchase' }, /website source does not accept: event\. It takes only: .*event_name/],
    ['an exclusion on a website source', { ...WEBSITE, url_not_contains: '/careers' }, /does not accept: url_not_contains/],
    ['event_name on an engagement source', { type: 'engagement', source_type: 'page', source_id: '7', event_name: 'page_messaged' }, /engagement source does not accept: event_name/],
    ['a second country on a lookalike', { type: 'lookalike', origin_audience_id: '501', country: 'US', countries: ['CA'], ratio_percent: 1 }, /lookalike source does not accept: countries/],
    ['a pixel on a customer list', { type: 'customer_list', pixel_id: '900' }, /customer_list source does not accept: pixel_id\. It takes no other settings/],
  ])('refuses %s', async (_what, source, message) => {
    await expect(create(source)).rejects.toThrow(message);
  });

  it('refuses a rule on CREATE, which only UPDATE uses', async () => {
    await expect(create(WEBSITE, { rule: { inclusions: {} } })).rejects.toThrow(/Not allowed: rule/);
  });

  it.each([
    ['LIST', { audience_id: '501' }, /LIST does not accept: audience_id/],
    ['GET', { audience_id: '501', ad_set_ids: ['701'] }, /GET does not accept: ad_set_ids/],
    ['CREATE', { audience_id: '501', source: WEBSITE, params: { name: 'A' } }, /CREATE does not accept: audience_id/],
    ['UPDATE', { audience_id: '501', source: WEBSITE, params: { name: 'B' } }, /UPDATE does not accept: source/],
    ['EXCLUDE_CUSTOMERS', { ad_set_ids: ['701'], audience_id: '501', source: { type: 'customer_list' } }, /EXCLUDE_CUSTOMERS does not accept: source/],
  ])('%s refuses an argument it does not use, before Meta is asked', async (action, args, message) => {
    const { call, graph } = setup();
    await expect(call(action, args)).rejects.toThrow(message);
    expect(graph).not.toHaveBeenCalled();
  });

  it('reads params and source sent as JSON text, and refuses text it cannot read', async () => {
    const { call } = setup();
    const excluded = await call('EXCLUDE_CUSTOMERS', { ad_set_ids: ['701'], audience_id: '501', params: JSON.stringify({ emails: ['a@b.com'] }) });
    expect(excluded.preview).toContain('Add 1 hashed identifier(s)');
    const created = await call('CREATE', { source: JSON.stringify({ ...WEBSITE, event_name: 'Purchase' }), params: JSON.stringify({ name: 'A' }) });
    expect(created.preview).toContain('event Purchase');
    await expect(call('EXCLUDE_CUSTOMERS', { ad_set_ids: ['701'], audience_id: '501', params: 'emails: a@b.com' })).rejects.toThrow('params must be an object.');
    await expect(call('CREATE', { source: ['website'], params: { name: 'A' } })).rejects.toThrow('source must be an object.');
  });

  it('every setting that is used still previews, and empty ones do not refuse', async () => {
    const texts = await Promise.all([
      create({ ...WEBSITE, retention_days: 60, url_contains: '/pricing', event_name: 'Purchase', event: '', country: null }, { description: 'd', rule: {} }),
      create({ type: 'engagement', source_type: 'page', source_id: '7', event: 'page_messaged', retention_days: 90 }),
      create({ type: 'lookalike', origin_audience_id: '501', country: 'us', ratio_percent: 2 }),
      create({ type: 'customer_list' }, { emails: ['a@b.com'], phones: ['14155550123'] }),
    ]);
    expect(texts.map((r) => r.status)).toEqual(Array(4).fill('PREVIEW'));
    expect(texts[0].preview).toContain('URL contains "/pricing" and event Purchase, last 60 days');
    expect(texts[1].preview).toContain('(page_messaged), last 90 days');
    const { call } = setup();
    expect((await call('LIST', { audience_id: '', confirm_in_use: false })).audiences).toHaveLength(1);
    expect((await call('GET', { audience_id: '501' })).audience.name).toBe('Buyers');
  });
});
