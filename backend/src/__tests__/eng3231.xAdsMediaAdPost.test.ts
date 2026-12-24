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

import { acquireXMediaUploadSlot, executeXAdsWrite, sniffXMedia, X_MEDIA_MAX_CONCURRENT_UPLOADS, type XAdsWriteDeps } from '../mcp/xAdsToolkitWrites';
import { assertXAdsToolkitCall, getXAdsToolkitManifest } from '../mcp/xAdsToolkitManifest';
import { handleXAdsToolkitCall } from '../mcp/xAdsToolkitGateway';
import { isZomaPublishWrite } from '../mcp/zomaBilling';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { XAdsApiError } from '../services/xAdsClient';
import { xUploadMedia, XMediaUploadError, type XMediaSource } from '../services/xMediaUpload';
import { zomaNextStep } from '../mcp/zomaNextStep';
import { defaultPinnedStreamRequest } from '../utils/ssrfGuard';

// ENG-3231: MEDIA UPLOAD / AD_POST CREATE are behind their own flag; on for this file except where a test turns it off.
const savedMediaFlag = process.env.ZOMA_X_ADS_MEDIA_ENABLED;
beforeEach(() => { process.env.ZOMA_X_ADS_MEDIA_ENABLED = 'true'; });
afterAll(() => {
  if (savedMediaFlag === undefined) delete process.env.ZOMA_X_ADS_MEDIA_ENABLED; else process.env.ZOMA_X_ADS_MEDIA_ENABLED = savedMediaFlag;
});

const NOW = Date.parse('2026-11-20T00:00:00Z');
const session = { accountId: 'acc1', credentials: { consumerKey: 'ck', consumerSecret: 'cs', token: 't', tokenSecret: 'ts' } };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(64)]);

/** A download as the server sees it: streamed in small chunks, with or without a declared length. */
function streamOf(buf: Buffer, opts: { declared?: boolean; chunk?: number } = {}) {
  const size = opts.chunk ?? 5;
  async function* body() {
    for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, i + size);
  }
  return { ...(opts.declared === false ? {} : { contentLength: buf.length }), body: body(), close: jest.fn() };
}
async function drain(source: XMediaSource): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of source.chunks) parts.push(Buffer.from(c));
  return Buffer.concat(parts);
}

