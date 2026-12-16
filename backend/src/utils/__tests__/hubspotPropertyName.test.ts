import { normalizeHubSpotPropertyName } from '../hubspotPropertyName';

describe('normalizeHubSpotPropertyName', () => {
  it.each([
    ['Sample One', 'sample_one'],
    ['Job-Title', 'job_title'],
    ['  Lead  Score ', 'lead_score'],
    ['FIRSTNAME', 'firstname'],
    ['sample_two', 'sample_two'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizeHubSpotPropertyName(input)).toBe(expected);
  });

  it('leaves a name that already is a valid internal name exactly as it is', () => {
    for (const name of ['utm__source', 'hs_lead_status', 'a1_b2', 'x_']) expect(normalizeHubSpotPropertyName(name)).toBe(name);
  });

  it('a valid name in another letter case is only lowercased, not reshaped', () => {
    expect(normalizeHubSpotPropertyName('Utm__Source')).toBe('utm__source');
    expect(normalizeHubSpotPropertyName('Company_Size__Employees_')).toBe('company_size__employees_');
  });
});
