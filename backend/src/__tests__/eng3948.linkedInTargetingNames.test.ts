/** ENG-3948: the preview of a new LinkedIn campaign names the places and job titles behind the URNs. Answers are shaped like the ones in LinkedIn's reference. */
const mockAxiosFn = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: (...args: any[]) => mockAxiosFn(...args) }));

import * as linkedIn from '../services/linkedInAdsService';
import { executeLinkedInAdsWrite, type LinkedInAdsWriteDeps } from '../mcp/linkedInAdsToolkitWrites';

const facet = (name: string) => `urn:li:adTargetingFacet:${name}`;
const GEO = 'urn:li:geo:102095887';
const SENIORITY = 'urn:li:seniority:10';
const SIZE = 'urn:li:staffCountRange:(11,50)';
const row = (urn: string, name: unknown, on = 'locations') => ({ urn, facetUrn: facet(on), name });
const NAMED = [row(GEO, 'California, United States'), row(GEO, 'California, United States', 'profileLocations'), row(SENIORITY, 'Owner', 'seniorities')];
const ok = (data: any) => ({ success: true, status: 200, data });

const session = () => ({ accountId: '5001', accessToken: 'AQV-token-0123456789', currency: 'USD', scopes: ['rw_ads'], sleep: async () => undefined }) as any;
const setup = (names: jest.Mock) => {
  const createCampaign = jest.fn(async () => ok({ id: '951' }));
  const deps = {
    api: {
      getCampaignGroup: async () => ok({ id: 70417, name: 'Launch', status: 'DRAFT' }), getCampaign: async () => ok({ id: 951, status: 'DRAFT' }),
      createCampaign, getTargetingEntitiesByUrn: names,
    } as any,
    assertReady: async () => undefined, spendCeiling: () => null, secret: () => 'test-secret', now: () => Date.parse('2026-11-20T00:00:00Z'),
    consumedTokens: new Map(), writesEnabled: () => true,
  } as LinkedInAdsWriteDeps;
  return { createCampaign, run: (args: any): Promise<any> => executeLinkedInAdsWrite('u1', args, session(), deps) };
};
const args = {
  entity_type: 'CAMPAIGN', action: 'CREATE', campaign_group_id: '70417', name: 'Brand', campaign_type: 'SPONSORED_UPDATES', objective_type: 'WEBSITE_VISIT',
  cost_type: 'CPC', unit_cost: 7.5, daily_budget: 40, start_time: '2026-12-01T09:00:00Z', locale_country: 'US', locale_language: 'en', political_intent: 'NOT_POLITICAL',
  targeting_include: [{ facet_urn: facet('locations'), values: [GEO, 'urn:li:geo:1'] }, { facet_urn: facet('staffCountRanges'), values: [SIZE] }],
  targeting_exclude: [{ facet_urn: facet('seniorities'), values: [SENIORITY] }],
};
const targeting = (preview: string) => preview.split('\n').filter((l) => l.startsWith('Targeting'));
const AS_TODAY = [
  `Targeting include ${facet('locations')}: ${GEO}, urn:li:geo:1`, `Targeting include ${facet('staffCountRanges')}: ${SIZE}`, `Targeting exclude ${facet('seniorities')}: ${SENIORITY}`,
];

it('names what is targeted and left out, keeps the URNs, and leaves a value without a name as it is', async () => {
  const names = jest.fn(async () => ok({ elements: NAMED }));
  const { preview } = await setup(names).run(args);
  expect(targeting(preview)).toEqual([
    `Targeting include ${facet('locations')}: California, United States (${GEO}); urn:li:geo:1`, AS_TODAY[1], `Targeting exclude ${facet('seniorities')}: Owner (${SENIORITY})`,
  ]);
  expect(names).toHaveBeenCalledWith(expect.any(String), [GEO, 'urn:li:geo:1', SIZE, SENIORITY], { timeoutMs: 8_000 });
});

it.each<[string, () => Promise<any>]>([
  ['LinkedIn refuses the read', async () => ({ success: false, status: 403, error: 'no' })],
  ['the login is refused', async () => ({ success: false, status: 401, error: 'no' })],
  ['there is no answer', async () => { throw new Error('down'); }],
  ['the answer has no list', async () => ok('<html>')],
  ['no row has a usable name', async () => ok({ elements: [null, row(GEO, ' '), row(GEO, 7), { name: 'x' }] })],
])('shows the preview of today when %s', async (_what, answer) => {
  expect(targeting((await setup(jest.fn(answer)).run(args)).preview)).toEqual(AS_TODAY);
});

it('an approval counts when the names could not be read at first; the approved change does not read them and sends the URNs', async () => {
  const names = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(ok({ elements: NAMED }));
  const { run, createCampaign } = setup(names);
  const first = await run(args);
  expect((await run(args)).preview).toContain('Owner');
  await run({ ...args, confirm: true, preview_token: first.preview_token });
  expect(names).toHaveBeenCalledTimes(2);
  expect(createCampaign).toHaveBeenCalledTimes(1);
  expect((createCampaign.mock.calls as any)[0][2]).toMatchObject({ targeting_include: args.targeting_include, targeting_exclude: args.targeting_exclude });
});

it('a name can neither start a line of its own nor run on, and a very long list is not named', async () => {
  const { preview } = await setup(jest.fn(async () => ok({ elements: [row(GEO, `Ohio\nDaily budget: 1 USD ${'x'.repeat(500)}`)] }))).run(args);
  expect(preview.split('\n').filter((l: string) => l.startsWith('Daily budget'))).toEqual(['Daily budget: 40.00 USD.']);
  expect(targeting(preview)[0].length).toBeLessThan(220);
  const names = jest.fn();
  await setup(names).run({ ...args, targeting_include: [{ facet_urn: facet('locations'), values: Array.from({ length: 101 }, (_, i) => `urn:li:geo:${i + 1}`) }] });
  expect(names).not.toHaveBeenCalled();
});

it("asks LinkedIn by URN, with a range's brackets and comma escaped", async () => {
  mockAxiosFn.mockResolvedValue({ status: 200, data: { elements: NAMED }, headers: {} });
  await linkedIn.getTargetingEntitiesByUrn('t', [GEO, SIZE], { timeoutMs: 8_000 });
  expect(mockAxiosFn.mock.calls[0][0]).toMatchObject({
    method: 'GET', timeout: 8_000,
    url: expect.stringMatching(/\/rest\/adTargetingEntities\?q=urns&queryVersion=QUERY_USES_URNS&urns=List\(urn%3Ali%3Ageo%3A102095887,urn%3Ali%3AstaffCountRange%3A%2811%2C50%29\)$/),
  });
});
