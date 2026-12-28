/**
 * ENG-3531: zoma_ads_report on a campaign of another ad account said "No delivery" and $0. Meta answers that case and
 * a campaign without delivery with the same empty list, so the report asks the account which ids it has.
 */
import { runZomaAdsReport, type ZomaAdsReportDeps } from '../zomaAdsReport';

const account = { config: { access_token: 'tok', currency: 'USD' } } as any;
const row = (id: string) => ({ campaign_id: id, campaign_name: `C${id}`, spend: '10', impressions: '100', clicks: '5' });
const NO_DELIVERY = /No delivery in this range/;

/** A fake ad account: `rows` are its insights, `campaigns` the ids it has. */
function metaWith(rows: any[], campaigns: string[] | 'error' | 'throws' | 'malformed', next?: string) {
  const lookups: URL[] = [];
  const deps: ZomaAdsReportDeps = {
    graphBaseUrl: 'https://graph.test/v25.0',
    fetch: async (raw) => {
      const url = new URL(raw);
      if (url.pathname.endsWith('/insights')) return { ok: true, status: 200, json: async () => ({ data: rows }) };
      lookups.push(url);
      if (campaigns === 'throws') throw new Error('timeout');
      if (campaigns === 'error') return { ok: false, status: 400, json: async () => ({ error: { message: 'nope', code: 17 } }) };
      if (campaigns === 'malformed') return { ok: true, status: 200, json: async () => ({ data: null }) };
      const asked: string[] = JSON.parse(url.searchParams.get('filtering')!)[0].value;
      return { ok: true, status: 200, json: async () => ({ data: asked.filter((id) => campaigns.includes(id)).map((id) => ({ id })), paging: { next } }) };
    },
  };
  return { deps, lookups };
}

describe('ENG-3531 zoma_ads_report on campaigns that are not in the ad account', () => {
  it('names the campaign and does not call it no delivery', async () => {
    const r = await runZomaAdsReport(account, '123', { campaign_ids: ['9'] }, metaWith([], []).deps);
    expect(r.campaign_ids_not_in_account).toEqual(['9']);
    expect(r.summary).toContain('Campaign 9 is not in the selected ad account.');
    expect(r.summary).not.toMatch(NO_DELIVERY);
  });

  it('a campaign of the account without delivery still reports zero; archived and deleted ones are asked for', async () => {
    const { deps, lookups } = metaWith([], ['1']);
    const r = await runZomaAdsReport(account, '123', { campaign_ids: ['1'] }, deps);
    expect(r).not.toHaveProperty('campaign_ids_not_in_account');
    expect(r.summary).toMatch(NO_DELIVERY);
    expect(lookups[0].pathname).toBe('/v25.0/act_123/campaigns');
    expect(JSON.parse(lookups[0].searchParams.get('filtering')!)[1].value).toEqual(expect.arrayContaining(['ARCHIVED', 'DELETED']));
  });

  it('separates the two when a request mixes them, and asks only about ids without a row', async () => {
    const { deps, lookups } = metaWith([row('1')], ['1', '2']);
    const r = await runZomaAdsReport(account, '123', { campaign_ids: ['1', '2', '9', '9'] }, deps);
    expect(r.rows.map((x) => x.campaign_id)).toEqual(['1']);
    expect(r.campaign_ids_not_in_account).toEqual(['9']);
    expect(JSON.parse(lookups[0].searchParams.get('filtering')!)[0].value).toEqual(['2', '9']);
    expect(r.summary).toContain('Campaign 9 is not in the selected ad account.');
    expect(r.summary).not.toContain('Campaign 2 ');
  });

  it('level account checks every id, because its row does not say which campaigns it covers', async () => {
    const r = await runZomaAdsReport(account, '123', { level: 'account', campaign_ids: ['1', '9'] }, metaWith([{ spend: '10' }], ['1']).deps);
    expect(r.campaign_ids_not_in_account).toEqual(['9']);
    expect(r.totals.spend).toBe(10);
  });

  it('makes no extra Meta call without campaign_ids, or when every id has a row', async () => {
    const none = metaWith([], []);
    const plain = await runZomaAdsReport(account, '123', {}, none.deps);
    const all = metaWith([row('1')], ['1']);
    await runZomaAdsReport(account, '123', { campaign_ids: ['1'] }, all.deps);
    expect([none.lookups, all.lookups]).toEqual([[], []]);
    expect(plain.summary).toMatch(NO_DELIVERY);
  });

  it.each(['error', 'throws', 'malformed'] as const)('a failed check (%s) keeps the report and says which ids were not checked', async (failure) => {
    const r = await runZomaAdsReport(account, '123', { campaign_ids: ['1', '2'] }, metaWith([row('1')], failure).deps);
    expect(r.rows).toHaveLength(1);
    expect(r.campaign_ids_not_checked).toEqual(['2']);
    expect(r).not.toHaveProperty('campaign_ids_not_in_account');
  });

  it.each(['error', 'throws', 'malformed'] as const)('a failed check (%s) without rows says in the summary that the campaign was not checked', async (failure) => {
    const r = await runZomaAdsReport(account, '123', { campaign_ids: ['9'] }, metaWith([], failure).deps);
    expect(r.summary).toContain('Could not check whether campaign 9 is in the selected ad account.');
    expect(r.summary).not.toContain('is not in the selected ad account');
  });

  it('does not call a campaign missing while Meta still has another page of campaigns', async () => {
    const r = await runZomaAdsReport(account, '123', { campaign_ids: ['1', '2'] }, metaWith([], ['1'], 'https://graph.test/next').deps);
    expect(r.campaign_ids_not_checked).toEqual(['2']);
    expect(r).not.toHaveProperty('campaign_ids_not_in_account');
  });
});
