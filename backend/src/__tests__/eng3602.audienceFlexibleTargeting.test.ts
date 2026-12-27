/**
 * ENG-3602: an ad set can hold a custom audience in targeting.flexible_spec or targeting.exclusions, not only in the two
 * top-level lists. The delete check, LIST_AD_SETS and EXCLUDE_CUSTOMERS must see those too.
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { executeMetaToolkitAudience } from '../mcp/metaToolkitAudiences';

const AUDIENCE = { id: '501', name: 'Buyers', subtype: 'CUSTOM', account_id: '111' };

function setup(targeting: any, status = 'ACTIVE') {
  const adSet = { id: '701', name: 'Prospecting', account_id: '111', status, effective_status: status, targeting };
  const graph = jest.fn(async (_u: string, _a: string, method: string, path: string): Promise<any> => {
    if (method !== 'GET') throw new Error(`unexpected ${method} ${path}`);
    if (path === '{account}/adsets') return { data: [adSet] };
    if (path === '501') return AUDIENCE;
    if (path === '701') return adSet;
    throw new Error(`unexpected GET ${path}`);
  });
  const deps: any = {
    assertReady: async () => undefined,
    listAccounts: async () => [{ platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } }],
    graph, users: jest.fn(), previewAdSetUpdate: jest.fn(), dispatch: jest.fn(),
    secret: () => 'test-secret', now: () => 1_800_000_000_000, consumedTokens: new Map(),
  };
  return (args: any) => executeMetaToolkitAudience('u1', { account_id: '111', audience_id: '501', ...args }, deps) as Promise<any>;
}

const interests = { interests: [{ id: '6003', name: 'Movies' }] };
const flexible = { geo_locations: { countries: ['US'] }, flexible_spec: [interests, { custom_audiences: [{ id: '501' }] }] };
const exclusions = { geo_locations: { countries: ['US'] }, exclusions: { custom_audiences: [{ id: '501' }] } };

describe('ENG-3602 audiences in flexible targeting', () => {
  it.each([['flexible_spec', flexible, 'included'], ['exclusions', exclusions, 'excluded']])('DELETE is refused when an active ad set uses the audience in %s', async (_name, targeting, usage) => {
    const run = setup(targeting);
    await expect(run({ action: 'DELETE' })).rejects.toThrow(`is used by 1 active ad set(s): Prospecting (701, ${usage})`);
    const preview = await run({ action: 'DELETE', confirm_in_use: true });
    expect(preview).toMatchObject({ status: 'PREVIEW', preview: expect.stringContaining(`Used by 1 ad set(s): Prospecting (701, ${usage}, ACTIVE)`) });
  });

  it.each([['flexible_spec', flexible, 'included'], ['exclusions', exclusions, 'excluded']])('LIST_AD_SETS returns an ad set that uses the audience in %s', async (_name, targeting, usage) => {
    expect(JSON.stringify(await setup(targeting)({ action: 'LIST_AD_SETS' }))).toContain(`"usage":"${usage}"`);
  });

  it('EXCLUDE_CUSTOMERS refuses an ad set that targets the audience in flexible_spec', async () => {
    await expect(setup(flexible)({ action: 'EXCLUDE_CUSTOMERS', ad_set_ids: ['701'] })).rejects.toThrow('targets audience 501; it cannot also exclude it');
  });

  it.each([
    ['another audience', { flexible_spec: [{ custom_audiences: [{ id: '999' }] }], exclusions: { custom_audiences: [{ id: '998' }] } }],
    ['odd values', { flexible_spec: [null, 'x', { custom_audiences: 'x' }], exclusions: null }],
    ['a flexible_spec that is not a list', { flexible_spec: { custom_audiences: [{ id: '999' }] }, exclusions: [] }],
    ['no targeting', undefined],
  ])('still says the audience is unused with %s', async (_name, targeting) => {
    const preview = await setup(targeting)({ action: 'DELETE' });
    expect(preview.preview).toContain('No ad sets in this account use it.');
  });
});
