/**
 * A US lead's time zone when its record has no place name for it: a US time zone abbreviation (what enrichment writes into time_zone, e.g. 'EST'),
 * or its US state when the whole state keeps one zone. Pure, no I/O. Used by the send window (dripSendWindowSetting.recipientTimezoneOf).
 *
 * An abbreviation is only trusted for a lead known to be in the US (its country says so, or its state is a US state): 'CST' is also China and Cuba,
 * 'IST' India, Ireland and Israel, so for anyone else it means "unknown" and the sequence's own zone is used. A country that is not the US always wins
 * over a state that looks like one.
 */

const ABBREVIATIONS: Record<string, string> = {
  est: 'America/New_York', edt: 'America/New_York', et: 'America/New_York',
  cst: 'America/Chicago', cdt: 'America/Chicago', ct: 'America/Chicago',
  mst: 'America/Denver', mdt: 'America/Denver', mt: 'America/Denver',
  pst: 'America/Los_Angeles', pdt: 'America/Los_Angeles', pt: 'America/Los_Angeles',
  akst: 'America/Anchorage', akdt: 'America/Anchorage',
  hst: 'Pacific/Honolulu',
};
const MOUNTAIN = new Set(['mst', 'mdt', 'mt']);

/** Code → [name, zone when the whole state keeps one zone (null: split between zones)]. */
const STATES: Record<string, [string, string | null]> = {
  AL: ['Alabama', 'America/Chicago'], AK: ['Alaska', null], AZ: ['Arizona', 'America/Phoenix'], AR: ['Arkansas', 'America/Chicago'],
  CA: ['California', 'America/Los_Angeles'], CO: ['Colorado', 'America/Denver'], CT: ['Connecticut', 'America/New_York'],
  DE: ['Delaware', 'America/New_York'], DC: ['District of Columbia', 'America/New_York'], FL: ['Florida', null], GA: ['Georgia', 'America/New_York'],
  HI: ['Hawaii', 'Pacific/Honolulu'], ID: ['Idaho', null], IL: ['Illinois', 'America/Chicago'], IN: ['Indiana', null], IA: ['Iowa', 'America/Chicago'],
  KS: ['Kansas', null], KY: ['Kentucky', null], LA: ['Louisiana', 'America/Chicago'], ME: ['Maine', 'America/New_York'],
  MD: ['Maryland', 'America/New_York'], MA: ['Massachusetts', 'America/New_York'], MI: ['Michigan', null], MN: ['Minnesota', 'America/Chicago'],
  MS: ['Mississippi', 'America/Chicago'], MO: ['Missouri', 'America/Chicago'], MT: ['Montana', 'America/Denver'], NE: ['Nebraska', null],
  NV: ['Nevada', null], NH: ['New Hampshire', 'America/New_York'], NJ: ['New Jersey', 'America/New_York'], NM: ['New Mexico', 'America/Denver'],
  NY: ['New York', 'America/New_York'], NC: ['North Carolina', 'America/New_York'], ND: ['North Dakota', null], OH: ['Ohio', 'America/New_York'],
  OK: ['Oklahoma', 'America/Chicago'], OR: ['Oregon', null], PA: ['Pennsylvania', 'America/New_York'], RI: ['Rhode Island', 'America/New_York'],
  SC: ['South Carolina', 'America/New_York'], SD: ['South Dakota', null], TN: ['Tennessee', null], TX: ['Texas', null],
  UT: ['Utah', 'America/Denver'], VT: ['Vermont', 'America/New_York'], VA: ['Virginia', 'America/New_York'], WA: ['Washington', 'America/Los_Angeles'],
  WV: ['West Virginia', 'America/New_York'], WI: ['Wisconsin', 'America/Chicago'], WY: ['Wyoming', 'America/Denver'],
};
const STATE_BY_NAME = new Map(Object.entries(STATES).map(([code, [name]]) => [name.toLowerCase(), code]));
const US_NAMES = new Set(['us', 'usa', 'u.s.', 'u.s.a.', 'u.s', 'u.s.a', 'united states', 'united states of america']);

const norm = (v: unknown): string => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '');

/** A field of the lead or its custom fields (own keys only, the key's case ignored). */
function field(lead: any, names: string[]): string {
  if (!lead || typeof lead !== 'object') return '';
  const cf = lead.customFields && typeof lead.customFields === 'object' && !Array.isArray(lead.customFields) ? lead.customFields : {};
  for (const source of [lead, cf]) {
    for (const key of Object.keys(source)) {
      if (names.includes(key.toLowerCase())) {
        const v = norm(source[key]);
        if (v) return v;
      }
    }
  }
  return '';
}

/** 'CA', 'California', 'CA 94105' → 'CA'; anything else → null. */
function stateCode(raw: string): string | null {
  const s = raw.trim();
  const zip = /^([A-Za-z]{2})\s+\d{5}(?:-\d{4})?$/.exec(s);
  const code = (zip ? zip[1] : s).toUpperCase();
  if (code.length === 2 && STATES[code]) return code;
  return STATE_BY_NAME.get(s.toLowerCase()) ?? null;
}

type Where = { us: boolean; state: string | null };

/**
 * Whether the lead is in the US, and its state: from country and state fields, else from a 'City, State, Country' location. A location's last part is
 * the country ('…, United States'), or the state when no country is written ('Austin, TX 78701', 'Austin, Texas'); any other last part is taken as a
 * country that is not the US ('Perth, WA, Australia'). 'Georgia' alone is never read as the US state (it is also a country).
 */
function whereIs(lead: any): Where {
  const country = field(lead, ['country', 'country_name', 'countryname']).toLowerCase();
  if (country && !US_NAMES.has(country)) return { us: false, state: null };
  const explicit = field(lead, ['state', 'state_code', 'statecode', 'province']);
  let state = explicit ? stateCode(explicit) : null;
  let us = US_NAMES.has(country);
  if (!state) {
    const parts = field(lead, ['location']).split(',').map((p) => p.trim()).filter(Boolean);
    const last = parts[parts.length - 1] ?? '';
    if (US_NAMES.has(last.toLowerCase())) {
      us = true;
      for (const p of parts.slice(0, -1).reverse()) { const code = stateCode(p); if (code) { state = code; break; } }
    } else if (last && (parts.length > 1 || stateCode(last))) {
      const code = last.toLowerCase() === 'georgia' ? null : stateCode(last);
      if (code) state = code;
      else if (!country && parts.length > 1) return { us: false, state: null }; // a country that is not the US
    }
  }
  return { us: us || state !== null, state };
}

/**
 * The zone a US time zone abbreviation names for this lead, or null: not a US abbreviation, or the lead is not known to be in the US. Mountain time in
 * Arizona is America/Phoenix (no summer time).
 */
export function usAbbreviationZone(value: unknown, lead: unknown): string | null {
  const abbr = norm(value).toLowerCase();
  const zone = ABBREVIATIONS[abbr];
  if (!zone) return null;
  const where = whereIs(lead);
  if (!where.us) return null;
  if (MOUNTAIN.has(abbr) && where.state === 'AZ') return 'America/Phoenix';
  return zone;
}

/** The zone of the lead's US state when the whole state keeps one zone, or null (no state, a split state, or a country that is not the US). */
export function usStateZone(lead: unknown): string | null {
  const where = whereIs(lead);
  return where.state ? STATES[where.state][1] : null;
}
