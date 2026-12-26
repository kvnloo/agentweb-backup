/** ENG-3824: when the ads or the model can't be read, the benchmark says that, and not that the ads have no website. */
const callLLM = jest.fn();
jest.mock('../services/agentModeService', () => ({ agentModeService: { callLLM: (...a: any[]) => callLLM(...a) } }));

import { classifyFromAdDestinations, runZomaIndustryBenchmark } from '../mcp/zomaIndustryBenchmark';
import { BENCHMARK_INDUSTRIES } from '../mcp/zomaIndustryBenchmarks';
import type { ZomaAdsReport } from '../mcp/zomaAdsReport';

const TOKEN = 'SECRET-TOKEN';
const account: any = { config: { access_token: TOKEN } };
const report: ZomaAdsReport = {
  account_id: '123', currency: 'USD', level: 'account', date_range: { preset: 'last_30d' }, conversion_event: 'lead', rows: [], summary: '',
  totals: { spend: 500, impressions: 1000, clicks: 50, ctr: 5, cpc: 10, conversions: 10, conversion_value: 0, roas: null },
};
const answer = (status: number, body: unknown) => async () => ({ ok: status < 400, status, json: async () => body }) as any;
const ads = answer(200, { data: [{ link_url: 'https://homes.example/a' }] });

describe('ENG-3824 industry benchmark without a named industry', () => {
  const realFetch = global.fetch;
  let logged: jest.SpyInstance;
  beforeEach(() => {
    callLLM.mockReset();
    logged = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    global.fetch = realFetch;
    logged.mockRestore();
  });

  const run = async (fetchImpl: () => Promise<any>, from = account) => {
    global.fetch = jest.fn(fetchImpl) as any;
    const r = await runZomaIndustryBenchmark(from, '123', 'u1', {}, { runReport: async () => report, classifyIndustry: classifyFromAdDestinations });
    expect(JSON.stringify([r, logged.mock.calls])).not.toContain(TOKEN);
    expect(r).toMatchObject({ industry: null, industry_benchmark: 'N/A', customer: { cpa: 50 } });
    expect(r.industry_note).toMatch(/Tell me your industry \(one of: /);
    expect(r.summary).toContain(r.industry_note);
    return r.industry_note;
  };

  it.each<[string, () => Promise<any>, string]>([
    ['Meta refuses the read', answer(400, { error: { code: 190, message: `Session expired ${TOKEN}` } }), 'HTTP 400, Meta code 190'],
    ['Meta answers without a list', answer(200, {}), 'no list in the answer'],
    ['the answer is not JSON', async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('<html>'); } }), 'SyntaxError'],
    ['the request fails', async () => { throw new Error(`timeout ?access_token=${TOKEN}`); }, 'Error'],
  ])('says the ads could not be read when %s, and logs why', async (_, fetchImpl, why) => {
    expect(await run(fetchImpl)).toMatch(/^Your industry could not be determined: your ads could not be read from Meta\. /);
    expect(logged.mock.calls).toEqual([[`[zoma_industry_benchmark] ads of act_123 could not be read: ${why}`]]);
    expect(callLLM).not.toHaveBeenCalled();
  });

  it('says the same without a usable token', async () => {
    expect(await run(ads, { config: {} })).toMatch(/your ads could not be read from Meta/);
  });

  it('says the check of the website failed when the model call fails', async () => {
    callLLM.mockRejectedValue(new Error('down'));
    expect(await run(ads)).toMatch(/^Your industry could not be determined: the check of homes\.example, the website your ads link to, failed\. /);
  });

  it('keeps the old notes when the ads were read', async () => {
    expect(await run(answer(200, { data: [] }))).toMatch(/^Your industry could not be determined \(no ad destination website found\)\. /);
    callLLM.mockResolvedValue({ choices: [{ message: { content: 'unknown' } }] });
    expect(await run(ads)).toMatch(/^Your industry could not be determined from homes\.example\. /);
  });

  it('names the industry and the website when the ads are read and the model finds one', async () => {
    global.fetch = jest.fn(ads) as any;
    const industry = BENCHMARK_INDUSTRIES[0];
    callLLM.mockResolvedValue({ choices: [{ message: { content: industry } }] });
    const r = await runZomaIndustryBenchmark(account, '123', 'u1', {}, { runReport: async () => report, classifyIndustry: classifyFromAdDestinations });
    expect(r.industry).toBe(industry);
    expect(r.industry_note).toMatch(/classified from your ads' destination \(homes\.example\)/);
    // The note names a website only because this request, and no other, returned an ad that links to it.
    expect((global.fetch as jest.Mock).mock.calls.map(([url]) => new URL(url).pathname)).toEqual([expect.stringMatching(/\/act_123\/adcreatives$/)]);
  });
});
