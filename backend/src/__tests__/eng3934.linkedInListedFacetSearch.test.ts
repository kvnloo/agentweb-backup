/**
 * ENG-3934: a targeting search with text in a facet that is a fixed list. LinkedIn only lists these, so the
 * text is applied to the list. Checked on the request that goes to LinkedIn and on the answer.
 */
const mockAxios = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: (...args: any[]) => mockAxios(...args) }));

import { searchTargetingEntities } from '../services/linkedInAdsService';

const facet = (name: string) => `urn:li:adTargetingFacet:${name}`;
const ROWS = ['Software Development', 'Hospitals', 'Embedded Software Products'].map((name, i) => ({ urn: `urn:li:x:${i}`, name }));
const LISTED = ['staffCountRanges', 'seniorities', 'industries', 'jobFunctions', 'genders', 'ageRanges', 'interfaceLocales', 'yearsOfExperienceRanges'];
const names = (r: any) => r.data.elements.map((e: any) => e.name);
const search = (name: string, query?: string) => searchTargetingEntities('t', { facet_urn: facet(name), query });

beforeEach(() => {
  mockAxios.mockReset();
  mockAxios.mockResolvedValue({ data: { elements: ROWS, paging: { start: 0 } }, status: 200, headers: {} });
});

it.each(LISTED)('%s: is listed, not searched by text, and only the names with the text come back', async (name) => {
  const result = await search(name, 'software');
  expect(mockAxios.mock.calls[0][0].url).toContain(`q=adTargetingFacet&facet=${encodeURIComponent(facet(name))}`);
  expect(names(result)).toEqual(['Software Development', 'Embedded Software Products']);
});

it('gives the whole list when no name has the text', async () => {
  expect(names(await search('industries', 'SaaS'))).toEqual(ROWS.map((r) => r.name));
});

it('finds the text only at the start of a word, so IT does not answer with Quality and leave out Information Technology', async () => {
  const rows = ['Community and Social Services', 'Information Technology', 'Quality Assurance'].map((name) => ({ name }));
  mockAxios.mockResolvedValue({ data: { elements: rows }, status: 200, headers: {} });
  expect(names(await search('jobFunctions', 'IT'))).toEqual(rows.map((r) => r.name));
  expect(names(await search('jobFunctions', 'tech'))).toEqual(['Information Technology']);
});

it('gives the whole list without a text', async () => {
  expect(names(await search('industries'))).toEqual(ROWS.map((r) => r.name));
});

it('leaves the answer of a text search in another facet as LinkedIn gave it', async () => {
  const result = await search('titles', 'cto');
  expect(mockAxios.mock.calls[0][0].url).toContain('q=typeahead');
  expect(names(result)).toEqual(ROWS.map((r) => r.name));
});

it('passes on an answer without a list, and a failed call', async () => {
  mockAxios.mockResolvedValueOnce({ data: {}, status: 200, headers: {} });
  expect((await search('industries', 'software')).data?.elements).toBeUndefined();
  mockAxios.mockRejectedValueOnce(Object.assign(new Error('x'), { response: { status: 400, data: { message: 'no' }, headers: {} } }));
  expect((await search('industries', 'software')).success).toBe(false);
});
