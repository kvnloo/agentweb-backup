/**
 * ENG-3231 — X Ads ads from the user's own creative: MEDIA UPLOAD (image / video → X chunked
 * upload → account media library, read back, never spends) and AD_POST CREATE (promoted-only post
 * from uploaded media on the guarded preview → confirm → apply once → read-back), whose post id
 * feeds PROMOTED_TWEET CREATE. X is faked behind the `request` / `listAll` / upload deps and, for the
 * upload client, at the HTTP boundary.
 */
jest.mock('../mcp/zomaOnboarding', () => ({
  assertZomaWriteReady: jest.fn(),
  ZomaNotReadyError: class ZomaNotReadyError extends Error {},
}));

import { executeXAdsWrite, sniffXMedia, type XAdsWriteDeps } from '../mcp/xAdsToolkitWrites';
import { assertXAdsToolkitCall, getXAdsToolkitManifest } from '../mcp/xAdsToolkitManifest';
import { isZomaPublishWrite } from '../mcp/zomaBilling';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { XAdsApiError } from '../services/xAdsClient';
import { xUploadMedia } from '../services/xMediaUpload';

const NOW = Date.parse('2026-11-20T00:00:00Z');
const session = { accountId: 'acc1', credentials: { consumerKey: 'ck', consumerSecret: 'cs', token: 't', tokenSecret: 'ts' } };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(64)]);

function fakeX() {
  const library: Record<string, any> = {
    '3_111': { media_key: '3_111', media_type: 'IMAGE', media_status: 'TRANSCODE_COMPLETED', name: 'hero' },
    '3_112': { media_key: '3_112', media_type: 'IMAGE', media_status: 'TRANSCODE_COMPLETED' },
    '13_200': { media_key: '13_200', media_type: 'VIDEO', media_status: 'TRANSCODE_COMPLETED' },
  };
  const lineItems: Record<string, any> = { l1: { id: 'l1', name: 'LI', entity_status: 'PAUSED', campaign_id: 'c1', objective: 'ENGAGEMENTS' } };
  const tweets: Record<string, any> = {};
  const promoted: any[] = [];
  const writes: Array<{ method: string; path: string; query?: any; json?: any }> = [];
  let seq = 0;
  const request = jest.fn(async ({ method = 'GET', path, query, json }: any) => {
    const lib = path.match(/^\/accounts\/acc1\/media_library\/(\w+)$/);
    if (method === 'GET' && lib) {
      if (!library[lib[1]]) throw new XAdsApiError('X Ads API 404: NOT_FOUND', 404);
      return { data: { ...library[lib[1]] } };
    }
    const li = path.match(/^\/accounts\/acc1\/line_items\/(\w+)$/);
    if (method === 'GET' && li) {
      if (!lineItems[li[1]]) throw new XAdsApiError('X Ads API 404: NOT_FOUND', 404);
      return { data: { ...lineItems[li[1]] } };
    }
    if (method === 'GET' && path === '/accounts/acc1/tweets') {
      return { data: String(query.tweet_ids).split(',').map((id) => tweets[id]).filter(Boolean) };
    }
    writes.push({ method, path, query, json });
    if (method === 'POST' && path === '/accounts/acc1/media_library') {
      library[query.media_key] = { media_key: query.media_key, media_type: query.media_key.startsWith('13_') ? 'VIDEO' : 'IMAGE', name: query.name };
      return { data: library[query.media_key] };
    }
    if (method === 'POST' && path === '/accounts/acc1/cards') return { data: { card_uri: 'card://9001' } };
    if (method === 'POST' && path === '/accounts/acc1/tweet') {
      const id = `18600000000000000${++seq}`;
      // X escapes & and appends a t.co link for media.
      tweets[id] = { id_str: id, full_text: `${String(query.text).replace(/&/g, '&amp;')} https://t.co/abc`, card_uri: query.card_uri };
      return { data: { id_str: id } };
    }
    if (method === 'POST' && path === '/accounts/acc1/promoted_tweets') {
      for (const t of String(query.tweet_ids).split(',')) promoted.push({ id: `pt${t}`, tweet_id: t });
      return { data: promoted };
    }
    throw new Error(`unexpected ${method} ${path}`);
  });
  const listAll = jest.fn(async ({ path }: any) => {
    if (path.endsWith('promotable_users')) return [{ user_id: '42', promotable_user_type: 'FULL' }, { user_id: '7', promotable_user_type: 'RETWEETS_ONLY' }];
    if (path.endsWith('promoted_tweets')) return promoted;
    return [];
  });
  return { library, tweets, writes, request, listAll };
}