function fakeX() {
  const library: Record<string, any> = {
    '3_111': { media_key: '3_111', media_type: 'IMAGE', media_status: 'TRANSCODE_COMPLETED', name: 'hero', media_url: 'https://pbs.twimg.com/media/hero.jpg' },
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
    openMedia: jest.fn(async (url: string) => streamOf(url.endsWith('.mp4') ? MP4 : PNG)),
    uploadMedia: jest.fn(async (source: XMediaSource, mime: string) => {
      await drain(source);
      return { mediaId: mime.startsWith('video') ? '300' : '150', mediaKey: mime.startsWith('video') ? '13_300' : '3_150', state: 'succeeded' as const };
    }),
    pollMedia: jest.fn(async () => ({ state: 'succeeded' as const })),
    inspectImage: jest.fn(async () => ({ format: 'jpeg', bytes: 400_000, width: 1200 })),
    assertPublishAllowed: jest.fn().mockResolvedValue(undefined),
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
    expect(d.uploadMedia).toHaveBeenCalledWith(expect.objectContaining({ totalBytes: PNG.length }), 'image/png', 'tweet_image',
      expect.objectContaining({ credentials: session.credentials, additionalOwners: ['42'] }));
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
    expect(d.openMedia).not.toHaveBeenCalled();
  });

  it('video still processing → PROCESSING with media_key (not registered); re-check with media_key registers it once', async () => {
    const { d, x } = deps(undefined, {
      uploadMedia: jest.fn(async () => ({ mediaId: '300', mediaKey: '13_300', state: 'in_progress' as const })),
    });
    const first: any = await executeXAdsWrite('u1', { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'VIDEO', media_url: 'https://cdn.example/v.mp4' }, session, 'USD', d);
    expect(d.uploadMedia).toHaveBeenCalledWith(expect.objectContaining({ totalBytes: MP4.length }), 'video/mp4', 'amplify_video', expect.anything());
    expect(first).toMatchObject({ success: false, status: 'PROCESSING', media_key: '13_300' });
    // Its own next step: wait and re-check with the key, not "fix the error and retry".
    expect(first.next_step).toMatch(/Wait about a minute, then re-check: .*media_key "13_300".*do not send the file again/);
    expect(first).not.toHaveProperty('verification'); // not metered as a write that reached the library
    expect(x.writes).toHaveLength(0);

    const recheck = { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'VIDEO', media_key: '13_300' };
    const done: any = await executeXAdsWrite('u1', recheck, session, 'USD', d);
    expect(d.pollMedia).toHaveBeenCalledWith('300', expect.anything(), 1);
    expect(done).toMatchObject({ success: true, verification: 'CONFIRMED', media_key: '13_300', media_type: 'VIDEO' });
    expect(x.writes).toHaveLength(1);

    // Already in the library: READY without a second registration or upload, and not a write (no verification → not metered).
    const again: any = await executeXAdsWrite('u1', recheck, session, 'USD', d);
    expect(again).toMatchObject({ success: true, status: 'READY', media_key: '13_300' });
    expect(again).not.toHaveProperty('verification');
    expect(x.writes).toHaveLength(1);
    expect(d.uploadMedia).toHaveBeenCalledTimes(1);
  });

  it('X failing to process the media is a refusal and nothing is registered', async () => {
    const { d, x } = deps(undefined, { uploadMedia: jest.fn(async () => ({ mediaId: '300', mediaKey: '13_300', state: 'failed' as const, error: 'InvalidMedia' })) as any });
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
      { media_type: 'IMAGE', media_url: 'https://a/b.png', name: 'n'.repeat(101) },
      { media_type: 'IMAGE', media_url: 'https://a/b.png', as_user_id: 'abc' },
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
    const r = await xUploadMedia(bytes, 'video/mp4', 'amplify_video', { credentials: session.credentials, fetchImpl, sleep, now: () => NOW, segmentBytes: 6, additionalOwners: ['42'] });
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
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({ media_type: 'video/mp4', total_bytes: 10, media_category: 'amplify_video', additional_owners: ['42'] });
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

  it('with the X media flag off, an X-only user is refused (X is never consulted)', async () => {
    process.env.ZOMA_X_ADS_ENABLED = 'true';
    process.env.ZOMA_GOOGLE_ENABLED = 'true';
    delete process.env.ZOMA_X_ADS_MEDIA_ENABLED;
    const check = readyOn('x_ads');
    await expect(assertZomaUploadReady('u1', check)).rejects.toThrow(/google_ads/);
    expect(check.mock.calls.map((c) => c[2])).toEqual([undefined, 'google_ads']);
  });

  it('next_step offers X for images and mp4/mov, never for .webm, and not while the media flag is off', async () => {
    process.env.ZOMA_X_ADS_ENABLED = 'true';
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { prepareZomaUpload } = require('../mcp/metaToolkitCreatives');
    const d: any = {
      assertReady: jest.fn().mockResolvedValue(undefined),
      bucket: () => 'b',
      presignPut: (key: string) => `https://b.s3.amazonaws.com/${key}?sig`,
      now: () => NOW,
    };
    const step = async (filename: string) => (await prepareZomaUpload('u1', { filename }, d)).next_step as string;
    expect(await step('a.png')).toContain('x_ads_write entity_type MEDIA, action UPLOAD, media_type IMAGE');
    expect(await step('a.mp4')).toContain('media_type VIDEO, media_url = file_url (X Ads; at most 512 MB for this file type)');
    // A known size over X's limit is not sent to X (it would be refused after the user uploaded it); GIF has its own, larger limit.
    const sized = async (filename: string, size_bytes: number) => (await prepareZomaUpload('u1', { filename, size_bytes }, d)).next_step as string;
    expect(await sized('a.png', 6 * 1024 * 1024)).not.toContain('x_ads_write');
    expect(await sized('a.png', 4 * 1024 * 1024)).toContain('x_ads_write');
    expect(await sized('a.gif', 8 * 1024 * 1024)).toContain('x_ads_write');
    expect(await sized('a.mp4', 600 * 1024 * 1024)).not.toContain('x_ads_write');
    expect(await step('a.webm')).not.toContain('x_ads_write');
    delete process.env.ZOMA_X_ADS_MEDIA_ENABLED;
    expect(await step('a.png')).not.toContain('x_ads_write');
  });

  it('a Meta-ready user is never checked further', async () => {
    process.env.ZOMA_X_ADS_ENABLED = 'true';
    const check = readyOn(undefined);
    await expect(assertZomaUploadReady('u1', check)).resolves.toBeUndefined();
    expect(check).toHaveBeenCalledTimes(1);
  });
});

