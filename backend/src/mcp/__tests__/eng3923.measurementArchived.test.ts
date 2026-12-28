/** ENG-3923: Meta leaves archived campaigns and ads out of its lists unless the filter names their status. */
import { buildZomaMeasurementReport } from '../zomaMeasurementReport';

const NOW = Date.parse('2026-12-20T15:00:00Z');
const OLD = '2026-08-01T00:00:00+0000';
const SITE = { link_url: 'https://shop.example/' };
const PAGE = { link_url: 'https://www.facebook.com/page' };
const row = (campaign_id: string, spend: number, conversions: number) =>
  ({ campaign_id, campaign_name: `C${campaign_id}`, spend, impressions: 1000, clicks: 10, ctr: 1, cpc: 1, conversions, conversion_value: 0, roas: null });

let campaigns: any[];
let ads: any[];
let archivedAdsFail: boolean;

/** Answers the way Meta does: archived and deleted objects only when the filter names their status. */
const fetch = async (raw: string) => {
  const url = new URL(raw);
  const edge = url.pathname.split('/').pop();
  const filters: any[] = JSON.parse(url.searchParams.get('filtering') ?? '[]');
  const statuses = filters.find((f) => f.field === 'effective_status')?.value;
  if (edge === 'ads' && statuses && archivedAdsFail) return { ok: false, status: 400, json: async () => ({ error: { message: 'limit' } }) };
  const list = edge === 'campaigns' ? campaigns : edge === 'ads' ? ads : [];
  const data = list.filter((o) => (statuses ?? ['ACTIVE', 'PAUSED']).includes(o.effective_status));
  return { ok: true, status: 200, json: async () => (edge === 'act_1' ? { created_time: '2024-01-01T00:00:00+0000' } : { data }) };
};
const build = (rows: any[]) => buildZomaMeasurementReport('u', { config: { access_token: 't' } } as any, '1', {}, {
  fetch, graphBaseUrl: 'https://graph.test', now: () => NOW, getLeads: async () => null, uploadHtml: async () => '',
  runAdsReport: async () => ({ account_id: '1', currency: 'USD', level: 'campaign', conversion_event: 'purchase', rows, summary: '',
    totals: { spend: 1, impressions: 1, clicks: 1, ctr: 1, cpc: 1, conversions: 1, conversion_value: 0, roas: null } }),
} as any);
const campaign = (id: string, effective_status: string, objective = 'OUTCOME_SALES') => ({ id, effective_status, objective, start_time: OLD });
const advice = (r: any) => r.findings.map((f: any) => [f.type, f.campaign_id]);

beforeEach(() => { campaigns = []; ads = []; archivedAdsFail = false; jest.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterEach(() => { jest.restoreAllMocks(); });

it.each(['ARCHIVED', 'DELETED'])('a campaign that is %s is checked like any other', async (status) => {
  campaigns = [campaign('1', status)];
  const r = await build([row('1', 50, 0)]);
  expect(r.excluded_from_conversion_findings).toEqual([]);
  expect(r.campaigns[0]).toMatchObject({ objective: 'OUTCOME_SALES', started_at: OLD });
  expect(advice(r)).toEqual([['no_conversions', '1']]);
});

it.each([
  ['the cheapest is archived', ['ARCHIVED', 'ACTIVE', 'ACTIVE'], [['highest_cost_per_conversion', '3']]],
  ['the most expensive is archived', ['ACTIVE', 'ACTIVE', 'ARCHIVED'], [['lowest_cost_per_conversion', '1']]],
  ['the one between is archived', ['ACTIVE', 'ARCHIVED', 'ACTIVE'], [['lowest_cost_per_conversion', '1'], ['highest_cost_per_conversion', '3']]],
])('no budget advice about an archived campaign, and no other one in its place: %s', async (_case, statuses, expected) => {
  campaigns = statuses.map((s, i) => campaign(String(i + 1), s));
  expect(advice(await build([row('1', 10, 10), row('2', 20, 10), row('3', 30, 10)]))).toEqual(expected);
});

describe('an engagement campaign whose ad with the website link was archived', () => {
  beforeEach(() => {
    campaigns = [campaign('1', 'ACTIVE', 'OUTCOME_ENGAGEMENT')];
    ads = [{ campaign_id: '1', effective_status: 'ACTIVE', creative: PAGE }, { campaign_id: '1', effective_status: 'ARCHIVED', creative: SITE }];
  });

  it('has a destination', async () => {
    expect((await build([row('1', 50, 0)])).excluded_from_conversion_findings).toEqual([]);
  });

  it('is not said to have none when the archived ads cannot be read', async () => {
    archivedAdsFail = true;
    expect((await build([row('1', 50, 0)])).excluded_from_conversion_findings[0].reason).toMatch(/could not be checked/);
  });

  it('a link on an ad that is not archived still counts when the archived ads cannot be read', async () => {
    archivedAdsFail = true;
    ads[0].creative = SITE;
    expect((await build([row('1', 50, 0)])).excluded_from_conversion_findings).toEqual([]);
  });
});
