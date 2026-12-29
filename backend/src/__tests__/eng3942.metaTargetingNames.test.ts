/** ENG-3942: the preview of a Meta ad set names the places and interests behind the ids. Answers are shaped like Meta's own of 2026-12-28. */
import { metaTargetingNameLines } from '../mcp/metaTargetingNames';
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../mcp/metaToolkitWrites';

const place = (name: string, region?: string) => ({ name, region, country_name: 'United States' });
const PLACES: any = {
  cities: { 2478130: place('Springfield', 'Missouri'), 2440704: place('Springfield', 'Illinois') },
  zips: { 'US:94103': { ...place('94103', 'California'), primary_city: 'San Francisco' } },
  regions: { 3868: place('Missouri') },
};
const DETAILS: Record<string, string> = {
  'interests:6003306084421': 'Yoga (fitness)', 'behaviors:6071631541183': 'Engaged Shoppers', 'work_employers:112578295420107': 'Microsoft Certified Professional',
  'work_positions:112741458739715': 'Engineering technician', 'education_schools:107799365910274': 'Harvard-Westlake School', 'education_majors:109314462420288': 'Biology',
};

const meta = () => jest.fn(async (path: string, params: Record<string, string>) => {
  if (path !== 'search') {
    // Like Meta: one row for each id, under the list it was asked for; an id that isn't in that list has no name.
    return { data: JSON.parse(params.targeting_list).map(({ type, id }: any) => (DETAILS[`${type}:${id}`] ? { id, type, name: DETAILS[`${type}:${id}`], valid: true } : { id, type, valid: false })) };
  }
  const data: any = { cities: {}, zips: {}, regions: {} };
  for (const list of Object.keys(data)) {
    for (const key of JSON.parse(params[list] ?? '[]')) if (PLACES[list][key]) data[list][key] = PLACES[list][key];
  }
  return { data };
});
const names = async (targeting: any, get: any = meta()) => (await metaTargetingNameLines(targeting, 'act_111', get)).join('\n').split('\n').slice(1);

describe('metaTargetingNameLines', () => {
  it('names places with region and country, and keeps the id', async () => {
    const targeting = {
      geo_locations: { countries: ['US'], cities: [{ key: '2478130', radius: 10 }], zips: [{ key: 'US:94103' }], regions: [{ key: '3868' }] },
      excluded_geo_locations: { cities: [{ key: 2440704 }] },
    };
    expect(await names(targeting)).toEqual([
      '- Places: Springfield, Missouri, United States (2478130); 94103, San Francisco, California, United States (US:94103); Missouri, United States (3868)',
      '- Places left out: Springfield, Illinois, United States (2440704)',
    ]);
  });

  it("gives Meta's name for an interest, not the one that was sent, and says when there is none", async () => {
    const get = meta();
    const targeting = {
      flexible_spec: [{ interests: [{ id: '6003306084421', name: 'Guns' }] }, { behaviors: [{ id: '6071631541183' }] }],
      exclusions: { interests: ['6000000000001'] }, custom_audiences: [{ id: '1234567890' }], age_min: 30, locales: [6],
    };
    expect(await names(targeting, get)).toEqual([
      '- Interests and other details: Yoga (fitness) (6003306084421); Engaged Shoppers (6071631541183)',
      '- Interests and other details left out: no name at Meta (6000000000001)',
    ]);
    expect(get).toHaveBeenCalledWith('act_111/targetingvalidation', { targeting_list: '[{"type":"interests","id":"6003306084421"},{"type":"behaviors","id":"6071631541183"}]' });
  });

  it.each([
    ['work_employers', '112578295420107', 'Microsoft Certified Professional'], ['work_positions', '112741458739715', 'Engineering technician'],
    ['education_schools', '107799365910274', 'Harvard-Westlake School'], ['education_majors', '109314462420288', 'Biology'],
  ])('names an id in %s, which Meta only knows together with its list', async (list, id, name) => {
    expect(await names({ flexible_spec: [{ [list]: [{ id }] }], exclusions: { [list]: [{ id }] } })).toEqual([
      `- Interests and other details: ${name} (${id})`, `- Interests and other details left out: ${name} (${id})`,
    ]);
  });

  it.each(['excluded_dynamic_audience_ids', 'dynamic_audience_ids', 'excluded_publisher_list_ids', 'custom_audiences', 'a_list_meta_adds_later'])(
    'does not show the ids in %s as interests', async (list) => {
      const get = meta();
      expect(await names({ [list]: ['1234567890123'], interests: [{ id: '6003306084421' }] }, get)).toEqual(['- Interests and other details: Yoga (fitness) (6003306084421)']);
      expect(get).toHaveBeenCalledWith('act_111/targetingvalidation', { targeting_list: '[{"type":"interests","id":"6003306084421"}]' });
    });

  it('asks nothing when no id needs a name, and only counts a very long list', async () => {
    const get = meta();
    expect(await names({ geo_locations: { countries: ['US'] }, custom_audiences: [{ id: '1234567890' }] }, get)).toEqual([]);
    const zips = Array.from({ length: 201 }, (_, i) => ({ key: `US:${i}` }));
    expect(await names({ geo_locations: { zips } }, get)).toEqual(['- Places: 201, too many to name here']);
    expect(get).not.toHaveBeenCalled();
  });

  it('keeps the names it could read when another read fails or is unreadable', async () => {
    const targeting = { geo_locations: { cities: [{ key: '2478130' }] }, flexible_spec: [{ interests: [{ id: '6003306084421' }] }] };
    const good = meta();
    const placesFail = async (path: string, params: any) => {
      if (path === 'search') throw new Error('limit');
      return good(path, params);
    };
    expect(await names(targeting, placesFail)).toEqual(['- Interests and other details: Yoga (fitness) (6003306084421)']);
    expect(await metaTargetingNameLines(targeting, '111', async () => '<html>')).toEqual([]);
  });
});