describe('ENG-3231 review: ZOMA_X_ADS_MEDIA_ENABLED gates MEDIA UPLOAD and AD_POST CREATE', () => {
  it('flag off: both are refused before any readiness check or X call, and are not advertised', async () => {
    delete process.env.ZOMA_X_ADS_MEDIA_ENABLED;
    const { d, x } = deps();
    for (const args of [
      { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'IMAGE', media_url: 'https://cdn.example/a.png' },
      { entity_type: 'AD_POST', action: 'CREATE', text: 'Hi', media_keys: ['3_111'] },
    ]) {
      expect(() => assertXAdsToolkitCall('x_ads_write', args)).toThrow(/not enabled for X Ads yet/);
      await expect(executeXAdsWrite('u1', args, session, 'USD', d)).rejects.toBeInstanceOf(MetaToolkitRefusal);
    }
    expect(d.assertReady).not.toHaveBeenCalled();
    expect(x.request).not.toHaveBeenCalled();
    const write: any = getXAdsToolkitManifest()[1];
    expect(write.inputSchema.properties.entity_type.enum).toEqual(['CAMPAIGN', 'LINE_ITEM', 'PROMOTED_TWEET']);
    expect(write.inputSchema.properties.action.enum).not.toContain('UPLOAD');
    for (const key of ['media_type', 'media_url', 'media_key', 'media_keys', 'text', 'website_url', 'headline', 'as_user_id']) {
      expect(write.inputSchema.properties).not.toHaveProperty(key);
    }
    expect(write.description).not.toMatch(/MEDIA UPLOAD|AD_POST/);
    // The rest of X Ads is untouched.
    expect(() => assertXAdsToolkitCall('x_ads_write', { entity_type: 'PROMOTED_TWEET', action: 'CREATE' })).not.toThrow();
  });

  it('flag on: both are allowed and advertised (independent of ZOMA_X_ADS_ENABLED, which the gateway checks)', () => {
    process.env.ZOMA_X_ADS_MEDIA_ENABLED = 'true';
    expect(() => assertXAdsToolkitCall('x_ads_write', { entity_type: 'MEDIA', action: 'UPLOAD' })).not.toThrow();
    const write: any = getXAdsToolkitManifest()[1];
    expect(write.inputSchema.properties.entity_type.enum).toEqual(['CAMPAIGN', 'LINE_ITEM', 'PROMOTED_TWEET', 'MEDIA', 'AD_POST']);
    expect(write.inputSchema.properties).toHaveProperty('as_user_id');
    expect(getXAdsToolkitManifest(false)[1].inputSchema.properties).not.toHaveProperty('media_url');
  });

  it('only "true" turns it on', () => {
    for (const v of ['1', 'TRUE', 'yes', '']) {
      process.env.ZOMA_X_ADS_MEDIA_ENABLED = v;
      expect(() => assertXAdsToolkitCall('x_ads_write', { entity_type: 'AD_POST', action: 'CREATE' })).toThrow(MetaToolkitRefusal);
    }
  });
});

describe('ENG-3231 review: media owner (INIT additional_owners)', () => {
  it('defaults to the account FULL promotable user; as_user_id picks another FULL user; a non-FULL id is refused before any download', async () => {
    const x = fakeX();
    x.listAll.mockImplementation(async ({ path }: any) => (path.endsWith('promotable_users')
      ? [{ user_id: '42', promotable_user_type: 'FULL' }, { user_id: '43', promotable_user_type: 'FULL' }, { user_id: '7', promotable_user_type: 'RETWEETS_ONLY' }]
      : []));
    const { d } = deps(x);
    const base = { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'IMAGE', media_url: 'https://cdn.example/a.png' };
    await executeXAdsWrite('u1', { ...base, as_user_id: '43' }, session, 'USD', d);
    expect((d.uploadMedia as jest.Mock).mock.calls[0][3].additionalOwners).toEqual(['43']);
    await expect(executeXAdsWrite('u1', { ...base, as_user_id: '7' }, session, 'USD', d)).rejects.toThrow(/as_user_id 7 is not a full promotable user .*42, 43/);
    expect(d.openMedia).toHaveBeenCalledTimes(1);
  });

  it('AD_POST CREATE posts as as_user_id when given', async () => {
    const x = fakeX();
    const { d } = deps(x);
    const preview: any = await executeXAdsWrite('u1', { entity_type: 'AD_POST', action: 'CREATE', text: 'Hi', media_keys: ['3_111'], as_user_id: '42' }, session, 'USD', d);
    expect(preview.preview).toMatch(/as X user 42/);
    await expect(executeXAdsWrite('u1', { entity_type: 'AD_POST', action: 'CREATE', text: 'Hi', media_keys: ['3_111'], as_user_id: '7' }, session, 'USD', d))
      .rejects.toThrow(/not a full promotable user/);
  });
});

