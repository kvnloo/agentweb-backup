/**
 * ENG-3722: a Google Ads report takes campaign_ids as text or numbers too, and never reports on every campaign when the
 * value can't be used. Real manifest, handler and service; only the login and Google's answers are fake.
 */
import { executeGoogleToolkitRead } from '../googleToolkitManifest';
import { googleAdsService } from '../../services/googleAdsService';

const service = googleAdsService as any;
let queries: string[];

beforeEach(() => {
  queries = [];
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(service, 'getAccountCredentials').mockResolvedValue({ accessToken: 't', currency: 'USD' });
  jest.spyOn(service, 'search').mockImplementation(async (...args: unknown[]) => {
    const query = String(args[2]);
    queries.push(query);
    return query.includes('FROM customer') ? [{ customer: { timeZone: 'UTC', currencyCode: 'USD' } }] : [];
  });
});
afterEach(() => jest.restoreAllMocks());

/** What each campaign query asked Google for: the ids between the brackets, or 'every campaign'. */
async function askedFor(mode: string, campaign_ids: unknown): Promise<string[]> {
  await executeGoogleToolkitRead('call_google_ads_reporting_api', { customer_id: '1', mode, campaign_ids }, { userId: 'u1' });
  return queries.filter((q) => / FROM campaign /.test(q)).map((q) => /campaign\.id IN \((.*?)\)/.exec(q)?.[1] ?? 'every campaign');
}

describe.each(['dashboard', 'serving_chain'])('%s', (mode) => {
  it.each([
    ['a list', ['11', '22'], '11,22'],
    ['a list of numbers', [11, 22], '11,22'],
    ['one id as text', '11', '11'],
    ['ids with commas', '11, 22', '11,22'],
    ['JSON text', '["11","22"]', '11,22'],
    ['JSON text with numbers', '[11,22]', '11,22'],
    ['a list with all ids in one text', ['11,22'], '11,22'],
    ['a number', 11, '11'],
  ])('asks Google for the campaigns in %s', async (_name, value, expected) => {
    expect((await askedFor(mode, value))[0]).toBe(expected);
  });

  it('asks for every campaign when the filter is missing', async () => {
    expect((await askedFor(mode, undefined))[0]).toBe('every campaign');
  });

  it.each([[{ 0: '11' }], [true], ['abc']])('does not report on every campaign for %j', async (value) => {
    expect(await askedFor(mode, value)).not.toContain('every campaign');
  });
});

it('keeps an empty list as no filter in the dashboard', async () => {
  expect(await askedFor('dashboard', [])).toEqual(['every campaign']);
});