function deps(x = fakeX(), over: Partial<XAdsWriteDeps> = {}) {
  const d: XAdsWriteDeps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    request: x.request as any,
    listAll: x.listAll as any,
    spendCeilingPolicy: () => null,
    secret: () => 'test-secret',
    now: () => NOW,
    consumedTokens: new Map(),
    resolveMediaUrl: jest.fn(async (_u: string, raw: unknown) => `https://fetch.example/${String(raw).split('/').pop()}`),
    download: jest.fn(async (url: string) => (url.endsWith('.mp4') ? MP4 : PNG)),
    uploadMedia: jest.fn(async (_b: Buffer, mime: string) => ({ mediaId: mime.startsWith('video') ? '300' : '150', mediaKey: mime.startsWith('video') ? '13_300' : '3_150', state: 'succeeded' as const })),
    pollMedia: jest.fn(async () => ({ state: 'succeeded' as const })),
    ...over,
  };
  return { d, x };
}

async function previewThenConfirm(args: any, d: XAdsWriteDeps) {
  const preview: any = await executeXAdsWrite('u1', args, session, 'USD', d);
  expect(preview.status).toBe('PREVIEW');
  return executeXAdsWrite('u1', { ...args, confirm: true, preview_token: preview.preview_token }, session, 'USD', d);
}

describe('ENG-3231 surface and paywall parity', () => {
  it('MEDIA UPLOAD and AD_POST CREATE are in the surface; nothing else on those entities is', () => {
    expect(() => assertXAdsToolkitCall('x_ads_write', { entity_type: 'MEDIA', action: 'UPLOAD' })).not.toThrow();
    expect(() => assertXAdsToolkitCall('x_ads_write', { entity_type: 'AD_POST', action: 'CREATE' })).not.toThrow();
    for (const bad of [{ entity_type: 'MEDIA', action: 'CREATE' }, { entity_type: 'AD_POST', action: 'ACTIVATE' }, { entity_type: 'AD_POST', action: 'UPDATE' }]) {
      expect(() => assertXAdsToolkitCall('x_ads_write', bad)).toThrow(MetaToolkitRefusal);
    }
    const write: any = getXAdsToolkitManifest()[1];
    expect(write.inputSchema.properties.entity_type.enum).toEqual(expect.arrayContaining(['MEDIA', 'AD_POST']));
    expect(write.description).toMatch(/MEDIA UPLOAD/);
    expect(write.description).toMatch(/AD_POST CREATE/);
  });

  it('neither can make anything live, so neither hits the publish paywall; ACTIVATE still does', () => {
    expect(isZomaPublishWrite('x_ads', { entity_type: 'MEDIA', action: 'UPLOAD' })).toBe(false);
    expect(isZomaPublishWrite('x_ads', { entity_type: 'AD_POST', action: 'CREATE' })).toBe(false);
    expect(isZomaPublishWrite('x_ads', { entity_type: 'LINE_ITEM', action: 'ACTIVATE' })).toBe(true);
  });
});

