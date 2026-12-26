/**
 * ENG-3817: changing the headlines or descriptions of a Google responsive search ad keeps the pinned position of each text
 * that stays, and the preview names the pins that go. All Google calls are mocked.
 */
import { executeGoogleToolkitWrite, mapGoogleReadRow } from '../mcp/googleToolkitWrites';
import { GoogleAdsService } from '../services/googleAdsService';

const CID = '1234567890';
const AD = `customers/${CID}/adGroupAds/66~901`;
const LEGAL = 'Not financial advice';
const D = ['Comfortable running shoes.', 'Free shipping.'];

/** A small Google: one ad, and the real service and row mapping on top of it. */
function google(headlines: any[], opts: { dropPins?: boolean } = {}) {
  const ad: any = { type: 'RESPONSIVE_SEARCH_AD', finalUrls: ['https://old.example.com'], responsiveSearchAd: { headlines, descriptions: D.map((text) => ({ text })) } };
  const row = () => JSON.parse(JSON.stringify({ adGroupAd: { resourceName: AD, status: 'ENABLED', adGroup: `customers/${CID}/adGroups/66`, ad } }));
  const svc = new GoogleAdsService() as any;
  svc.getAccountCredentials = jest.fn().mockResolvedValue({ accessToken: 't' });
  svc.search = jest.fn(async () => [row()]);
  svc.mutate = jest.fn(async (_c: string, _t: string, _r: string, [{ update }]: any[]) => {
    for (const [field, list] of Object.entries<any[]>(update.responsiveSearchAd ?? {})) {
      ad.responsiveSearchAd[field] = opts.dropPins ? list.map(({ text }) => ({ text })) : list;
    }
    if (update.finalUrls) ad.finalUrls = update.finalUrls;
  });
  const deps: any = {
    assertReady: async () => undefined,
    read: async () => mapGoogleReadRow('ad', row()),
    dispatch: async (u: string, a: any) => ({ success: await svc.updateAd(u, a.customer_id, a.ad_resource_name, { headlines: a.headlines, descriptions: a.descriptions, finalUrl: a.final_url }) }),
    spendCeilingPolicy: () => null, secret: () => 's', now: () => 1_800_000_000_000, consumedTokens: new Map(), youtubeRulesOn: () => false, shadowClassify: jest.fn(),
  };
  const run = (args: any) => executeGoogleToolkitWrite('u1', { customer_id: CID, entity_type: 'AD', action: 'UPDATE', ad_resource_name: AD, ...args }, 'USD', deps) as Promise<any>;
  return { ad, svc, run };
}
const texts = (...list: Array<string | [string, string]>) => list.map((t) => (Array.isArray(t) ? { text: t[0], pinnedField: t[1] } : { text: t }));

describe('ENG-3817 pinned texts of a responsive search ad', () => {
  it('keeps the pin of a headline that stays, and says so', async () => {
    const { ad, run } = google(texts([LEGAL, 'HEADLINE_1'], 'B', 'C'));
    const args = { headlines: ['New one', LEGAL, 'New two'] };
    const { preview, preview_token } = await run(args);
    expect(preview).toContain(`Pinned, stays pinned: "${LEGAL}" (headline 1).`);
    expect(preview).not.toContain('no longer in the ad');
    expect(await run({ ...args, confirm: true, preview_token })).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(ad.responsiveSearchAd.headlines).toEqual(texts('New one', [LEGAL, 'HEADLINE_1'], 'New two'));
  });

  it('names the pins that go because their text is no longer in the ad', async () => {
    const { run } = google(texts([LEGAL, 'HEADLINE_1'], ['Old offer', 'HEADLINE_2'], 'C'));
    const { preview } = await run({ headlines: ['New one', LEGAL, 'New two'] });
    expect(preview).toContain('Pinned now, but no longer in the ad: "Old offer" (headline 2). The new texts are not pinned');
  });

  it('does the same for descriptions, and leaves headlines that are not changed alone', async () => {
    const { ad, svc, run } = google(texts([LEGAL, 'HEADLINE_1'], 'B', 'C'));
    ad.responsiveSearchAd.descriptions = texts([D[0], 'DESCRIPTION_1'], D[1]);
    const args = { descriptions: ['New text.', D[0]] };
    const { preview, preview_token } = await run(args);
    expect(preview).toContain(`"${D[0]}" (description 1)`);
    expect(preview).not.toContain(LEGAL);
    expect((await run({ ...args, confirm: true, preview_token })).verification).toBe('CONFIRMED');
    expect(svc.mutate.mock.calls[0][3]).toEqual([{
      update: { resourceName: `customers/${CID}/ads/901`, responsiveSearchAd: { descriptions: texts('New text.', [D[0], 'DESCRIPTION_1']) } },
      updateMask: 'responsive_search_ad.descriptions',
    }]);
  });

  it('a pin that is gone after the change is a mismatch', async () => {
    const { run } = google(texts([LEGAL, 'HEADLINE_1'], 'B', 'C'), { dropPins: true });
    const args = { headlines: ['New one', LEGAL, 'New two'] };
    const { preview_token } = await run(args);
    expect(await run({ ...args, confirm: true, preview_token })).toMatchObject({ success: false, verification: 'MISMATCH' });
  });

  it('a pin changed after the preview needs a new preview', async () => {
    const { ad, svc, run } = google(texts([LEGAL, 'HEADLINE_1'], 'B', 'C'));
    const args = { headlines: ['New one', LEGAL, 'New two'] };
    const { preview_token } = await run(args);
    ad.responsiveSearchAd.headlines[0].pinnedField = 'HEADLINE_3';
    expect((await run({ ...args, confirm: true, preview_token })).status).toBe('PREVIEW_MISMATCH');
    expect(svc.mutate).not.toHaveBeenCalled();
  });

  it('without pins, the preview and what is sent stay as they were', async () => {
    const { svc, run } = google([{ text: 'A', pinnedField: 'UNSPECIFIED' }, { text: 'B' }, { text: 'C' }]);
    const args = { headlines: ['A', 'New one', 'New two'], final_url: 'https://new.example.com' };
    const { preview, preview_token } = await run(args);
    expect(preview).not.toMatch(/pinned/i);
    expect((await run({ ...args, confirm: true, preview_token })).verification).toBe('CONFIRMED');
    expect(svc.mutate.mock.calls[0][3][0].update.responsiveSearchAd).toEqual({ headlines: texts('A', 'New one', 'New two') });
  });

  it('sends nothing when the current ad cannot be read', async () => {
    const { svc } = google(texts('A', 'B', 'C'));
    svc.search.mockResolvedValue([]);
    await expect(svc.updateAd('u1', CID, AD, { headlines: ['A', 'B', 'D'] })).rejects.toThrow('Nothing was sent');
    svc.search.mockRejectedValue(new Error('timeout'));
    await expect(svc.updateAd('u1', CID, AD, { headlines: ['A', 'B', 'D'] })).rejects.toThrow('timeout');
    expect(svc.mutate).not.toHaveBeenCalled();
  });
});