describe('in the ad set preview', () => {
  const account = { platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } };
  const makeDeps = (targetingNames: MetaToolkitWriteDeps['targetingNames']): MetaToolkitWriteDeps => ({
    assertReady: async () => undefined,
    listAccounts: async () => [account] as any,
    previewMoney: async (_u, _a, params) => ({ params, confirmation: '' }),
    preview: async (_u, entity, action, accountId, c, as, ad, params) => ({
      awaitingUserConfirmation: true, summary: 'Create ad set',
      metaWriteDispatch: { entity_type: entity, action, account_id: accountId, campaign_id: c, ad_set_id: as, ad_id: ad, params },
    }),
    dispatch: jest.fn(async () => ({ result: { success: true, id: '5' }, createdId: '5' })),
    readBack: async () => ({ id: '5', status: 'PAUSED' }),
    assertCreativeOwned: async () => undefined,
    spendCeilingPolicy: () => null,
    secret: () => 'test-secret',
    now: () => 1_800_000_000_000,
    consumedTokens: new Map(),
    targetingNames,
  });
  const args = {
    entity_type: 'AD_SET', action: 'CREATE', account_id: '111', campaign_id: '9',
    params: { name: 'Leads', optimization_goal: 'LINK_CLICKS', billing_event: 'IMPRESSIONS', targeting: { geo_locations: { cities: [{ key: '2478130' }] } } },
  };

  it('shows the names; an approval counts even if they could not be read at first, and does not read them again', async () => {
    const read = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(['- Places: Springfield']);
    const deps = makeDeps(read);
    const first: any = await executeMetaToolkitWrite('u1', args, deps);
    expect(first.preview).not.toContain('Springfield');
    const second: any = await executeMetaToolkitWrite('u1', args, deps);
    expect(second.preview).toContain('- Places: Springfield');
    const done: any = await executeMetaToolkitWrite('u1', { ...args, confirm: true, preview_token: first.preview_token }, deps);
    expect(done.verification).toBe('CONFIRMED');
    expect(read).toHaveBeenCalledTimes(2);
  });
});
