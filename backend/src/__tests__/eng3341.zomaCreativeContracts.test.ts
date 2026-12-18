/** ENG-3341 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn(), recordMcpWriteExecuted: jest.fn() }));
jest.mock('../mcp/zomaOnboarding', () => {
  class ZomaNotReadyError extends Error {}
  return {
    ZomaNotReadyError,
    assertZomaWriteReady: jest.fn(),
    adsManagementScopeState: (a: any) => a?.config?.scope ?? 'missing',
    metaConnectionIsUsable: () => true,
    runZomaTool: jest.fn(),
  };
});
jest.mock('../mcp/zomaDeviceFlow', () => ({ ZOMA_TOKEN_PREFIX: 'zoma_', validateZomaToken: jest.fn() }));


import { executeMetaToolkitCreative, type MetaToolkitCreativeDeps } from '../mcp/metaToolkitCreatives';
import { MetaService, MULTI_VARIANT_LIMITS } from '../services/metaService';

/**
 * ENG-3341 (ENG-2912.j) — pure contract tests for the Zoma multi-variant creative
 * (asset_feed_spec), carousel and video-by-URL builders. No network: every Meta call is a mock.
 */
const ACCOUNT = '123456';
const USER = 'user-1';
const base = { name: 'UGC', page_id: '42', link_url: 'https://shop.example.com' };

function deps(over: Partial<MetaToolkitCreativeDeps> = {}): MetaToolkitCreativeDeps {
  return {
    assertReady: jest.fn().mockResolvedValue(undefined),
    listAccounts: jest.fn().mockResolvedValue([
      { platform: 'meta', account_id: ACCOUNT, config: { account_type: 'ad_account', access_token: 't', ad_account_id: ACCOUNT, scope: 'granted' } },
    ]),
    bucket: () => 'agentweb-user-files',
    presignPut: jest.fn(), presignGet: jest.fn(), headObject: jest.fn(),
    resolveHost: jest.fn().mockResolvedValue(['104.18.1.1']),
    probeUrl: jest.fn(async (url: string) => ({ finalUrl: url, status: 200, contentType: 'video/mp4', contentLength: 5_000_000 })),
    uploadImage: jest.fn().mockResolvedValue({ success: true, image_hash: 'hash' }),
    uploadVideo: jest.fn().mockResolvedValue({ success: true, video: { id: '998877' } }),
    videoStatus: jest.fn().mockResolvedValue({ status: 'ready', thumbnail_url: 'https://scontent/thumb.jpg' }),
    previewCreative: jest.fn(async (_u: string, _a: string, params: any) => ({ awaitingUserConfirmation: true, metaWriteDispatch: { params } })),
    dispatch: jest.fn(async () => ({ result: { success: true }, createdId: '700' })),
    readCreative: jest.fn(async (_u: string, _a: string, id: string) => ({ success: true, creative: { id, name: 'UGC' } })),
    sleep: jest.fn().mockResolvedValue(undefined),
    now: () => 1_700_000_000_000,
    videoWaitMs: 90_000,
    ...over,
  };
}
const call = (action: string, params: any) => ({ entity_type: 'AD_CREATIVE', action, account_id: ACCOUNT, params });

