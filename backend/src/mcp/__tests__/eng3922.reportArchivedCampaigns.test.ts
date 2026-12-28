/** ENG-3922: Meta leaves an archived campaign out of an insights read that filters by id, unless the filter names its status. */
import { runZomaAdsReport } from '../zomaAdsReport';

const campaigns = [
  { campaign_id: '1', status: 'ACTIVE', spend: '10' },
  { campaign_id: '2', status: 'ARCHIVED', spend: '30' },
  { campaign_id: '3', status: 'DELETED', spend: '5' },
];
const asked: URL[] = [];
/** Answers the way Meta does: every campaign without a filter, only the named statuses (else none that are gone) with one. */
const fetch = async (raw: string) => {
  const url = new URL(raw);
  asked.push(url);
  const filters: any[] = JSON.parse(url.searchParams.get('filtering') ?? '[]');
  const values = (field: string) => filters.find((f) => f.field === field)?.value;
  const ids = values('campaign.id');
  const statuses = values('campaign.effective_status') ?? ['ACTIVE', 'PAUSED'];
  const rows = campaigns.filter((c) => !filters.length || (ids.includes(c.campaign_id) && statuses.includes(c.status)));
  const data = url.searchParams.get('level') === 'campaign' ? rows : rows.length ? [{ spend: String(rows.reduce((s, c) => s + Number(c.spend), 0)) }] : [];
  return { ok: true, status: 200, json: async () => ({ data }) };
};
const report = (args: Record<string, unknown>) =>
  runZomaAdsReport({ config: { access_token: 't' } } as any, '1', args, { fetch, graphBaseUrl: 'https://graph.test' });

beforeEach(() => { asked.length = 0; });

it.each([
  ['campaign', ['2'], 30],
  ['account', ['2'], 30],
  ['campaign', ['3'], 5],
  ['campaign', ['1', '2'], 40],
])('level %s, campaigns %j: spend of archived and deleted campaigns is in the report', async (level, campaign_ids, spend) => {
  const r = await report({ level, campaign_ids });
  expect(r.totals.spend).toBe(spend);
  expect(r.summary).not.toContain('No delivery');
});

it('sends no filter without campaign_ids', async () => {
  expect((await report({})).totals.spend).toBe(45);
  expect(asked[0].searchParams.has('filtering')).toBe(false);
});