describe('ENG-3231 MEDIA UPLOAD', () => {
  it('image: behind the write gate, uploaded, registered in the media library and read back CONFIRMED (no preview needed)', async () => {
    const { d, x } = deps();
    const r: any = await executeXAdsWrite('u1', { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'IMAGE', media_url: 'https://cdn.example/a.png', name: 'Hero' }, session, 'USD', d);
    expect(d.assertReady).toHaveBeenCalledWith('u1');
    expect(d.uploadMedia).toHaveBeenCalledWith(PNG, 'image/png', 'tweet_image', expect.objectContaining({ credentials: session.credentials }));
    expect(r).toMatchObject({ success: true, verification: 'CONFIRMED', media_key: '3_150', id: '3_150', media_type: 'IMAGE' });
    expect(r.next_step).toMatch(/AD_POST/);
    expect(x.writes).toEqual([{ method: 'POST', path: '/accounts/acc1/media_library', query: { media_key: '3_150', name: 'Hero' }, json: undefined }]);
  });

  it('a file that is not what media_type says is refused before anything reaches X', async () => {
    const { d, x } = deps();
    await expect(executeXAdsWrite('u1', { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'IMAGE', media_url: 'https://cdn.example/a.mp4' }, session, 'USD', d))
      .rejects.toThrow(/not a JPG, PNG, GIF or WebP image/);
    await expect(executeXAdsWrite('u1', { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'VIDEO', media_url: 'https://cdn.example/a.png' }, session, 'USD', d))
      .rejects.toThrow(/not an MP4 or MOV video/);
    expect(d.uploadMedia).not.toHaveBeenCalled();
    expect(x.writes).toHaveLength(0);
  });

  it('a payment-method / connection gate failure stops before any download or upload', async () => {
    const { ZomaNotReadyError } = jest.requireMock('../mcp/zomaOnboarding');
    const { d } = deps(undefined, { assertReady: jest.fn().mockRejectedValue(new ZomaNotReadyError('Add a payment method first.')) });
    await expect(executeXAdsWrite('u1', { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'IMAGE', media_url: 'https://cdn.example/a.png' }, session, 'USD', d))
      .rejects.toThrow(/payment method/);
    expect(d.download).not.toHaveBeenCalled();
  });

  it('video still processing → PROCESSING with media_key (not registered); re-check with media_key registers it once', async () => {
    const { d, x } = deps(undefined, {
      uploadMedia: jest.fn(async () => ({ mediaId: '300', mediaKey: '13_300', state: 'in_progress' as const })),
    });
    const first: any = await executeXAdsWrite('u1', { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'VIDEO', media_url: 'https://cdn.example/v.mp4' }, session, 'USD', d);
    expect(d.uploadMedia).toHaveBeenCalledWith(MP4, 'video/mp4', 'amplify_video', expect.anything());
    expect(first).toMatchObject({ success: false, status: 'PROCESSING', media_key: '13_300' });
    expect(first).not.toHaveProperty('verification'); // not metered as a write that reached the library
    expect(x.writes).toHaveLength(0);

    const recheck = { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'VIDEO', media_key: '13_300' };
    const done: any = await executeXAdsWrite('u1', recheck, session, 'USD', d);
    expect(d.pollMedia).toHaveBeenCalledWith('300', expect.anything(), 1);
    expect(done).toMatchObject({ success: true, verification: 'CONFIRMED', media_key: '13_300', media_type: 'VIDEO' });
    expect(x.writes).toHaveLength(1);

    // Already in the library: confirmed again without a second registration or upload.
    await expect(executeXAdsWrite('u1', recheck, session, 'USD', d)).resolves.toMatchObject({ verification: 'CONFIRMED' });
    expect(x.writes).toHaveLength(1);
    expect(d.uploadMedia).toHaveBeenCalledTimes(1);
  });

  it('X failing to process the media is a refusal and nothing is registered', async () => {
    const { d, x } = deps(undefined, { uploadMedia: jest.fn(async () => ({ mediaId: '300', mediaKey: '13_300', state: 'failed' as const, error: 'InvalidMedia' })) });
    await expect(executeXAdsWrite('u1', { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'VIDEO', media_url: 'https://cdn.example/v.mp4' }, session, 'USD', d))
      .rejects.toThrow(/could not process this media \(InvalidMedia\)/);
    expect(x.writes).toHaveLength(0);
  });

  it('validation: exactly one of media_url / media_key, a known media_type', async () => {
    const { d } = deps();
    for (const args of [
      { media_type: 'IMAGE' },
      { media_type: 'IMAGE', media_url: 'https://a/b.png', media_key: '3_1' },
      { media_type: 'GIF', media_url: 'https://a/b.gif' },
      { media_type: 'VIDEO', media_key: 'not-a-key' },
    ]) {
      await expect(executeXAdsWrite('u1', { entity_type: 'MEDIA', action: 'UPLOAD', ...args }, session, 'USD', d)).rejects.toBeInstanceOf(MetaToolkitRefusal);
    }
    expect(d.assertReady).not.toHaveBeenCalled();
  });

  it('sniffs media by content, not by name', () => {
    expect(sniffXMedia(PNG)).toEqual({ mime: 'image/png', category: 'tweet_image' });
    expect(sniffXMedia(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toEqual({ mime: 'image/jpeg', category: 'tweet_image' });
    expect(sniffXMedia(Buffer.from('GIF89a......'))).toEqual({ mime: 'image/gif', category: 'tweet_gif' });
    expect(sniffXMedia(MP4)).toEqual({ mime: 'video/mp4', category: 'amplify_video' });
    expect(sniffXMedia(Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypqt  ')]))).toEqual({ mime: 'video/quicktime', category: 'amplify_video' });
    expect(sniffXMedia(Buffer.from('<html>'))).toBeNull();
  });
});

describe('ENG-3231 AD_POST CREATE', () => {
  it('preview sends nothing; confirm creates one promoted-only post with the media, read back; its id promotes on a line item', async () => {
    const { d, x } = deps();
    const args = { entity_type: 'AD_POST', action: 'CREATE', text: 'Ship faster & cheaper', media_keys: ['3_111', '3_112'] };
    const preview: any = await executeXAdsWrite('u1', args, session, 'USD', d);
    expect(preview.status).toBe('PREVIEW');
    expect(preview.preview).toMatch(/promoted-only \(nullcast\) post as X user 42/);
    expect(preview.preview).toMatch(/spends nothing/);
    expect(x.writes).toHaveLength(0);

    const done: any = await executeXAdsWrite('u1', { ...args, confirm: true, preview_token: preview.preview_token }, session, 'USD', d);
    expect(done).toMatchObject({ success: true, verification: 'CONFIRMED', post_id: '186000000000000001', id: '186000000000000001' });
    expect(done.next_step).toMatch(/PROMOTED_TWEET/);
    expect(x.writes).toHaveLength(1);
    expect(x.writes[0]).toMatchObject({ method: 'POST', path: '/accounts/acc1/tweet', query: { text: 'Ship faster & cheaper', nullcast: true, as_user_id: '42', media_keys: '3_111,3_112' } });
    expect(x.writes[0].query).not.toHaveProperty('entity_status');

    // Single use.
    await expect(executeXAdsWrite('u1', { ...args, confirm: true, preview_token: preview.preview_token }, session, 'USD', d)).rejects.toThrow(/already used/);
    expect(x.writes).toHaveLength(1);

    // PROMOTED_TWEET CREATE takes the new post id (on a PAUSED line item: nothing spends).
    const promoted: any = await previewThenConfirm({ entity_type: 'PROMOTED_TWEET', action: 'CREATE', line_item_id: 'l1', tweet_ids: [done.post_id] }, d);
    expect(promoted).toMatchObject({ success: true, verification: 'CONFIRMED', promoted_tweet_ids: [`pt${done.post_id}`] });
  });

  it('a token is bound to the exact text and media', async () => {
    const { d, x } = deps();
    const args = { entity_type: 'AD_POST', action: 'CREATE', text: 'Hello', media_keys: ['3_111'] };
    const preview: any = await executeXAdsWrite('u1', args, session, 'USD', d);
    await expect(executeXAdsWrite('u1', { ...args, text: 'Hello!', confirm: true, preview_token: preview.preview_token }, session, 'USD', d)).rejects.toThrow(/does not match/);
    await expect(executeXAdsWrite('u1', { ...args, media_keys: ['3_112'], confirm: true, preview_token: preview.preview_token }, session, 'USD', d)).rejects.toThrow(/does not match/);
    expect(x.writes).toHaveLength(0);
  });

  it('website card: one media, card created first, the post carries the card_uri', async () => {
    const { d, x } = deps();
    const done: any = await previewThenConfirm({
      entity_type: 'AD_POST', action: 'CREATE', text: 'Try it', media_keys: ['13_200'], website_url: 'https://zoma.example/launch', headline: 'Launch week',
    }, d);
    expect(done).toMatchObject({ success: true, verification: 'CONFIRMED', card_uri: 'card://9001' });
    expect(x.writes.map((w) => w.path)).toEqual(['/accounts/acc1/cards', '/accounts/acc1/tweet']);
    expect(x.writes[0].json.components).toEqual([
      { type: 'MEDIA', media_key: '13_200' },
      { type: 'DETAILS', title: 'Launch week', destination: { type: 'WEBSITE', url: 'https://zoma.example/launch' } },
    ]);
    expect(x.writes[1].query).toMatchObject({ card_uri: 'card://9001', nullcast: true });
    expect(x.writes[1].query).not.toHaveProperty('media_keys');
  });

  it('refuses unknown media, video mixed with images, a card with several media, and bad text — before any token', async () => {
    const { d, x } = deps();
    const base = { entity_type: 'AD_POST', action: 'CREATE', text: 'Hi' };
    await expect(executeXAdsWrite('u1', { ...base, media_keys: ['3_999'] }, session, 'USD', d)).rejects.toThrow(/not in this X Ads account's media library/);
    await expect(executeXAdsWrite('u1', { ...base, media_keys: ['3_111', '13_200'] }, session, 'USD', d)).rejects.toThrow(/exactly one video/);
    await expect(executeXAdsWrite('u1', { ...base, media_keys: ['3_111', '3_112'], website_url: 'https://a.example', headline: 'H' }, session, 'USD', d)).rejects.toThrow(/exactly one image or video/);
    await expect(executeXAdsWrite('u1', { ...base, media_keys: ['3_111'], website_url: 'http://a.example', headline: 'H' }, session, 'USD', d)).rejects.toThrow(/https/);
    await expect(executeXAdsWrite('u1', { ...base, text: 'x'.repeat(281), media_keys: ['3_111'] }, session, 'USD', d)).rejects.toThrow(/1-280/);
    await expect(executeXAdsWrite('u1', { ...base, media_keys: [] }, session, 'USD', d)).rejects.toThrow(/1-4/);
    await expect(executeXAdsWrite('u1', { ...base, media_keys: ['3_111'], entity_status: 'ACTIVE' }, session, 'USD', d)).rejects.toThrow(/always PAUSED/);
    expect(x.writes).toHaveLength(0);
  });

  it('no definite answer from X is UNCONFIRMED; a post whose read-back text differs is MISMATCH', async () => {
    const x = fakeX();
    const real = x.request.getMockImplementation()!;
    x.request.mockImplementation(async (o: any) => {
      if (o.path === '/accounts/acc1/tweet') throw new XAdsApiError('X Ads API 503: OVER_CAPACITY', 503);
      return real(o);
    });
    const args = { entity_type: 'AD_POST', action: 'CREATE', text: 'Hi', media_keys: ['3_111'] };
    await expect(previewThenConfirm(args, deps(x).d)).resolves.toMatchObject({ success: false, verification: 'UNCONFIRMED' });

    const y = fakeX();
    const realY = y.request.getMockImplementation()!;
    y.request.mockImplementation(async (o: any) => {
      const r = await realY(o);
      if (o.path === '/accounts/acc1/tweets') r.data[0].full_text = 'Something else';
      return r;
    });
    await expect(previewThenConfirm(args, deps(y).d)).resolves.toMatchObject({ success: false, verification: 'MISMATCH', mismatched_fields: ['text'] });
  });
});

describe('ENG-3231 xUploadMedia (HTTP boundary)', () => {
  const ok = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) });

  it('INIT → APPEND per segment → FINALIZE → STATUS until succeeded, all OAuth-signed', async () => {
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(ok({ data: { id: '300', media_key: '13_300' } }))
      .mockResolvedValueOnce(ok({}))
      .mockResolvedValueOnce(ok({}))
      .mockResolvedValueOnce(ok({ data: { id: '300', media_key: '13_300', processing_info: { state: 'pending', check_after_secs: 2 } } }))
      .mockResolvedValueOnce(ok({ data: { processing_info: { state: 'in_progress', check_after_secs: 3 } } }))
      .mockResolvedValueOnce(ok({ data: { processing_info: { state: 'succeeded' } } }));
    const sleep = jest.fn().mockResolvedValue(undefined);
    const bytes = Buffer.alloc(10);
    const r = await xUploadMedia(bytes, 'video/mp4', 'amplify_video', { credentials: session.credentials, fetchImpl, sleep, now: () => NOW, segmentBytes: 6 });
    expect(r).toEqual({ mediaId: '300', mediaKey: '13_300', state: 'succeeded' });
    const calls = fetchImpl.mock.calls.map(([url, init]) => `${init.method} ${url}`);
    expect(calls).toEqual([
      'POST https://api.x.com/2/media/upload/initialize',
      'POST https://api.x.com/2/media/upload/300/append',
      'POST https://api.x.com/2/media/upload/300/append',
      'POST https://api.x.com/2/media/upload/300/finalize',
      'GET https://api.x.com/2/media/upload?command=STATUS&media_id=300',
      'GET https://api.x.com/2/media/upload?command=STATUS&media_id=300',
    ]);
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({ media_type: 'video/mp4', total_bytes: 10, media_category: 'amplify_video' });
    expect((fetchImpl.mock.calls[2][1].body as FormData).get('segment_index')).toBe('1');
    expect(fetchImpl.mock.calls.every(([, init]) => /^OAuth .*oauth_token="t"/.test(init.headers.Authorization))).toBe(true);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([2000, 3000]);
  });

  it('polling is bounded: still processing at the deadline returns in_progress', async () => {
    let t = NOW;
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(ok({ data: { id: '300', media_key: '13_300' } }))
      .mockResolvedValueOnce(ok({}))
      .mockResolvedValueOnce(ok({ data: { id: '300', media_key: '13_300', processing_info: { state: 'pending', check_after_secs: 10 } } }))
      .mockResolvedValue(ok({ data: { processing_info: { state: 'in_progress', check_after_secs: 10 } } }));
    const sleep = jest.fn(async (ms: number) => { t += ms; });
    const r = await xUploadMedia(Buffer.alloc(4), 'video/mp4', 'amplify_video', { credentials: session.credentials, fetchImpl, sleep, now: () => t, maxWaitMs: 35_000 });
    expect(r).toMatchObject({ mediaKey: '13_300', state: 'in_progress' });
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it('an X error is an XAdsApiError with its status', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ status: 400, text: async () => JSON.stringify({ errors: [{ message: 'Unsupported media type' }] }) });
    await expect(xUploadMedia(Buffer.alloc(4), 'image/png', 'tweet_image', { credentials: session.credentials, fetchImpl }))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/Unsupported media type/) });
  });
});

