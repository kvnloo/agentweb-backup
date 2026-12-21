/**
 * US leads: a US time zone abbreviation, or a single-zone US state, gives the lead's zone. Only for leads known to be in the US; a country that is not
 * the US always wins; any other abbreviation is unknown (the sequence zone is used).
 */
import { usAbbreviationZone, usStateZone } from '../leadUsTimezone';
import { recipientTimezoneOf, sendWindowDecision } from '../dripSendWindowSetting';

const us = { customFields: { country: 'United States' } };

describe('usAbbreviationZone', () => {
  it.each([
    ['EST', 'America/New_York'], ['EDT', 'America/New_York'], ['ET', 'America/New_York'],
    ['CST', 'America/Chicago'], ['CDT', 'America/Chicago'], ['CT', 'America/Chicago'],
    ['MST', 'America/Denver'], ['MDT', 'America/Denver'], ['MT', 'America/Denver'],
    ['PST', 'America/Los_Angeles'], ['PDT', 'America/Los_Angeles'], ['PT', 'America/Los_Angeles'],
    ['AKST', 'America/Anchorage'], ['AKDT', 'America/Anchorage'], ['HST', 'Pacific/Honolulu'],
    [' pst ', 'America/Los_Angeles'],
  ])('%s for a US lead → %s', (abbr, zone) => {
    expect(usAbbreviationZone(abbr, us)).toBe(zone);
  });

  it('Mountain time in Arizona is Phoenix (no summer time); elsewhere Denver', () => {
    expect(usAbbreviationZone('MST', { state: 'Arizona' })).toBe('America/Phoenix');
    expect(usAbbreviationZone('MT', { customFields: { state: 'AZ', country: 'USA' } })).toBe('America/Phoenix');
    expect(usAbbreviationZone('MST', { customFields: { location: 'Phoenix, AZ 85001' } })).toBe('America/Phoenix');
    expect(usAbbreviationZone('MST', { state: 'Colorado' })).toBe('America/Denver');
    expect(usAbbreviationZone('PST', { state: 'Arizona' })).toBe('America/Los_Angeles'); // only Mountain time is changed
  });

  it('is US when the country says so, or the state is a US state, or a location ends in the US or a state', () => {
    for (const lead of [
      { country: 'USA' }, { country: 'U.S.' }, { customFields: { Country: 'united states of america' } }, { state: 'TX' },
      { customFields: { location: 'Austin, Texas, United States' } }, { customFields: { location: 'Austin, TX' } }, { customFields: { location: 'Austin, Texas' } },
    ]) expect(usAbbreviationZone('CST', lead)).toBe('America/Chicago');
  });

  it('a lead outside the US, or of unknown country, gets no zone from an abbreviation', () => {
    for (const lead of [
      {}, null, { country: 'China' }, { customFields: { country: 'Canada', state: 'WA' } }, // a non-US country wins over a US-looking state
      { customFields: { location: 'Perth, WA, Australia' } }, { customFields: { location: 'Tbilisi, Georgia' } }, { customFields: { location: 'Paris, France' } },
    ]) expect(usAbbreviationZone('CST', lead)).toBeNull();
  });

  it.each(['GMT', 'IST', 'BST', 'CET', 'UTC', 'AEST', 'Eastern', 'EST5EDT'])('%s is not a US abbreviation, even for a US lead', (abbr) => {
    expect(usAbbreviationZone(abbr, us)).toBeNull();
  });
});

describe('usStateZone', () => {
  it.each([
    [{ state: 'New York' }, 'America/New_York'], [{ state: 'CA' }, 'America/Los_Angeles'], [{ customFields: { state: 'illinois' } }, 'America/Chicago'],
    [{ state: 'Arizona' }, 'America/Phoenix'], [{ state: 'HI' }, 'Pacific/Honolulu'], [{ state: 'Georgia' }, 'America/New_York'],
    [{ customFields: { location: 'Boston, MA, USA' } }, 'America/New_York'], [{ customFields: { location: 'Denver, Colorado' } }, 'America/Denver'],
  ])('%j → %s', (lead, zone) => {
    expect(usStateZone(lead)).toBe(zone);
  });

  it.each([['Texas'], ['Florida'], ['Indiana'], ['Kentucky'], ['Tennessee'], ['Michigan'], ['Alaska'], ['Oregon'], ['Idaho'], ['Nevada'], ['Kansas'],
    ['Nebraska'], ['North Dakota'], ['South Dakota']])('%s spans more than one zone → none', (state) => {
    expect(usStateZone({ state })).toBeNull();
  });

  it('no state, a non-US country, or a location that names another country → none', () => {
    expect(usStateZone({})).toBeNull();
    expect(usStateZone({ country: 'Canada', state: 'NY' })).toBeNull();
    expect(usStateZone({ customFields: { location: 'Tbilisi, Georgia' } })).toBeNull();
    expect(usStateZone({ customFields: { location: 'Perth, WA, Australia' } })).toBeNull();
  });
});

describe('recipientTimezoneOf order: place name, then US abbreviation, then US state', () => {
  it('a place name wins over an abbreviation and a state', () => {
    expect(recipientTimezoneOf({ timezone: 'Europe/London', state: 'CA', customFields: { time_zone: 'EST' } })).toBe('Europe/London');
  });
  it('a US abbreviation wins over the state', () => {
    expect(recipientTimezoneOf({ state: 'CA', customFields: { time_zone: 'EST' } })).toBe('America/New_York');
  });
  it('no usable zone field: the single-zone state', () => {
    expect(recipientTimezoneOf({ state: 'WA', customFields: { time_zone: 'GMT' } })).toBe('America/Los_Angeles');
    expect(recipientTimezoneOf({ state: 'TX', customFields: { time_zone: 'GMT' } })).toBeNull(); // Texas is split
  });
  it('the window is read on the mapped zone: 10:00 New York, a PST lead in the US is outside 9-17 (07:00 there)', () => {
    const w: any = { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 17, timezone: 'America/New_York', timezoneMode: 'recipient' };
    const at = new Date('2026-12-21T15:00:00Z');
    expect(sendWindowDecision(w, { country: 'US', customFields: { time_zone: 'PST' } }, at)).toMatchObject({ inside: false, timezone: 'America/Los_Angeles' });
    expect(sendWindowDecision(w, { country: 'China', customFields: { time_zone: 'CST' } }, at)).toMatchObject({ inside: true, timezone: 'America/New_York' });
  });
});