describe('ENG-3231 review: streaming and the upload concurrency limit', () => {
  const ok = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) });

  it('xUploadMedia re-cuts a chunked stream into exact segments without reading it whole', async () => {
    const appended: number[] = [];
    let read = 0;
    let maxAhead = 0;
    const fetchImpl = jest.fn(async (url: string, init: any) => {
      if (url.endsWith('/initialize')) return ok({ data: { id: '300', media_key: '13_300' } });
      if (url.endsWith('/append')) {
        const blob = (init.body as FormData).get('media') as Blob;
        appended.push(blob.size);
        maxAhead = Math.max(maxAhead, read - appended.reduce((a, b) => a + b, 0));
        return ok({});
      }
      return ok({ data: { id: '300', media_key: '13_300' } });
    });
    async function* chunks() {
      for (let i = 0; i < 25; i += 3) {
        read += Math.min(3, 25 - i);
        yield Buffer.alloc(Math.min(3, 25 - i));
      }
    }
    const r = await xUploadMedia({ totalBytes: 25, chunks: chunks() }, 'video/mp4', 'amplify_video', { credentials: session.credentials, fetchImpl, segmentBytes: 10 });
    expect(r).toMatchObject({ mediaKey: '13_300', state: 'succeeded' });
    expect(appended).toEqual([10, 10, 5]);
    expect(maxAhead).toBeLessThan(10 + 3); // never more than one segment plus one chunk buffered
  });

  it('a stream that is longer or shorter than declared fails the upload (and carries the media key)', async () => {
    const fetchImpl = jest.fn(async (url: string) => (url.endsWith('/initialize') ? ok({ data: { id: '300', media_key: '13_300' } }) : ok({})));
    await expect(xUploadMedia({ totalBytes: 4, chunks: [Buffer.alloc(6)] }, 'video/mp4', 'amplify_video', { credentials: session.credentials, fetchImpl }))
      .rejects.toMatchObject({ stage: 'append', mediaKey: '13_300', message: expect.stringMatching(/larger than the 4 bytes/) });
    await expect(xUploadMedia({ totalBytes: 9, chunks: [Buffer.alloc(6)] }, 'video/mp4', 'amplify_video', { credentials: session.credentials, fetchImpl }))
      .rejects.toThrow(/ended after 6 of 9 bytes/);
  });

  it('MEDIA UPLOAD hands X the whole file as a stream, head bytes included, then closes the download', async () => {
    const stream = streamOf(MP4, { chunk: 7 });
    let received: Buffer = Buffer.alloc(0);
    const { d } = deps(undefined, {
      openMedia: jest.fn(async () => stream),
      uploadMedia: jest.fn(async (source: XMediaSource) => {
        received = await drain(source);
        return { mediaId: '300', mediaKey: '13_300', state: 'succeeded' as const };
      }),
    });
    await executeXAdsWrite('u1', { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'VIDEO', media_url: 'https://cdn.example/v.mp4' }, session, 'USD', d);
    expect(received.equals(MP4)).toBe(true);
    expect(stream.close).toHaveBeenCalled();
  });

  it(`at most ${X_MEDIA_MAX_CONCURRENT_UPLOADS} uploads run at once; the next is refused before any download, and a slot frees when one ends`, async () => {
    let finish!: () => void;
    const gate = new Promise<void>((r) => { finish = r; });
    const { d } = deps(undefined, {
      uploadMedia: jest.fn(async (source: XMediaSource) => {
        await drain(source);
        await gate;
        return { mediaId: '150', mediaKey: '3_150', state: 'succeeded' as const };
      }),
    });
    const args = { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'IMAGE', media_url: 'https://cdn.example/a.png' };
    const running = [executeXAdsWrite('u1', args, session, 'USD', d), executeXAdsWrite('u1', args, session, 'USD', d)];
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await expect(executeXAdsWrite('u1', args, session, 'USD', d)).rejects.toThrow(/already running.*Nothing was sent to X/);
    expect(d.openMedia).toHaveBeenCalledTimes(2);
    finish();
    await Promise.all(running);
    // Slots are released (also on failure paths).
    const release = acquireXMediaUploadSlot();
    expect(release).not.toBeNull();
    release!();
  });

  it('a refused file still frees its slot', async () => {
    const { d } = deps();
    for (let i = 0; i < X_MEDIA_MAX_CONCURRENT_UPLOADS + 1; i += 1) {
      await expect(executeXAdsWrite('u1', { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'VIDEO', media_url: 'https://cdn.example/a.png' }, session, 'USD', d))
        .rejects.toThrow(/not an MP4 or MOV video/);
    }
  });

  it('oversized video: says video and the real limit; a video with no declared size is refused before X; an undeclared image is read and sent', async () => {
    const tooBig: any = deps(undefined, { openMedia: jest.fn(async () => { throw new Error('file too large: declared 999999999 bytes exceeds the 536870912-byte limit'); }) });
    await expect(executeXAdsWrite('u1', { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'VIDEO', media_url: 'https://cdn.example/v.mp4' }, session, 'USD', tooBig.d))
      .rejects.toThrow(/That video is larger than 512 MB/);
    const undeclared: any = deps(undefined, { openMedia: jest.fn(async (url: string) => streamOf(url.endsWith('.mp4') ? MP4 : PNG, { declared: false })) });
    await expect(executeXAdsWrite('u1', { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'VIDEO', media_url: 'https://cdn.example/v.mp4' }, session, 'USD', undeclared.d))
      .rejects.toThrow(/did not say how big the file is.*zoma_prepare_upload/);
    await expect(executeXAdsWrite('u1', { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'IMAGE', media_url: 'https://cdn.example/a.png' }, session, 'USD', undeclared.d))
      .resolves.toMatchObject({ verification: 'CONFIRMED' });
    expect((undeclared.d.uploadMedia as jest.Mock).mock.calls[0][0].totalBytes).toBe(PNG.length);
  });
});

