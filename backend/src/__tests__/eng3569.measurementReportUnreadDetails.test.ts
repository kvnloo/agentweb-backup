/**
 * ENG-3569 — the measurement report does not judge a campaign on facts it could not read.
 * Meta answers each read of the report separately, so one can fail or come back without a list. Mock-only.
 */
jest.mock('../services/db', () => ({ userDb: {} }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn(async () => []) }));

import { buildZomaMeasurementReport, renderMeasurementReportHtml, type MeasurementReportDeps } from '../mcp/zomaMeasurementReport';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-20T15:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const account: any = { platform: 'meta', account_id: 'act_111', config: { access_token: 'token', ad_account_id: '111' } };
const NOT_CHECKED = 'Its objective and start date could not be checked: not judged on conversions.';

const row = (campaign_id: string, campaign_name: string, spend: number, conversions: number) =>
  ({ campaign_id, campaign_name, spend, impressions: 1000, clicks: 10, ctr: 1, cpc: spend / 10, conversions, conversion_value: 0, roas: null });
const adsReport = {
  account_id: '111', currency: 'USD', level: 'campaign', date_range: { since: '2026-11-20', until: '2026-12-19' }, conversion_event: 'purchase',
  rows: [row('1', 'Prospecting', 300, 10), row('2', 'Launched yesterday', 200, 2), row('3', 'Awareness', 50, 0), row('4', 'Post engagement', 40, 0)],
  totals: { spend: 590, impressions: 4000, clicks: 40, ctr: 1, cpc: 14.75, conversions: 12, conversion_value: 0, roas: null },
  summary: '',
};

const CAMPAIGNS = [
  { id: '1', objective: 'OUTCOME_SALES', start_time: '2026-08-01T00:00:00+0000' },
  { id: '2', objective: 'OUTCOME_SALES', start_time: iso(NOW - DAY) },
  { id: '3', objective: 'OUTCOME_AWARENESS', start_time: '2026-08-01T00:00:00+0000' },
  { id: '4', objective: 'OUTCOME_ENGAGEMENT', start_time: '2026-08-01T00:00:00+0000' },
];
const NEXT = 'https://graph.example/v25.0/next-page';
const failed = { ok: false, status: 400, json: async () => ({ error: { code: 17, message: 'User request limit reached' } }) };

/** `over` replaces the answer to one read; everything else answers normally. */
function build(over: Record<string, any> = {}) {
  const answers: Record<string, any> = {
    act_111: { id: 'act_111', created_time: '2024-01-01T00:00:00+0000' },
    'act_111/campaigns': { data: CAMPAIGNS },
    'act_111/ads': { data: [{ campaign_id: '4', creative: { link_url: 'https://www.facebook.com/page' } }] },
    'act_111/insights': { data: [] },
    ...over,
  };
  const deps = {
    fetch: jest.fn(async (url: string) => {
      const answer = answers[new URL(url).pathname.replace('/v25.0/', '')];
      return answer === failed ? failed : { ok: true, status: 200, json: async () => answer };
    }),
    graphBaseUrl: 'https://graph.example/v25.0',
    now: () => NOW,
    runAdsReport: jest.fn(async () => JSON.parse(JSON.stringify(adsReport))),
    getLeads: jest.fn(async () => null),
    uploadHtml: jest.fn(),
  } as unknown as MeasurementReportDeps;
  return buildZomaMeasurementReport('u1', account, '111', {}, deps);
}

beforeEach(() => { jest.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterEach(() => { jest.restoreAllMocks(); });

describe('ENG-3569 campaign details that cannot be read', () => {
  it.each([
    ['Meta refuses the read', failed],
    ['the answer has no list', { success: true }],
    ['the answer is null', null],
    ['a later page has no list', { data: CAMPAIGNS.slice(0, 1), paging: { next: NEXT } }],
  ])('no finding or budget advice when %s, and the numbers are still shown', async (_case, answer) => {
    const r = await build({ 'act_111/campaigns': answer });
    expect(r.findings).toEqual([]);
    expect(r.excluded_from_conversion_findings.map((e) => [e.campaign_id, e.reason])).toEqual(['1', '2', '3', '4'].map((id) => [id, NOT_CHECKED]));
    expect(r.campaigns.map((c) => c.spend)).toEqual([300, 200, 50, 40]);
    expect(r.summary).toContain(`Not judged on conversions: Launched yesterday (${NOT_CHECKED})`);
    expect(r.summary).not.toContain('consider pausing');
    expect(renderMeasurementReportHtml(r)).toContain(`Launched yesterday: ${NOT_CHECKED}`);
  });

  it('only the campaign Meta left out is not judged', async () => {
    const r = await build({ 'act_111/campaigns': { data: [null, ...CAMPAIGNS.filter((c) => c.id !== '3')] } });
    expect(r.excluded_from_conversion_findings).toContainEqual({ campaign_id: '3', campaign_name: 'Awareness', reason: NOT_CHECKED });
    expect(r.excluded_from_conversion_findings.map((e) => e.campaign_id)).toEqual(['3', '4']);
    expect(r.caveats.map((c) => c.campaign_id)).toEqual(['2']);
  });

  it.each([
    ['objective and start date', { id: '2' }],
    ['start date', { id: '2', objective: 'OUTCOME_SALES' }],
    ['objective', { id: '2', start_time: '2026-08-01T00:00:00+0000' }],
  ])('a campaign listed without its %s is not judged', async (_case, listed) => {
    const r = await build({ 'act_111/campaigns': { data: CAMPAIGNS.map((c) => (c.id === '2' ? listed : c)) } });
    expect(r.excluded_from_conversion_findings).toContainEqual({ campaign_id: '2', campaign_name: 'Launched yesterday', reason: NOT_CHECKED });
    expect(JSON.stringify(r.findings)).not.toContain('Launched yesterday');
  });

  it('the creation date is enough when there is no start date', async () => {
    const r = await build({ 'act_111/campaigns': { data: CAMPAIGNS.map(({ start_time, ...c }) => ({ ...c, created_time: start_time })) } });
    expect(r.caveats.map((c) => c.campaign_id)).toEqual(['2']);
    expect(r.excluded_from_conversion_findings.map((e) => e.campaign_id)).toEqual(['4']);
  });
});

describe('ENG-3569 ad destinations that cannot be read', () => {
  it.each([
    ['the answer has no list', { success: true }],
    ['a later page has no list', { data: [], paging: { next: NEXT } }],
  ])('does not say there is no destination URL when %s', async (_case, answer) => {
    const r = await build({ 'act_111/ads': answer });
    const reason = r.excluded_from_conversion_findings.find((e) => e.campaign_id === '4')!.reason;
    expect(reason).toContain('could not be checked');
    expect(reason).not.toContain('no destination URL');
  });
});

describe('ENG-3569 what stays the same', () => {
  it('judges normally when every read works', async () => {
    const r = await build();
    expect(r.caveats.map((c) => c.campaign_id)).toEqual(['2']);
    expect(r.excluded_from_conversion_findings).toEqual([expect.objectContaining({ campaign_id: '4', reason: expect.stringContaining('no destination URL') })]);
  });

  it('a new ad account is still recognised', async () => {
    const r = await build({ act_111: { id: 'act_111', created_time: iso(NOW - 2 * DAY) } });
    expect(r.new_account).toBe(true);
    expect(r.findings).toEqual([]);
  });
});
