/**
 * ENG-3735: a new Meta creative refuses a setting it can't apply and names it. Before, a lead form or a card's own button
 * was dropped and the answer still said CONFIRMED; a creative has no preview that could show it.
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
const mockCreate = jest.fn();
jest.mock('facebook-nodejs-business-sdk', () => ({
  FacebookAdsApi: { init: jest.fn() },
  AdAccount: jest.fn().mockImplementation(() => ({ createAdCreative: mockCreate })),
  AdCreative: Object.assign(jest.fn(), { Fields: { name: 'name', object_story_spec: 'object_story_spec' } }),
  Campaign: jest.fn(), AdSet: jest.fn(), Ad: jest.fn(), CustomAudience: jest.fn(), User: jest.fn(),
}));

import { executeMetaToolkitCreative, type MetaToolkitCreativeDeps } from '../mcp/metaToolkitCreatives';
import { MetaService } from '../services/metaService';

const IMAGE = { name: 'n1', page_id: '42', body: 'b1', title: 't1', link_url: 'https://shop.example.com', image_hash: 'h1' };
const CARDS = [{ image_hash: 'c1', title: 'ct1', description: 'cd1', link_url: 'https://shop.example.com/1' }, { image_hash: 'c2' }];
const PLACEMENTS = [{ image_hash: 'p1', is_default: true }, { image_hash: 'p2', placements: ['story'] }];

/** Runs the tool; what it dispatches goes through the real createAdCreative, down to Meta's SDK. */
function setup() {
  mockCreate.mockReset().mockResolvedValue({ _data: { id: '700' } });
  const deps = {
    assertReady: async () => undefined,
    listAccounts: async () => [{ platform: 'meta', account_id: '111', config: { account_type: 'ad_account', access_token: 't', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management', 'pages_show_list', 'pages_read_engagement'], pages: [{ id: '42', name: 'Shop' }] } }],
    bucket: () => 'b', presignPut: jest.fn(), presignGet: jest.fn(), headObject: jest.fn(),
    resolveHost: async () => ['104.18.1.1'],
    probeUrl: async (url: string) => ({ finalUrl: url, status: 200, contentType: 'video/mp4', contentLength: 5 }),
    uploadImage: jest.fn(), uploadVideo: jest.fn(async () => ({ success: true, video: { id: '998' } })),
    videoStatus: async () => ({ status: 'ready', thumbnail_url: 'https://cdn.example.com/t.jpg' }),
    previewCreative: async (_u: string, _a: string, params: any) => ({ awaitingUserConfirmation: true, metaWriteDispatch: { params } }),
    dispatch: async (_u: string, d: any) => ({ result: { success: true }, createdId: (await MetaService.getInstance().createAdCreative('111', 't', d.params)).id }),
    readCreative: async (_u: string, _a: string, id: string) => {
      const sent = mockCreate.mock.calls[mockCreate.mock.calls.length - 1][1];
      return { success: true, creative: { id, ...sent } };
    },
    sleep: async () => undefined, now: () => 1_800_000_000_000, videoWaitMs: 1000, shadowClassify: () => undefined,
  } as unknown as MetaToolkitCreativeDeps;
  const call = (action: string, params: any): Promise<any> =>
    executeMetaToolkitCreative('u1', { entity_type: 'AD_CREATIVE', action, account_id: '111', params }, deps);
  return { call, deps };
}

describe('ENG-3735 creative settings are applied or refused, never dropped', () => {
  it.each([
    ['a lead form', { ...IMAGE, lead_gen_form_id: '55' }, /A creative can set only: .*Not allowed: lead_gen_form_id\. Nothing was created/],
    ["Meta's automatic changes", { ...IMAGE, degrees_of_freedom_spec: { creative_features_spec: {} , x: 1 } }, /Not allowed: degrees_of_freedom_spec/],
    ['an ad set', { ...IMAGE, ad_set_id: '9' }, /Not allowed: ad_set_id/],
    ["a card's own button", { ...IMAGE, image_hash: undefined, carousel_cards: [CARDS[0], { ...CARDS[1], call_to_action_type: 'SHOP_NOW' }] }, /carousel_cards\[1\] can set only: .*Not allowed: call_to_action_type/],
    ["a placement's own headline", { ...IMAGE, image_hash: undefined, placement_assets: [{ ...PLACEMENTS[0], title: 'x' }, PLACEMENTS[1]] }, /placement_assets\[0\] can set only: .*Not allowed: title/],
    ['a headline beside carousel cards', { ...IMAGE, image_hash: undefined, carousel_cards: CARDS }, /carousel_cards can't also set: title\. Set it on each entry/],
    ['a description and an image beside carousel cards', { ...IMAGE, title: undefined, description: 'd1', carousel_cards: CARDS }, /can't also set: description, image_hash\./],
    ['an image beside placement assets', { ...IMAGE, placement_assets: PLACEMENTS }, /placement_assets can't also set: image_hash\./],
    ["a placement image's own rule without placements", { ...IMAGE, image_hash: undefined, placement_assets: [{ image_hash: 'p1', customization_spec: { publisher_platforms: ['instagram'] } }, PLACEMENTS[1]] }, /placement_assets\[0\] is the default image \(it has no placements\), so it can't also set: customization_spec\./],
    ['placements on the default image', { ...IMAGE, image_hash: undefined, placement_assets: [{ ...PLACEMENTS[0], placements: ['feed'] }, PLACEMENTS[1]] }, /placement_assets\[0\] is the default image, so it can't also set: placements\./],
    ['a video without a button, which would lose its link (ENG-3741)', { ...IMAGE, video_id: '998' }, /needs call_to_action_type .*the video has no link\. Nothing was created/],
    ['a thumbnail list beside a single video', { ...IMAGE, video_id: '998', video_thumbnails: { 998: 'https://cdn.example.com/own.jpg' } }, /video_thumbnails goes with video_ids\./],
  ])('refuses %s and sends nothing to Meta', async (_what, params, message) => {
    const { call } = setup();
    await expect(call('CREATE', params)).rejects.toThrow(message);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('BULK_CREATE refuses only the item with such a setting, before its video is uploaded', async () => {
    const { call, deps } = setup();
    const { image_hash: _h, ...shared } = IMAGE;
    const r = await call('BULK_CREATE', { ...shared, items: [{ video_url: 'https://cdn.example.com/a.mp4', lead_gen_form_id: '55' }, { image_hash: 'h2' }] });
    expect(r).toMatchObject({ status: 'PARTIAL', created: 1, results: [{ status: 'REFUSED', message: expect.stringContaining('lead_gen_form_id') }, { verification: 'CONFIRMED' }] });
    expect(deps.uploadVideo).not.toHaveBeenCalled();
  });

  it('BULK_CREATE refuses a video_url item without a button before the upload, and takes one shared button (ENG-3741)', async () => {
    const { call, deps } = setup();
    const { image_hash: _h, ...shared } = IMAGE;
    const items = [{ video_url: 'https://cdn.example.com/a.mp4' }];
    expect(await call('BULK_CREATE', { ...shared, items })).toMatchObject({ status: 'NONE_CREATED', results: [{ status: 'REFUSED', message: expect.stringContaining('call_to_action_type') }] });
    expect(deps.uploadVideo).not.toHaveBeenCalled();
    (deps as any).probeUrl = async (url: string) => ({ finalUrl: url, status: 200, contentType: url.endsWith('.jpg') ? 'image/jpeg' : 'video/mp4', contentLength: 5 });
    expect(await call('BULK_CREATE', { ...shared, call_to_action_type: 'SHOP_NOW', items })).toMatchObject({ status: 'ALL_CONFIRMED' });
    expect(JSON.stringify(mockCreate.mock.calls[0])).toContain('"value":{"link":"https://shop.example.com"}');
  });

  // Every listed setting must reach Meta's SDK; lander_id is resolved into url_tags before createAdCreative.
  it.each<[string, any, string[]]>([
    ['image', { ...IMAGE, description: 'd1', call_to_action_type: 'LEARN_MORE', url_tags: 'utm_source=z', instagram_user_id: '77' }, ['n1', '42', 'b1', 't1', 'shop.example.com', 'h1', 'd1', 'LEARN_MORE', 'utm_source=z', '77']],
    ['video', { ...IMAGE, video_id: '998', call_to_action_type: 'SHOP_NOW' }, ['998', 'h1', 't1', '"call_to_action":{"type":"SHOP_NOW","value":{"link":"https://shop.example.com"}}']],
    ['carousel', { ...IMAGE, image_hash: undefined, title: undefined, carousel_cards: CARDS }, ['c1', 'c2', 'ct1', 'cd1', 'shop.example.com/1']],
    ['placements', { ...IMAGE, image_hash: undefined, placement_assets: PLACEMENTS }, ['p1', 'p2', 'story']],
    ["a placement's own rule", { ...IMAGE, image_hash: undefined, placement_assets: [PLACEMENTS[0], { ...PLACEMENTS[1], customization_spec: { publisher_platforms: ['audience_network'] } }] }, ['p1', 'p2', 'audience_network']],
    ['multi-variant', { name: 'n1', page_id: '42', link_url: 'https://shop.example.com', headlines: ['H1', 'H2'], bodies: ['B1'], descriptions: ['D1'], image_hashes: ['ih1'], video_ids: ['998'], video_thumbnails: { 998: 'https://cdn.example.com/own.jpg' } }, ['H1', 'H2', 'B1', 'D1', 'ih1', '998', 'own.jpg']],
  ])('%s: what is allowed reaches Meta', async (_what, params, texts) => {
    const { call, deps } = setup();
    (deps as any).probeUrl = async (url: string) => ({ finalUrl: url, status: 200, contentType: 'image/jpeg', contentLength: 5 });
    expect(await call('CREATE', params)).toMatchObject({ verification: 'CONFIRMED', creative_id: '700' });
    const sent = JSON.stringify(mockCreate.mock.calls[0]);
    for (const text of texts) expect(sent).toContain(text);
  });

  it('does not refuse empty settings, a lander or a status, which a creative does not have', async () => {
    const { call } = setup();
    expect(await call('CREATE', { ...IMAGE, lead_gen_form_id: '', degrees_of_freedom_spec: {}, lander_id: 'lp1', status: 'PAUSED' })).toMatchObject({ verification: 'CONFIRMED' });
  });
});