describe('ENG-3231 review: X errors after the file reached X return media_key and how to resume', () => {
  const upload = { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'VIDEO', media_url: 'https://cdn.example/v.mp4' };

  it('STATUS 503 while processing → NEEDS_RECHECK with media_key (not "nothing was added"); not metered as a write', async () => {
    const { d, x } = deps(undefined, { uploadMedia: jest.fn(async () => { throw new XMediaUploadError('X media upload 503: Service Unavailable', 503, 'status', '300', '13_300'); }) });
    const r: any = await executeXAdsWrite('u1', upload, session, 'USD', d);
    expect(r).toMatchObject({ success: false, status: 'NEEDS_RECHECK', media_key: '13_300' });
    expect(r.message).toMatch(/error while processing the video \(X media upload 503/);
    expect(r.message).toMatch(/reached X as media_key 13_300/);
    expect(r.next_step).toMatch(/media_key "13_300"/);
    expect(r).not.toHaveProperty('verification');
    expect(x.writes).toHaveLength(0);
  });

  it('FINALIZE with no definite answer → NEEDS_RECHECK; a definite APPEND/INIT rejection is a refusal', async () => {
    const fin = deps(undefined, { uploadMedia: jest.fn(async () => { throw new XMediaUploadError('X media upload: no response was received (reset)', 0, 'finalize', '300', '13_300'); }) });
    await expect(executeXAdsWrite('u1', upload, session, 'USD', fin.d)).resolves.toMatchObject({ status: 'NEEDS_RECHECK', media_key: '13_300' });
    const app = deps(undefined, { uploadMedia: jest.fn(async () => { throw new XMediaUploadError('X media upload 400: bad segment', 400, 'append', '300', '13_300'); }) });
    await expect(executeXAdsWrite('u1', upload, session, 'USD', app.d)).rejects.toThrow(/upload did not complete .*Nothing was added to the media library/);
  });

  it('re-check: a STATUS 5xx stays resumable; X no longer knowing the upload (4xx) says upload again', async () => {
    const recheck = { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'VIDEO', media_key: '13_301' };
    const busy = deps(undefined, { pollMedia: jest.fn(async () => { throw new XAdsApiError('X media upload 503: busy', 503); }) });
    await expect(executeXAdsWrite('u1', recheck, session, 'USD', busy.d)).resolves.toMatchObject({ status: 'NEEDS_RECHECK', media_key: '13_301' });
    const gone = deps(undefined, { pollMedia: jest.fn(async () => { throw new XAdsApiError('X media upload 400: invalid media id', 400); }) });
    await expect(executeXAdsWrite('u1', recheck, session, 'USD', gone.d)).rejects.toThrow(/no longer has an upload for media_key 13_301.*again with media_url/);
  });

  it('media library refusal names the media_key and the re-check; an unknown answer gives a re-check next_step', async () => {
    const x = fakeX();
    const real = x.request.getMockImplementation()!;
    x.request.mockImplementation(async (o: any) => {
      if (o.method === 'POST' && o.path === '/accounts/acc1/media_library') throw new XAdsApiError('X Ads API 400: INVALID', 400);
      return real(o);
    });
    await expect(executeXAdsWrite('u1', upload, session, 'USD', deps(x).d)).rejects.toThrow(/media_key 13_300 .*re-check later with .*media_key "13_300"/);

    const y = fakeX();
    const realY = y.request.getMockImplementation()!;
    y.request.mockImplementation(async (o: any) => {
      if (o.method === 'POST' && o.path === '/accounts/acc1/media_library') throw new XAdsApiError('X Ads API 503: OVER_CAPACITY', 503);
      return realY(o);
    });
    const r: any = await executeXAdsWrite('u1', upload, session, 'USD', deps(y).d);
    expect(r).toMatchObject({ verification: 'UNCONFIRMED', media_key: '13_300' });
    expect(r.next_step).toMatch(/never adds the file twice.*media_key "13_300"/);
  });
});

describe('ENG-3231 review: AD_POST outcome guidance and website card image rules', () => {
  const args = { entity_type: 'AD_POST', action: 'CREATE', text: 'Hi', media_keys: ['3_111'] };

  it('an unknown post outcome does not send the user to x_ads_read (it cannot list posts) and warns against a blind retry', async () => {
    const x = fakeX();
    const real = x.request.getMockImplementation()!;
    x.request.mockImplementation(async (o: any) => {
      if (o.path === '/accounts/acc1/tweet') throw new XAdsApiError('X Ads API 503: OVER_CAPACITY', 503);
      return real(o);
    });
    const r: any = await previewThenConfirm(args, deps(x).d);
    expect(r.verification).toBe('UNCONFIRMED');
    expect(r.message).toMatch(/x_ads_read cannot list posts/);
    expect(r.message).toMatch(/ads\.x\.com/);
    expect(r.message).not.toMatch(/re-read with x_ads_read/i);
  });

  it('a website card that fails (even with no definite answer) before the post is sent says no post was created; nothing is UNCONFIRMED', async () => {
    const x = fakeX();
    const real = x.request.getMockImplementation()!;
    x.request.mockImplementation(async (o: any) => {
      if (o.path === '/accounts/acc1/cards') throw new XAdsApiError('X Ads API 503: OVER_CAPACITY', 503);
      return real(o);
    });
    const card = { ...args, media_keys: ['13_200'], website_url: 'https://zoma.example', headline: 'H' };
    await expect(previewThenConfirm(card, deps(x).d)).rejects.toThrow(/post was not sent and no post was created/);
    const posted = x.request.mock.calls.map(([o]: any) => o).filter((o: any) => o.method === 'POST').map((o: any) => o.path);
    expect(posted).toEqual(['/accounts/acc1/cards']); // the post itself was never attempted
  });

  it('a card image must be JPG/PNG/BMP, <= 3 MB, >= 800 px wide — checked at preview, before any token', async () => {
    const card = { ...args, website_url: 'https://zoma.example', headline: 'H' };
    for (const [info, why] of [
      [{ format: 'webp', bytes: 100_000, width: 1200 }, /WEBP, not JPG, PNG or BMP/],
      [{ format: 'png', bytes: 3.5 * 1048576, width: 1200 }, /3\.5 MB \(max 3 MB\)/],
      [{ format: 'unknown', bytes: Infinity, width: 0 }, /larger than 3 MB/],
      [{ format: 'jpeg', bytes: 100_000, width: 640 }, /640 px wide \(min 800\)/],
    ] as const) {
      const { d, x } = deps(undefined, { inspectImage: jest.fn(async () => info) as any });
      await expect(executeXAdsWrite('u1', card, session, 'USD', d)).rejects.toThrow(why);
      expect(d.inspectImage).toHaveBeenCalledWith('https://pbs.twimg.com/media/hero.jpg');
      expect(x.writes).toHaveLength(0);
    }
    const ok = deps(undefined, { inspectImage: jest.fn(async () => ({ format: 'bmp', bytes: 2_000_000, width: 800 })) });
    await expect(executeXAdsWrite('u1', card, session, 'USD', ok.d)).resolves.toMatchObject({ status: 'PREVIEW' });
    // An image without a file URL cannot be checked, so it is refused (fail closed).
    const noUrl = deps();
    await expect(executeXAdsWrite('u1', { ...card, media_keys: ['3_112'] }, session, 'USD', noUrl.d)).rejects.toThrow(/cannot be checked against the website card rules/);
    // Video cards and cardless image posts are not image-checked.
    await executeXAdsWrite('u1', args, session, 'USD', noUrl.d);
    expect(noUrl.d.inspectImage).not.toHaveBeenCalled();
  });
});

describe('ENG-3231 review: PROMOTED_TWEET CREATE on an ACTIVE line item needs the Zoma plan', () => {
  it('ACTIVE: the paywall runs at preview (and confirm); a refusal stops before any token or write', async () => {
    const x = fakeX();
    const real = x.request.getMockImplementation()!;
    x.request.mockImplementation(async (o: any) => {
      const r = await real(o);
      if (o.path === '/accounts/acc1/line_items/l1') r.data.entity_status = 'ACTIVE';
      return r;
    });
    const promote = { entity_type: 'PROMOTED_TWEET', action: 'CREATE', line_item_id: 'l1', tweet_ids: ['186000000000000001'] };
    const { d } = deps(x);
    await previewThenConfirm(promote, d);
    expect(d.assertPublishAllowed).toHaveBeenCalledTimes(2);
    expect(d.assertPublishAllowed).toHaveBeenCalledWith('u1');

    const paywall = new Error('Start your Zoma plan to go live.');
    const refused = deps(x, { assertPublishAllowed: jest.fn().mockRejectedValue(paywall) });
    await expect(executeXAdsWrite('u1', promote, session, 'USD', refused.d)).rejects.toBe(paywall);
    expect(x.writes.filter((w) => w.path.endsWith('promoted_tweets'))).toHaveLength(1);
  });

  it('PAUSED line item: no paywall (nothing can spend)', async () => {
    const { d } = deps();
    await previewThenConfirm({ entity_type: 'PROMOTED_TWEET', action: 'CREATE', line_item_id: 'l1', tweet_ids: ['186000000000000001'] }, d);
    expect(d.assertPublishAllowed).not.toHaveBeenCalled();
  });

  it('the X gateway hands its paywall to the write', async () => {
    const executeWrite = jest.fn(async (_u: string, _a: any, _s: any, _c: string, extra?: any) => {
      await extra.assertPublishAllowed();
      return { status: 'PREVIEW' };
    });
    const assertPublishAllowed = jest.fn().mockResolvedValue(undefined);
    const account = {
      platform: 'x_ads', account_id: 'acc1', account_name: 'Acme on X',
      config: { account_type: 'x_ads', ad_account_id: 'acc1', currency: 'USD', token_expires_at: 0, access_token: 'enc-t', access_token_secret: 'enc-s' },
    };
    const r = await handleXAdsToolkitCall({ userId: 'u1', authMethod: 'api_key' as any }, { toolName: 'x_ads_write', args: { entity_type: 'PROMOTED_TWEET', action: 'CREATE' } }, {
      listAccounts: async () => [account as any],
      now: () => NOW,
      meter: async () => undefined,
      recordWrite: jest.fn() as any,
      accessError: (m) => new Error(m),
      decrypt: (c) => c.replace('enc-', ''),
      getAppCredentials: async () => ({ consumerKey: 'ck', consumerSecret: 'cs' }) as any,
      executeWrite,
      assertPublishAllowed,
    });
    expect(r).toMatchObject({ status: 'PREVIEW' });
    expect(executeWrite).toHaveBeenCalledTimes(1);
    expect(assertPublishAllowed).toHaveBeenCalledTimes(1);
  });
});

describe('ENG-3231 review 2: AD_POST failures carry their own next_step (no PREVIEW / retry heuristic)', () => {
  const args = { entity_type: 'AD_POST', action: 'CREATE', text: 'Hi', media_keys: ['3_111'] };
  /** The next_step the user's agent finally sees, exactly as the MCP route computes it. */
  const finalNextStep = (r: any) => zomaNextStep('x_ads_write', { ...args, confirm: true }, r) ?? r.next_step;
  const noRetryOrConfirm = (text: string) => {
    expect(text).not.toMatch(/retry|confirm|call again/i);
    expect(text).toMatch(/ads\.x\.com/);
  };

  it('503 creating the post: do not send it again; check the promoted-only posts on X first', async () => {
    const x = fakeX();
    const real = x.request.getMockImplementation()!;
    x.request.mockImplementation(async (o: any) => {
      if (o.path === '/accounts/acc1/tweet') throw new XAdsApiError('X Ads API 503: OVER_CAPACITY', 503);
      return real(o);
    });
    const r: any = await previewThenConfirm(args, deps(x).d);
    expect(r).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
    expect(zomaNextStep('x_ads_write', { ...args, confirm: true }, r)).toBeNull(); // the result's own step wins
    noRetryOrConfirm(r.next_step);
    expect(r.next_step).toMatch(/Do not send this create again/);
    noRetryOrConfirm(finalNextStep(r));
  });

  it('read-back MISMATCH with a post id: do not create it again; check it on X, then promote that id', async () => {
    const x = fakeX();
    const real = x.request.getMockImplementation()!;
    x.request.mockImplementation(async (o: any) => {
      const r = await real(o);
      if (o.path === '/accounts/acc1/tweets') r.data[0].full_text = 'Something else';
      return r;
    });
    const r: any = await previewThenConfirm(args, deps(x).d);
    expect(r).toMatchObject({ success: false, verification: 'MISMATCH' });
    noRetryOrConfirm(finalNextStep(r));
    expect(r.next_step).toMatch(new RegExp(`Do not create this post again.*tweet_ids \\["${r.post_id}"\\]`));
  });

  it('read-back failing (X error) is UNCONFIRMED with the same no-re-create next_step', async () => {
    const x = fakeX();
    const real = x.request.getMockImplementation()!;
    x.request.mockImplementation(async (o: any) => {
      if (o.path === '/accounts/acc1/tweets') throw new XAdsApiError('X Ads API 500: INTERNAL', 500);
      return real(o);
    });
    const r: any = await previewThenConfirm(args, deps(x).d);
    expect(r).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
    noRetryOrConfirm(finalNextStep(r));
    expect(r.next_step).toMatch(/Do not create this post again/);
  });
});

describe('ENG-3231 review 2: a media library read error after the file reached X is resumable', () => {
  const failLibraryGet = (x: ReturnType<typeof fakeX>, status = 500) => {
    const real = x.request.getMockImplementation()!;
    x.request.mockImplementation(async (o: any) => {
      if ((o.method ?? 'GET') === 'GET' && /media_library\//.test(o.path)) throw new XAdsApiError(`X Ads API ${status}: INTERNAL_ERROR`, status);
      return real(o);
    });
  };

  it('GET 500 right after the upload → NEEDS_RECHECK with media_key and a re-check next_step; nothing registered', async () => {
    const x = fakeX();
    failLibraryGet(x);
    const r: any = await executeXAdsWrite('u1', { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'VIDEO', media_url: 'https://cdn.example/v.mp4' }, session, 'USD', deps(x).d);
    expect(r).toMatchObject({ success: false, status: 'NEEDS_RECHECK', media_key: '13_300' });
    expect(r.message).toMatch(/error reading the media library \(X Ads API 500/);
    expect(r.next_step).toMatch(/media_key "13_300"/);
    expect(x.writes).toHaveLength(0);
  });

  it('GET 500 on a re-check by media_key → NEEDS_RECHECK (not a thrown error); a non-X error still throws', async () => {
    const recheck = { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'IMAGE', media_key: '3_150' };
    const x = fakeX();
    failLibraryGet(x, 503);
    const { d } = deps(x);
    const r: any = await executeXAdsWrite('u1', recheck, session, 'USD', d);
    expect(r).toMatchObject({ success: false, status: 'NEEDS_RECHECK', media_key: '3_150' });
    expect(r.next_step).toMatch(/media_key "3_150"/);
    expect(d.pollMedia).not.toHaveBeenCalled();

    const y = fakeX();
    const realY = y.request.getMockImplementation()!;
    y.request.mockImplementation(async (o: any) => {
      if (/media_library\//.test(o.path)) throw new TypeError('boom');
      return realY(o);
    });
    await expect(executeXAdsWrite('u1', recheck, session, 'USD', deps(y).d)).rejects.toThrow('boom');
  });
});

describe('ENG-3231 review 2: the streaming download asks for the file uncompressed', () => {
  it('sends Accept-Encoding: identity and does not decompress', async () => {
    const axios = (await import('axios')).default;
    const get = jest.spyOn(axios, 'get').mockResolvedValue({ status: 200, headers: {}, data: null } as any);
    try {
      await defaultPinnedStreamRequest('https://cdn.example/v.mp4', { address: '93.184.216.34', family: 4 }, 1000, new AbortController().signal);
      const opts: any = get.mock.calls[0][1];
      expect(opts.headers).toMatchObject({ 'Accept-Encoding': 'identity' });
      expect(opts.decompress).toBe(false);
      expect(opts.responseType).toBe('stream');
    } finally {
      get.mockRestore();
    }
  });
});

describe('ENG-3231 review 3 (CodeRabbit on #4521)', () => {
  const args = { entity_type: 'AD_POST', action: 'CREATE', text: 'Hi', media_keys: ['3_111'] };

  it('a 2xx whose body cannot be read is UNCONFIRMED, never "nothing was changed" (a retry would duplicate the post)', async () => {
    const x = fakeX();
    const real = x.request.getMockImplementation()!;
    x.request.mockImplementation(async (o: any) => {
      if (o.path === '/accounts/acc1/tweet') throw new XAdsApiError('X Ads API returned a response that is not JSON.', 200);
      return real(o);
    });
    const r: any = await previewThenConfirm(args, deps(x).d);
    expect(r).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
    expect(r.next_step).toMatch(/Do not send this create again/);
  });

  it('a definite 4xx on the post is still a refusal (no post exists)', async () => {
    const x = fakeX();
    const real = x.request.getMockImplementation()!;
    x.request.mockImplementation(async (o: any) => {
      if (o.path === '/accounts/acc1/tweet') throw new XAdsApiError('X Ads API 400: BAD', 400);
      return real(o);
    });
    await expect(previewThenConfirm(args, deps(x).d)).rejects.toThrow(/X rejected the change, so nothing was changed/);
  });

  it('a website card the read-back does not show is UNCONFIRMED, not CONFIRMED', async () => {
    const x = fakeX();
    const real = x.request.getMockImplementation()!;
    x.request.mockImplementation(async (o: any) => {
      const r = await real(o);
      if (o.path === '/accounts/acc1/tweets') for (const t of r.data) delete t.card_uri;
      return r;
    });
    const r: any = await previewThenConfirm({ ...args, media_keys: ['13_200'], website_url: 'https://zoma.example/l', headline: 'H' }, deps(x).d);
    expect(r.verification).toBe('UNCONFIRMED');
    expect(r.success).toBe(false);
    expect(r.note).toMatch(/ads\.x\.com/);
    expect(r.note).not.toMatch(/Re-read it with x_ads_read/);
  });

  it('re-checking a media_key that failed processing is refused, not READY', async () => {
    const x = fakeX();
    x.library['3_113'] = { media_key: '3_113', media_type: 'IMAGE', media_status: 'TRANSCODE_FAILED' };
    await expect(executeXAdsWrite('u1', { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'IMAGE', media_key: '3_113' }, session, 'USD', deps(x).d))
      .rejects.toThrow(/failed processing/);
  });

  it('the re-check instruction carries media_type and the name from the first call', async () => {
    const { d } = deps(undefined, { uploadMedia: jest.fn(async () => ({ mediaId: '300', mediaKey: '13_300', state: 'in_progress' as const })) });
    const first: any = await executeXAdsWrite('u1', { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'VIDEO', media_url: 'https://cdn.example/v.mp4', name: 'Launch' }, session, 'USD', d);
    expect(first.next_step).toMatch(/media_type VIDEO, media_key "13_300", name "Launch" \(no media_url/);
  });

  it('a stalled X response is cut off at the request deadline and surfaces as no response (status 0)', async () => {
    const fetchImpl = jest.fn((_u: string, init: any) => new Promise<any>((_res, rej) => {
      init.signal.addEventListener('abort', () => rej(new Error('aborted')));
    }));
    await expect(xUploadMedia(Buffer.alloc(4), 'image/png', 'tweet_image', { credentials: session.credentials, fetchImpl, requestTimeoutMs: 20 }))
      .rejects.toMatchObject({ status: 0, stage: 'init' });
  });
});