describe('ENG-3231 zoma_prepare_upload readiness includes X Ads', () => {
  const { ZomaNotReadyError } = jest.requireMock('../mcp/zomaOnboarding');
  const saved = { g: process.env.ZOMA_GOOGLE_ENABLED, x: process.env.ZOMA_X_ADS_ENABLED };
  afterEach(() => {
    for (const [k, v] of [['ZOMA_GOOGLE_ENABLED', saved.g], ['ZOMA_X_ADS_ENABLED', saved.x]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { assertZomaUploadReady } = require('../mcp/metaToolkitCreatives');
  const readyOn = (platform: string | undefined) => jest.fn(async (_u: string, _x?: unknown, p?: string) => {
    if (p !== platform) throw new ZomaNotReadyError(`not ready on ${p ?? 'meta'}`);
  });

  it('an X-only user may stage a file while X Ads is enabled', async () => {
    process.env.ZOMA_X_ADS_ENABLED = 'true';
    process.env.ZOMA_GOOGLE_ENABLED = 'true';
    const check = readyOn('x_ads');
    await expect(assertZomaUploadReady('u1', check)).resolves.toBeUndefined();
    expect(check.mock.calls.map((c) => c[2])).toEqual([undefined, 'google_ads', 'x_ads']);
  });

  it('with X Ads disabled, an X-only user is refused (X is never consulted)', async () => {
    delete process.env.ZOMA_X_ADS_ENABLED;
    process.env.ZOMA_GOOGLE_ENABLED = 'true';
    const check = readyOn('x_ads');
    await expect(assertZomaUploadReady('u1', check)).rejects.toThrow(/google_ads/);
    expect(check.mock.calls.map((c) => c[2])).toEqual([undefined, 'google_ads']);
  });

  it('a Meta-ready user is never checked further', async () => {
    process.env.ZOMA_X_ADS_ENABLED = 'true';
    const check = readyOn(undefined);
    await expect(assertZomaUploadReady('u1', check)).resolves.toBeUndefined();
    expect(check).toHaveBeenCalledTimes(1);
  });
});
