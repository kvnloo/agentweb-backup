/**
 * ENG-3566: an X answer without the object that was asked for is a failed read in x_ads_write. "Not found" is only
 * said when X says so (404 or a deleted object). Only X's HTTP answers and the media upload are faked.
 */
jest.mock('../mcp/zomaOnboarding', () => ({
  assertZomaWriteReady: jest.fn(),
  ZomaNotReadyError: class ZomaNotReadyError extends Error {},
}));
jest.mock('../mcp/zomaSetupLog', () => ({ logZomaSetup: jest.fn() }));

import { Readable } from 'stream';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { executeXAdsWrite, type XAdsWriteDeps } from '../mcp/xAdsToolkitWrites';
import { XAdsApiError, xAdsListAll, xAdsObject, xAdsRequest } from '../services/xAdsClient';

const PREVIOUS_FLAG = process.env.ZOMA_X_ADS_MEDIA_ENABLED;
beforeAll(() => { process.env.ZOMA_X_ADS_MEDIA_ENABLED = 'true'; });
afterAll(() => {
  if (PREVIOUS_FLAG === undefined) delete process.env.ZOMA_X_ADS_MEDIA_ENABLED;
  else process.env.ZOMA_X_ADS_MEDIA_ENABLED = PREVIOUS_FLAG;
});

const credentials = { consumerKey: 'ck', consumerSecret: 'cs', token: 't', tokenSecret: 'ts' };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const UNREADABLE: Array<[string, unknown]> = [
  ['{}', {}],
  ['a null object', { data: null }],
  ['a list instead of an object', { data: [] }],
  ['an empty body', ''],
];
const http = (body: unknown, status = 200) => ({ status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

type Answer = { body: unknown; status?: number };
/** A healthy X account; `broken` replaces the answer for one GET path, from the start or only after a write. */
function account(broken: { path: string; answer: Answer; afterWrite?: boolean } | null) {
  const sent: string[] = [];
  const rows: Record<string, any> = {
    '/accounts/acc1/campaigns/c2': { id: 'c2', name: 'Spring', entity_status: 'ACTIVE', budget_optimization: 'LINE_ITEM' },
    '/accounts/acc1/line_items/l1': { id: 'l1', name: 'LI', entity_status: 'ACTIVE', campaign_id: 'c2', objective: 'ENGAGEMENTS', daily_budget_amount_local_micro: 20_000_000 },
  };
  const fetchImpl = jest.fn(async (url: string, init: any) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/\d+/, '');
    if (init.method !== 'GET') {
      sent.push(`${init.method} ${path}`);
      if (rows[path]) Object.assign(rows[path], Object.fromEntries(u.searchParams));
      const key = u.searchParams.get('media_key');
      if (key) rows[`${path}/${key}`] = { media_key: key, media_type: 'IMAGE' };
      return http({ data: { id: 'x' } });
    }
    if (broken?.path === path && (!broken.afterWrite || sent.length)) return http(broken.answer.body, broken.answer.status);
    if (path === '/accounts/acc1/promotable_users') return http({ data: [{ user_id: '42', promotable_user_type: 'FULL' }] });
    return rows[path] ? http({ data: rows[path] }) : http({ errors: [{ code: 'NOT_FOUND' }] }, 404);
  });
  const deps = {
    assertReady: jest.fn().mockResolvedValue(undefined), request: xAdsRequest, listAll: (o: any) => xAdsListAll(o),
    spendCeilingPolicy: () => null, secret: () => 'test-secret', now: () => Date.parse('2026-12-22T00:00:00Z'), consumedTokens: new Map(),
    assertPublishAllowed: jest.fn().mockResolvedValue(undefined),
    resolveMediaUrl: jest.fn(async () => 'https://fetch.example/a.png'),
    openMedia: jest.fn(async () => ({ body: Readable.from([PNG]), contentLength: PNG.length, close: jest.fn() })),
    uploadMedia: jest.fn(async (source: any) => {
      for await (const chunk of source.chunks) void chunk;
      return { mediaId: '150', mediaKey: '3_150', state: 'succeeded' };
    }),
  } as unknown as XAdsWriteDeps;
  const write = (args: any): Promise<any> => executeXAdsWrite('u1', args, { accountId: 'acc1', credentials, fetchImpl } as any, 'USD', deps);
  const confirm = async (args: any) => write({ ...args, confirm: true, preview_token: (await write(args)).preview_token });
  return { write, confirm, sent, deps };
}