describe('AC1: asset_feed_spec serialization', () => {
  it('serializes multiple headlines, bodies, descriptions and media into a Graph asset_feed_spec', () => {
    const spec = MetaService.buildMultiVariantAssetFeedSpec({
      ...base, headlines: ['A', 'B', 'C'], bodies: ['b1', 'b2'], descriptions: ['d1'],
      image_hashes: ['h1', 'h2'], video_ids: ['111'], video_thumbnails: { '111': 'https://t/1.jpg' },
      call_to_action_type: 'SHOP_NOW',
    } as any);
    expect(spec).toEqual({
      titles: [{ text: 'A' }, { text: 'B' }, { text: 'C' }],
      bodies: [{ text: 'b1' }, { text: 'b2' }],
      descriptions: [{ text: 'd1' }],
      images: [{ hash: 'h1' }, { hash: 'h2' }],
      videos: [{ video_id: '111', thumbnail_url: 'https://t/1.jpg' }],
      link_urls: [{ website_url: 'https://shop.example.com' }],
      ad_formats: ['AUTOMATIC_FORMAT'],
      optimization_type: 'DEGREES_OF_FREEDOM',
      call_to_action_types: ['SHOP_NOW'],
    });
    expect(JSON.parse(JSON.stringify(spec))).toEqual(spec);
  });

  it('picks SINGLE_IMAGE / SINGLE_VIDEO by media and trims text', () => {
    expect(MetaService.buildMultiVariantAssetFeedSpec({ ...base, headlines: [' A '], bodies: ['b'], image_hashes: ['h'] } as any))
      .toMatchObject({ ad_formats: ['SINGLE_IMAGE'], titles: [{ text: 'A' }] });
    expect(MetaService.buildMultiVariantAssetFeedSpec({ ...base, headlines: ['A'], bodies: ['b'], video_ids: ['5'], video_thumbnails: { '5': 'https://t' } } as any))
      .toMatchObject({ ad_formats: ['SINGLE_VIDEO'] });
  });

  it.each([
    [{ headlines: ['A', 'A'], bodies: ['b'], image_hashes: ['h'] }, /duplicate/],
    [{ headlines: ['A'], title: 'B', bodies: ['b'], image_hashes: ['h'] }, /either "headlines" or "title"/],
    [{ headlines: Array.from({ length: MULTI_VARIANT_LIMITS.texts + 1 }, (_, i) => `h${i}`), bodies: ['b'], image_hashes: ['h'] }, /maximum is 5/],
    [{ headlines: ['x'.repeat(MULTI_VARIANT_LIMITS.headlineChars + 1)], bodies: ['b'], image_hashes: ['h'] }, /maximum is 255/],
    [{ headlines: ['A'], bodies: ['b'] }, /needs media/],
    [{ headlines: ['A'], bodies: ['b'], image_hashes: ['h'], carousel_cards: [{}] }, /cannot use "carousel_cards"/],
    [{ headlines: ['A'], bodies: [''], image_hashes: ['h'] }, /bodies\[0\] must be a non-empty string/],
    [{ headlines: ['A'], bodies: ['b'], video_ids: ['abc'] }, /must be a Meta video id/],
    [{ headlines: ['A'], bodies: ['b'], video_ids: ['9'] }, /has no thumbnail/],
  ])('rejects invalid variant input %#', (extra, msg) => {
    expect(() => MetaService.buildMultiVariantAssetFeedSpec({ ...base, ...extra } as any)).toThrow(msg);
  });
});

describe('AC2: video-by-URL and carousel validation', () => {
  it('refuses empty, non-https and malformed video URLs before any upload', async () => {
    for (const video_url of ['', 'http://cdn.example.com/a.mp4', 'not a url']) {
      const d = deps();
      await expect(executeMetaToolkitCreative(USER, call('UPLOAD_VIDEO', { video_url }), d)).rejects.toThrow(/required|https|valid URL/);
      expect(d.uploadVideo).not.toHaveBeenCalled();
    }
  });

  it('refuses a video URL that serves the wrong content type', async () => {
    const d = deps({ probeUrl: jest.fn(async (url: string) => ({ finalUrl: url, status: 200, contentType: 'text/html', contentLength: 10 })) });
    await expect(executeMetaToolkitCreative(USER, call('UPLOAD_VIDEO', { video_url: 'https://cdn.example.com/a.mp4' }), d)).rejects.toThrow();
    expect(d.uploadVideo).not.toHaveBeenCalled();
  });

  it('CREATE refuses video_url (upload first) without previewing', async () => {
    const d = deps();
    await expect(executeMetaToolkitCreative(USER, call('CREATE', { ...base, video_url: 'https://cdn.example.com/a.mp4' }), d)).rejects.toThrow(/video_id/);
    expect(d.previewCreative).not.toHaveBeenCalled();
  });

  it.each([[1], [11]])('carousel validation rejects %i cards', (n) => {
    const cards = Array.from({ length: n }, () => ({ image_hash: 'h', link_url: 'https://x.example' }));
    expect(() => MetaService.validateCreativeParams('CREATE', { ...base, body: 'b', carousel_cards: cards } as any)).toThrow(/2–10/);
  });
});

describe('AC3: creative writes go through preview + dispatch only', () => {
  it('never dispatches when the guarded preview does not await confirmation', async () => {
    const d = deps({ previewCreative: jest.fn().mockResolvedValue({ awaitingUserConfirmation: false, error: 'Page access missing' }) });
    const res: any = await executeMetaToolkitCreative(USER, call('CREATE', { ...base, headlines: ['A', 'B'], bodies: ['b'], image_hashes: ['h1'] }), d);
    expect(res.success).toBe(false);
    expect(res.message).toMatch(/nothing was sent to Meta/);
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it('dispatches exactly the previewed payload, with no ACTIVE status', async () => {
    const d = deps();
    await executeMetaToolkitCreative(USER, call('CREATE', { ...base, headlines: ['A', 'B'], bodies: ['b'], image_hashes: ['h1'] }), d);
    const previewed = (d.previewCreative as jest.Mock).mock.results[0].value;
    const dispatched = (d.dispatch as jest.Mock).mock.calls[0][1];
    expect(dispatched).toBe((await previewed).metaWriteDispatch);
    expect(JSON.stringify(dispatched)).not.toMatch(/"status":"ACTIVE"/);
  });
});
