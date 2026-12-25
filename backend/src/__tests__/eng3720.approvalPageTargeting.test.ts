/**
 * ENG-3720 — the approval page (Databricks) says who a Meta targeting reaches, and says so when it can't show all of it.
 */
import { asChangeReview, metaChangeReview, targetingText } from '../mcp/zomaChangeReview';
import { openApprovalRequest, sealApprovalRequest } from '../mcp/zomaDatabricksApproval';

const FULL = {
  geo_locations: { countries: ['US', 'CA'] }, age_min: 30, age_max: 50, genders: [2],
  custom_audiences: [{ id: '1' }, { id: '2' }], excluded_custom_audiences: [{ id: '3' }], publisher_platforms: ['facebook', 'instagram'],
};
const base = { entity: 'AD_SET', accountId: '111', currency: 'USD', prior: null };
const review = (action: string, params: any, minorParams = params) => metaChangeReview({ ...base, action, params, minorParams });
const row = (r: ReturnType<typeof review>, label: string) => r.rows.find((x) => x.label === label)?.value;

describe('ENG-3720 targeting on the approval page', () => {
  it('names places, ages, genders, audiences and placements, for a new and a changed ad set', () => {
    const text = 'US, CA; ages 30 to 50; women; 2 included audiences; 1 excluded audience; on facebook, instagram';
    expect(row(review('CREATE', { targeting: FULL }), 'Targeting')).toBe(text);
    expect(row(review('UPDATE', { targeting: FULL }), 'Targeting')).toBe(`Replaced with: ${text}`);
  });

  it.each([
    ['only a lowest age', { age_min: 25 }, 'ages 25 and up'],
    ['only a highest age', { age_max: 40 }, 'ages up to 40'],
    ['both genders', { genders: [1, 2] }, 'men and women'],
    ['named cities and left-out places', { geo_locations: { cities: [{ key: '1', name: 'Austin' }] }, excluded_geo_locations: { countries: ['MX'] } }, 'Austin; not in MX'],
    ['a city with a radius', { geo_locations: { cities: [{ key: '1', name: 'Austin', radius: 10, distance_unit: 'mile' }] } }, 'Austin within 10 miles'],
    ['a city sent with only its key', { geo_locations: { cities: [{ key: '777934', radius: 50, distance_unit: 'mile' }] } }, 'city 777934 within 50 miles'],
    ['pins', { geo_locations: { custom_locations: [{ latitude: 30.2, longitude: -97.7, radius: 1, distance_unit: 'mile' }, { address_string: '1 Main St', radius: 5, distance_unit: 'kilometer' }] } }, 'pin 30.2, -97.7 within 1 mile, pin 1 Main St within 5 kilometers'],
    ['a place with nothing to name it', { geo_locations: { places: [{ radius: 5 }, null] } }, 'unnamed place within 5, unnamed place'],
    ['the whole world', { geo_locations: { country_groups: ['worldwide'] } }, 'worldwide'],
    ['zips', { geo_locations: { zips: [{ key: 'US:1' }, { key: 'US:2' }] } }, 'zip US:1, zip US:2'],
    ['many countries', { geo_locations: { countries: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] } }, 'A, B, C, D, E, F and 2 more'],
    ['nothing', {}, 'nothing set'],
  ])('%s', (_what, targeting, text) => expect(targetingText(targeting)).toBe(text));

  it('says "an ad set" and "a campaign" in the title', () => {
    expect(review('CREATE', { name: 'Leads' }).title).toBe('Create an ad set');
    expect(metaChangeReview({ ...base, entity: 'CAMPAIGN', action: 'CREATE', params: {}, minorParams: {} }).title).toBe('Create a campaign');
  });

  it('names what it does not describe', () => {
    expect(targetingText({ geo_locations: { countries: ['US'], location_types: ['home'] }, flexible_spec: [{}], targeting_automation: { advantage_audience: 1 } }))
      .toBe('US; also set, not shown here: location types, flexible spec, targeting automation');
    expect(targetingText({ flexible_spec: [{}] })).toBe('not shown here: flexible spec');
    // Unexpected shapes are not described, so they are named too.
    expect(targetingText({ genders: [], custom_audiences: 'x' })).toBe('not shown here: genders, custom audiences');
  });

  it('says how much is missing when it does not fit, and is never cut in the middle', () => {
    const cities = ['a', 'b', 'c', 'd', 'e'].map((c) => ({ key: c, name: c.repeat(30) }));
    const many = { ...FULL, geo_locations: { cities, countries: ['US'] }, flexible_spec: [{}], targeting_automation: {}, facebook_positions: ['feed'], user_os: ['iOS'], device_platforms: ['mobile'] };
    for (const action of ['CREATE', 'UPDATE']) {
      const value = row(review(action, { targeting: many }), 'Targeting')!;
      expect(value.length).toBeLessThanOrEqual(160);
      expect(value).not.toContain('…');
      expect(value).toMatch(/not shown here: 6 settings$/);
    }
  });

  it('keeps budget, targeting and status when there are more rows than fit, and says how many are missing', () => {
    const params = {
      name: 'Leads', optimization_goal: 'LINK_CLICKS', billing_event: 'IMPRESSIONS', bid_strategy: 'COST_CAP', start_time: '2027-02-01', end_time: '2027-02-28',
      promoted_object: { pixel_id: '1' }, destination_type: 'WEBSITE', pacing_type: ['standard'], bid_amount: 2, daily_budget: 10, targeting: FULL,
    };
    const r = review('CREATE', params, { ...params, bid_amount: 200, daily_budget: 1000 } as any);
    expect(r.rows).toHaveLength(10);
    expect(row(r, 'Daily budget')).toBe('$10.00');
    expect(row(r, 'Targeting')).toMatch(/^US, CA/);
    expect(row(r, 'Status')).toMatch(/^Created paused/);
    expect(r.rows[9]).toEqual({ label: 'More', value: '5 more settings are not shown here' });
    expect(row(r, 'Name')).toBeUndefined(); // the first row already has it
    expect(asChangeReview(r)).toEqual(r);
  });

  it('the approval link still opens with the longest review', () => {
    const long = 'é'.repeat(200);
    const params: any = { name: long, targeting: { geo_locations: { countries: ['US'] }, [long]: 1 } };
    for (let i = 0; i < 12; i += 1) params[`${long}${i}`] = long;
    const r = metaChangeReview({ ...base, accountName: long, action: 'UPDATE', params, minorParams: params, notes: [long, long, long] });
    const now = 1_800_000_000_000;
    const sealed = sealApprovalRequest('s', { userId: 'u'.repeat(36), previewToken: 'v1.1800000900000.' + 'x'.repeat(43), preview: '', review: r, toolName: 'meta_ads_write', exp: now + 900_000 });
    expect(openApprovalRequest('s', sealed, now)?.review).toEqual(r);
  });
});