const CAMPAIGN = '/accounts/acc1/campaigns/c2';
const LINE_ITEM = '/accounts/acc1/line_items/l1';
const MEDIA = '/accounts/acc1/media_library/3_150';
const PAUSE_CAMPAIGN = { entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: 'c2' };
const PAUSE_LINE_ITEM = { entity_type: 'LINE_ITEM', action: 'PAUSE', line_item_id: 'l1' };
const AD_POST = { entity_type: 'AD_POST', action: 'CREATE', text: 'Hello', media_keys: ['3_150'] };
const UPLOAD = { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'IMAGE', media_url: 'https://cdn.example/a.png' };

/** The error a call ends with. */
const failure = (call: Promise<unknown>) => call.then(() => { throw new Error('the call did not fail'); }, (e) => e);

describe('ENG-3566 before a change', () => {
  describe.each<[string, string, any]>([
    ['a campaign', CAMPAIGN, PAUSE_CAMPAIGN],
    ['a line item', LINE_ITEM, PAUSE_LINE_ITEM],
    ['a line item to promote a post on', LINE_ITEM, { entity_type: 'PROMOTED_TWEET', action: 'CREATE', line_item_id: 'l1', tweet_ids: ['1'] }],
    ['a media item', MEDIA, AD_POST],
  ])('%s', (_what, path, args) => {
    it.each(UNREADABLE)('%s is a failed read, not "not found"', async (_label, body) => {
      const x = account({ path, answer: { body } });
      const error = await failure(x.write(args));
      expect(error).toBeInstanceOf(XAdsApiError);
      expect(error).toMatchObject({ status: 200 });
      expect(x.sent).toEqual([]);
    });

    it.each<[string, Answer]>([
      ['a 404', { body: { errors: [{ code: 'NOT_FOUND' }] }, status: 404 }],
      ['a deleted object', { body: { data: { id: 'gone', deleted: true } } }],
    ])('%s still says it is not there', async (_label, answer) => {
      const error = await failure(account({ path, answer }).write(args));
      expect(error).toBeInstanceOf(MetaToolkitRefusal);
      expect(error.message).toMatch(/was not found on X Ads account|is not in this X Ads account's media library/);
    });
  });
});

describe('ENG-3566 after a change was sent', () => {
  it.each(UNREADABLE)('a read-back that is %s is UNCONFIRMED, never a rejected or mismatched change', async (_label, body) => {
    const x = account({ path: CAMPAIGN, answer: { body }, afterWrite: true });
    expect(await x.confirm(PAUSE_CAMPAIGN)).toMatchObject({ success: false, verification: 'UNCONFIRMED', id: 'c2' });
    expect(x.sent).toEqual([`PUT ${CAMPAIGN}`]);
  });

  it('a readable read-back still confirms the change', async () => {
    expect(await account(null).confirm(PAUSE_CAMPAIGN)).toMatchObject({ success: true, verification: 'CONFIRMED', entity_status: 'PAUSED' });
  });

  it('an object X reports as gone after the change is still a mismatch', async () => {
    const x = account({ path: CAMPAIGN, answer: { body: {}, status: 404 }, afterWrite: true });
    expect(await x.confirm(PAUSE_CAMPAIGN)).toMatchObject({ success: false, verification: 'MISMATCH' });
  });

  it('an uploaded file whose library entry cannot be read back is UNCONFIRMED, with a re-check', async () => {
    const x = account({ path: MEDIA, answer: { body: {} }, afterWrite: true });
    const r = await x.write(UPLOAD);
    expect(r).toMatchObject({ success: false, verification: 'UNCONFIRMED', media_key: '3_150' });
    expect(r.next_step).toMatch(/^Re-check: .*do not send the file again/);
  });

  it('an uploaded file is not added to the library while its entry cannot be read; the caller gets the key to re-check', async () => {
    const x = account({ path: MEDIA, answer: { body: {} } });
    expect(await x.write(UPLOAD)).toMatchObject({ success: false, status: 'NEEDS_RECHECK', media_key: '3_150' });
    expect(x.sent).toEqual([]);
  });

  it('an uploaded file that X does not have in the library yet is still added once', async () => {
    const x = account(null);
    expect(await x.write(UPLOAD)).toMatchObject({ success: true, verification: 'CONFIRMED', media_key: '3_150' });
    expect(x.sent).toEqual(['POST /accounts/acc1/media_library']);
  });
});

it('xAdsObject returns the object, deleted ones included', () => {
  expect(xAdsObject({ data: { id: 'c1', deleted: true } })).toEqual({ id: 'c1', deleted: true });
});
