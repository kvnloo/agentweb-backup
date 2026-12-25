/**
 * ENG-3720 — the approval page (Databricks) says who a Meta targeting reaches, and says so when it can't show all of it.
 */
import { asChangeReview, metaChangeReview, reviewFromPreviewLines, targetingText } from '../mcp/zomaChangeReview';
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
    ['an empty list', [], 'nothing set'],
    ['empty text', '', 'nothing set'],
    ['targeting sent as text', '{"geo_locations":{"countries":["US"]}}', 'not shown here: targeting'],
    ['targeting sent as a list', [{ age_min: 25 }], 'not shown here: targeting'],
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

  it('names fewer places before it leaves out a setting', () => {
    const city = (name: string) => ({ key: '1', name, radius: 25, distance_unit: 'mile' });
    const cities = ['San Francisco', 'Los Angeles', 'San Diego', 'Sacramento', 'Fresno'].map(city);
    const text = targetingText({ geo_locations: { cities }, age_min: 25 });
    expect(text).toBe('San Francisco within 25 miles, Los Angeles within 25 miles, San Diego within 25 miles and 2 more; ages 25 and up');
    // A changed ad set has less room, because the row starts with "Replaced with: ".
    const short = targetingText({ geo_locations: { cities: cities.slice(0, 4) }, age_min: 25 }, 145);
    expect(short).toBe('San Francisco within 25 miles, Los Angeles within 25 miles and 2 more; ages 25 and up');
    expect(short.length).toBeLessThanOrEqual(145);
  });

  it('says how much is missing when it does not fit, and is never cut in the middle', () => {
    const cities = ['a', 'b', 'c', 'd', 'e'].map((c) => ({ key: c, name: c.repeat(30) }));
    const many = { ...FULL, geo_locations: { cities, countries: ['US'] }, flexible_spec: [{}], targeting_automation: {}, facebook_positions: ['feed'], user_os: ['iOS'], device_platforms: ['mobile'] };
    for (const action of ['CREATE', 'UPDATE']) {
      const value = row(review(action, { targeting: many }), 'Targeting')!;
      expect(value.length).toBeLessThanOrEqual(160);
      expect(value).not.toContain('…');
      expect(value).toContain('US, a'); // where the ads run stays, even if one more setting has to go
      expect(value).toMatch(action === 'CREATE' ? /not shown here: 6 settings$/ : /not shown here: 7 settings$/);
    }
  });

  it('always says where the ads run, also with several cities and left-out ones', () => {
    const city = (name: string, radius: number) => ({ key: name, name, radius, distance_unit: 'mile' });
    const out = { cities: [city('Berkeley', 10), city('Compton', 10)] };
    for (const n of [1, 2, 3, 4, 7]) {
      const cities = ['San Francisco', 'Los Angeles', 'San Diego', 'Sacramento', 'Fresno', 'Oakland', 'Irvine'].slice(0, n).map((c) => city(c, 25));
      const value = row(review('UPDATE', { targeting: { ...FULL, geo_locations: { cities }, excluded_geo_locations: out } }), 'Targeting')!;
      expect(value).toMatch(/^Replaced with: San Francisco within 25 miles/);
      expect(value.length).toBeLessThanOrEqual(160);
    }
  });

  it('shows every row of a long ad set, and drops none without a word when they do not fit', () => {
    const params: any = {
      name: 'Leads', optimization_goal: 'LINK_CLICKS', billing_event: 'IMPRESSIONS', bid_strategy: 'COST_CAP', start_time: '2027-02-01', end_time: '2027-02-28',
      promoted_object: { pixel_id: '1' }, destination_type: 'WEBSITE', pacing_type: ['standard'], bid_amount: 2, daily_budget: 10, targeting: FULL,
    };
    const minor = { ...params, bid_amount: 200, daily_budget: 1000 };
    const all = review('CREATE', params, minor);
    expect(all.rows).toHaveLength(14);
    expect(row(all, 'Name')).toBeUndefined(); // the first row already has it

    const extra = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`setting_${i}`, 'x'.repeat(150)]));
    const r = review('CREATE', { ...extra, ...params }, { ...extra, ...minor });
    expect(row(r, 'Daily budget')).toBe('$10.00');
    expect(row(r, 'Targeting')).toMatch(/^US, CA/);
    expect(row(r, 'Status')).toMatch(/^Created paused/);
    expect(r.rows[r.rows.length - 1]).toEqual({ label: 'More', value: `${26 - (r.rows.length - 1)} more settings are not shown here` });
    expect(asChangeReview(r)).toEqual(r);
  });

  it('keeps what a LinkedIn campaign group can spend, however many campaigns the preview lists', () => {
    const campaigns = Array.from({ length: 20 }, (_, i) => `Campaign ${60000 + i} "Extra ${i}": ACTIVE, daily budget 1.00 USD`);
    const total = 'Its 20 ACTIVE campaign(s) can start delivering and can spend up to 92.00 USD/day together; DRAFT or PAUSED ones spend only after their own ACTIVATE.';
    const r = reviewFromPreviewLines(['PREVIEW — nothing has changed yet.', 'Activate campaign group "Launch" (id 7): PAUSED → ACTIVE', ...campaigns, total]);
    expect(r.notes[0]).toBe(campaigns[0]);
    expect(r.notes).toContain(total);
    expect(r.notes[r.notes.length - 1]).toBe(`${21 - (r.notes.length - 1)} more lines are not shown here. Ask your assistant for the full preview.`);
    expect(asChangeReview(r)).toEqual(r);
    // Four short notes all fit; before, the fourth was dropped.
    expect(reviewFromPreviewLines(['Title', 'one', 'two', 'three', 'four']).notes).toEqual(['one', 'two', 'three', 'four']);
  });

  it('the approval link still opens with the longest review', () => {
    const long = '中'.repeat(400);
    const params: any = { name: long, targeting: { geo_locations: { countries: ['US'] }, [long]: 1 } };
    for (let i = 0; i < 30; i += 1) params[`${long}${i}`] = long;
    const r = metaChangeReview({ ...base, accountName: long, action: 'UPDATE', params, minorParams: params, notes: Array(9).fill(long) });
    const now = 1_800_000_000_000;
    const sealed = sealApprovalRequest('s', { userId: 'u'.repeat(36), previewToken: 'v1.1800000900000.' + 'x'.repeat(43), preview: '', review: r, toolName: 'meta_ads_write', exp: now + 900_000 });
    expect(openApprovalRequest('s', sealed, now)?.review).toEqual(r);
  });
});
