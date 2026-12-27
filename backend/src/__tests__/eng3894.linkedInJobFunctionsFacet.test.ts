/**
 * ENG-3894: LinkedIn refuses the targeting facet `functions`; its name is `jobFunctions`, and it can
 * only be listed, not searched by text. Checked on the request that goes to LinkedIn.
 */
const mockAxios = jest.fn();
jest.mock('axios', () => {
  const fn = (...args: any[]) => mockAxios(...args);
  return { __esModule: true, default: fn };
});

import { createCampaign, getAudienceCount, resolveTargetingCriteria, searchTargetingEntities } from '../services/linkedInAdsService';
import { validateTargetingClauses } from '../mcp/linkedInAdsToolkitManifest';
import { checkReadArgs } from '../routes/emmaLinkedInAdsReadRoutes';

const facet = (name: string) => `urn:li:adTargetingFacet:${name}`;
const IT = 'urn:li:function:13';
const SALES = 'urn:li:function:25';
const sentUrl = () => mockAxios.mock.calls[0][0].url as string;

beforeEach(() => {
  mockAxios.mockReset();
  mockAxios.mockResolvedValue({ data: { elements: [] }, status: 200, headers: {} });
});

describe('TARGETING SEARCH', () => {
  it.each(['functions', 'jobFunctions'])('%s with a query lists all job functions, because LinkedIn has no text search for them', async (name) => {
    await searchTargetingEntities('t', { facet_urn: facet(name), query: 'engineering' });
    expect(sentUrl()).toContain(`q=adTargetingFacet&facet=${encodeURIComponent(facet('jobFunctions'))}`);
    expect(sentUrl()).not.toContain('typeahead');
  });

  it('jobTitles is still searched by text as titles', async () => {
    await searchTargetingEntities('t', { facet_urn: facet('jobTitles'), query: 'cto' });
    expect(sentUrl()).toContain(`q=typeahead&facet=${encodeURIComponent(facet('titles'))}&query=cto`);
  });
});

describe('audience estimate and new campaign', () => {
  const shapes: Array<[string, Record<string, any>]> = [
    ['targeting_include / targeting_exclude', {
      targeting_include: [{ facet_urn: facet('functions'), values: [IT] }],
      targeting_exclude: [{ facet_urn: facet('jobTitles'), values: ['urn:li:title:1'] }],
    }],
    ['a raw object', {
      targeting_criteria: { include: { and: [{ or: { [facet('functions')]: [IT] } }] }, exclude: { or: { [facet('jobTitles')]: ['urn:li:title:1'] } } },
    }],
    ['a raw object with lists', {
      targeting_criteria: { include: { and: [{ or: [{ [facet('functions')]: [IT] }] }] }, exclude: { or: [{ [facet('jobTitles')]: ['urn:li:title:1'] }] } },
    }],
  ];
  const expected = {
    include: { and: [{ or: { [facet('jobFunctions')]: [IT] } }] },
    exclude: { or: { [facet('titles')]: ['urn:li:title:1'] } },
  };

  it.each(shapes)('%s: LinkedIn gets the names it takes', async (_name, params) => {
    await getAudienceCount('t', resolveTargetingCriteria(params));
    expect(sentUrl()).toContain(encodeURIComponent(facet('jobFunctions')));
    expect(sentUrl()).not.toContain(encodeURIComponent(facet('functions')));

    mockAxios.mockClear();
    await createCampaign('t', '1', { name: 'n', ...params });
    expect(mockAxios.mock.calls[0][0].data.targetingCriteria).toEqual(expected);
  });

  it('exclusions under both names are joined, so neither is lost', () => {
    const include = [{ facet_urn: facet('locations'), values: ['urn:li:geo:1'] }];
    const joined = { or: { [facet('jobFunctions')]: [IT, SALES] } };
    expect(resolveTargetingCriteria({
      targeting_include: include,
      targeting_exclude: [{ facet_urn: facet('jobFunctions'), values: [IT] }, { facet_urn: facet('functions'), values: [SALES] }],
    }).exclude).toEqual(joined);
    expect(resolveTargetingCriteria({
      targeting_criteria: { exclude: { or: { [facet('jobFunctions')]: [IT], [facet('functions')]: [SALES] } } },
    }).exclude).toEqual(joined);
  });

  it('other facets are sent as given', () => {
    const criteria = { include: { and: [{ or: { [facet('locations')]: ['urn:li:geo:1'], [facet('skills')]: ['urn:li:skill:2'] } }] } };
    expect(resolveTargetingCriteria({ targeting_criteria: criteria })).toEqual(criteria);
  });
});

it('Zoma: the checked targeting, which a write preview shows, has the name that is sent', () => {
  expect(validateTargetingClauses([{ facet_urn: facet('functions'), values: [IT] }], 'targeting_include', { required: true }))
    .toEqual([{ facet_urn: facet('jobFunctions'), values: [IT] }]);
});

it('outside agents: one facet under both names is refused as given twice, because two entries must both match', () => {
  const estimate = (names: string[]) => checkReadArgs({
    entity_type: 'TARGETING', action: 'ESTIMATE_REACH', account_id: '1',
    params: { targeting_include: names.map((name, i) => ({ facet_urn: facet(name), values: [`urn:li:function:${i + 1}`] })) },
  });
  expect(() => estimate(['functions', 'jobFunctions'])).toThrow(/has the facet urn:li:adTargetingFacet:jobFunctions twice/);
  expect(estimate(['functions']).params.targeting_include).toEqual([{ facet_urn: facet('jobFunctions'), values: ['urn:li:function:1'] }]);
});
