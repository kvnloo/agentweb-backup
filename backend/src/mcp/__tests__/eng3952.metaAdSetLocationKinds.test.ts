/** ENG-3952: a new Meta ad set may have any kind of location that Meta takes alone, and creating and changing one accept the same kinds. */
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../metaToolkitWrites';

const account = { platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } };
const deps = () => ({
  assertReady: jest.fn(async () => undefined),
  listAccounts: jest.fn(async () => [account]),
  previewMoney: jest.fn(async (_u: string, _a: string, params: any) => ({ params, currency: 'USD', confirmation: '' })),
  preview: jest.fn(async (_u: string, entity_type: string, action: string, account_id: string, _c: any, _s: any, _d: any, params: any) => ({
    awaitingUserConfirmation: true, summary: action, metaWriteDispatch: { entity_type, action, account_id, params },
  })),
  dispatch: jest.fn(),
  readBack: jest.fn(async (_u: string, _a: string, _entity: string, id: string) => ({ id, name: 'X', status: 'PAUSED', objective: 'OUTCOME_TRAFFIC' })),
  spendCeilingPolicy: () => null,
  secret: () => 's',
  now: () => 1_800_000_000_000,
  consumedTokens: new Map(),
}) as unknown as MetaToolkitWriteDeps;

const create = (geo_locations: unknown) => executeMetaToolkitWrite('u1', {
  entity_type: 'AD_SET', action: 'CREATE', account_id: '111', campaign_id: '10',
  params: { name: 'S', daily_budget: 20, billing_event: 'IMPRESSIONS', optimization_goal: 'LINK_CLICKS', targeting: { geo_locations } },
}, deps());
const update = (geo_locations: unknown) => executeMetaToolkitWrite('u1', {
  entity_type: 'AD_SET', action: 'UPDATE', account_id: '111', ad_set_id: '20', params: { targeting: { geo_locations } },
}, deps());

describe('ENG-3952 locations of a Meta ad set', () => {
  it.each([
    ['countries', { countries: ['US'] }],
    ['a radius', { custom_locations: [{ latitude: 37.77, longitude: -122.42, radius: 10, distance_unit: 'mile' }] }],
    ['a media market', { geo_markets: [{ key: 'COMSCORE_MARKET:2001' }] }],
    ['a place', { places: [{ key: '1', radius: 5, distance_unit: 'mile' }] }],
    ['a country group', { country_groups: ['europe'] }],
    ['a neighborhood', { neighborhoods: [{ key: '2504843' }] }],
    ['a part of a city', { subcities: [{ key: '2719007' }] }],
    ['a county', { medium_geo_areas: [{ key: '2791478' }] }],
    ['a country beside an empty list', { countries: ['US'], geo_markets: [] }],
  ])('previews %s, on a new ad set and on a change', async (_what, geo) => {
    expect(await create(geo)).toMatchObject({ status: 'PREVIEW' });
    expect(await update(geo)).toMatchObject({ status: 'PREVIEW' });
  });

  it.each([
    ['an empty list', { custom_locations: [] }, 'must contain at least one of: countries, regions, cities, or zips.'],
    ['an empty country list', { countries: [] }, 'targeting.geo_locations.countries cannot be an empty array.'],
    ['only location_types', { location_types: ['home'] }, 'must contain at least one of: countries, regions, cities, or zips.'],
  ])('refuses %s', async (_what, geo, message) => {
    await expect(create(geo)).rejects.toThrow(message);
    await expect(update(geo)).rejects.toThrow('targeting.geo_locations is required and cannot be empty');
  });
});
