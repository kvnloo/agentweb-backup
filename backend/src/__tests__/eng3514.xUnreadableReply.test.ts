/**
 * ENG-3514: X may apply a write and then answer with a body that cannot be read. That outcome is
 * unknown, so the toolkit must say UNCONFIRMED; "nothing was changed" invites a retry and a duplicate.
 * Real write executor and real X client; only the HTTP call is faked.
 */
jest.mock('../mcp/zomaOnboarding', () => ({
  assertZomaWriteReady: jest.fn(),
  ZomaNotReadyError: class ZomaNotReadyError extends Error {},
}));

import { defaultXAdsWriteDeps, executeXAdsWrite, type XAdsWriteDeps } from '../mcp/xAdsToolkitWrites';
import { XAdsApiError } from '../services/xAdsClient';

type Reply = { status: number; text: () => Promise<string> };
const json = (body: unknown, status = 200): Reply => ({ status, text: async () => JSON.stringify(body) });
const html = (status: number): Reply => ({ status, text: async () => '<html>ok</html>' });
const cutOff = (): Reply => ({ status: 200, text: async () => { throw new TypeError('terminated'); } });

const LINE_ITEM = { id: 'l1', name: 'LI', entity_status: 'PAUSED', campaign_id: 'c1', objective: 'ENGAGEMENTS', daily_budget_amount_local_micro: 20000000 };
const ROWS: Record<string, unknown> = {
  'funding_instruments/fi1': { id: 'fi1', entity_status: 'ACTIVE', currency: 'USD' },
  'campaigns/c1': { id: 'c1', name: 'Launch', entity_status: 'PAUSED', funding_instrument_id: 'fi1', budget_optimization: 'LINE_ITEM' },
  'line_items/l1': LINE_ITEM,
};

/** Runs preview then confirm. `onWrite` answers every POST/PUT; `lists` answers list reads by last path part; `readBack` the read of a new line item. */
async function run(args: Record<string, unknown>, onWrite: (path: string) => Reply, lists: Record<string, unknown[]> = {}, readBack?: () => Reply) {
  const writes: string[] = [];
  const created: Record<string, unknown> = {};
  const fetchImpl = async (url: string, init: { method: string }) => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/^\/\d+\/(batch\/)?accounts\/acc1\//, '');
    if (init.method !== 'GET') {
      writes.push(path);
      if (path === 'line_items') created['line_items/new1'] = { ...Object.fromEntries(parsed.searchParams), id: 'new1' };
      return onWrite(path);
    }
    if (readBack && path === 'line_items/new1') return readBack();
    const row = ROWS[path] ?? created[path];
    return row ? json({ data: row }) : json({ data: path === 'funding_instruments' ? [ROWS['funding_instruments/fi1']] : lists[path] ?? [] });
  };
  const deps: XAdsWriteDeps = {
    ...defaultXAdsWriteDeps,
    assertReady: async () => undefined,
    spendCeilingPolicy: () => null,
    secret: () => 'test-secret',
    consumedTokens: new Map(),
  };
  const session = { accountId: 'acc1', credentials: { consumerKey: 'ck', consumerSecret: 'cs', token: 't', tokenSecret: 'ts' }, fetchImpl };
  const preview: any = await executeXAdsWrite('u1', args, session, 'USD', deps);
  expect(preview.status).toBe('PREVIEW');
  expect(writes).toEqual([]);
  const result: any = await executeXAdsWrite('u1', { ...args, confirm: true, preview_token: preview.preview_token }, session, 'USD', deps);
  return { result, writes };
}

const LINE_ITEM_CREATE = { entity_type: 'LINE_ITEM', action: 'CREATE', campaign_id: 'c1', name: 'US', objective: 'REACH', daily_budget: 10 };
const OPS: Array<[string, Record<string, unknown>]> = [
  ['CAMPAIGN CREATE', { entity_type: 'CAMPAIGN', action: 'CREATE', name: 'Spring', funding_instrument_id: 'fi1' }],
  ['LINE_ITEM CREATE', LINE_ITEM_CREATE],
  ['PROMOTED_TWEET CREATE', { entity_type: 'PROMOTED_TWEET', action: 'CREATE', line_item_id: 'l1', tweet_ids: ['99'] }],
  ['LINE_ITEM UPDATE', { entity_type: 'LINE_ITEM', action: 'UPDATE', line_item_id: 'l1', daily_budget: 30 }],
];

describe('ENG-3514 an X reply that cannot be read', () => {
  describe.each(OPS)('%s', (_op, args) => {
    it.each([['a 200 that is not JSON', () => html(200)], ['a 200 cut off mid-body', cutOff]])('%s is UNCONFIRMED and sent once', async (_n, reply) => {
      const { result, writes } = await run(args, reply);
      expect(result).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
      expect(result.message).toMatch(/may have applied: re-read with x_ads_read before retrying/);
      expect(result.message).not.toMatch(/nothing was changed/i);
      expect(writes).toHaveLength(1);
    });

    it.each([400, 403, 429])('a definite %i still says nothing was changed', async (status) => {
      await expect(run(args, () => json({ errors: [{ code: 'NO', message: 'refused' }] }, status))).rejects.toThrow(/X rejected the change, so nothing was changed/);
    });
  });

  describe('targeting of a new line item', () => {
    const args = { ...LINE_ITEM_CREATE, targeting: { keywords: ['typescript'] } };
    const reply = (targeting: () => Reply) => (path: string) => (path === 'line_items' ? json({ data: { id: 'new1' } }) : targeting());
    const applied = { targeting_criteria: [{ targeting_type: 'BROAD_KEYWORD', targeting_value: 'typescript' }] };

    it('an unreadable reply is settled by the read-back: set', async () => {
      const { result } = await run(args, reply(cutOff), applied);
      expect(result.targeting_error).toBeUndefined();
      expect(result.missing_targeting).toBeUndefined();
      expect(result.mismatched_fields).toBeUndefined();
      expect(result.verification).toBe('CONFIRMED');
    });

    it('an unreadable reply is settled by the read-back: not set', async () => {
      const { result } = await run(args, reply(() => html(200)));
      expect(result.verification).toBe('MISMATCH');
      expect(result.missing_targeting).toHaveLength(1);
      expect(result.targeting_error).toMatch(/did not give a definite answer/);
    });

    it('a definite refusal still says the targeting was not set', async () => {
      const { result } = await run(args, reply(() => json({ errors: [{ code: 'BAD', message: 'bad keyword' }] }, 400)));
      expect(result.verification).toBe('MISMATCH');
      expect(result.targeting_error).toMatch(/its targeting was not set: .*bad keyword/);
    });

    it.each([
      ['has no line item', () => json({})],
      ['is a server error', () => json({ errors: [{ code: 'DOWN', message: 'down' }] }, 500)],
    ])('a definite refusal still says so when the read-back %s', async (_n, readBack) => {
      const { result } = await run(args, reply(() => json({ errors: [{ code: 'BAD', message: 'bad keyword' }] }, 400)), {}, readBack);
      expect(result).toMatchObject({ success: false, verification: 'UNCONFIRMED', read_back_error: expect.any(String) });
      expect(result.targeting_error).toMatch(/its targeting was not set: .*bad keyword/);
    });
  });

  it('adding a file to the media library: an unreadable reply is UNCONFIRMED with a re-check step', async () => {
    const saved = process.env.ZOMA_X_ADS_MEDIA_ENABLED;
    process.env.ZOMA_X_ADS_MEDIA_ENABLED = 'true';
    try {
      const request = jest.fn(async ({ method = 'GET' }: any) => {
        if (method === 'GET') throw new XAdsApiError('X Ads API 404: NOT_FOUND', 404);
        throw new XAdsApiError('X Ads API returned a response that is not JSON.', 200);
      });
      const result: any = await executeXAdsWrite('u1', { entity_type: 'MEDIA', action: 'UPLOAD', media_type: 'IMAGE', media_key: '3_150' },
        { accountId: 'acc1', credentials: { consumerKey: 'ck', consumerSecret: 'cs', token: 't', tokenSecret: 'ts' } }, 'USD',
        { ...defaultXAdsWriteDeps, assertReady: async () => undefined, request: request as any, pollMedia: async () => ({ state: 'succeeded' }) as any });
      expect(result).toMatchObject({ success: false, verification: 'UNCONFIRMED', media_key: '3_150' });
      expect(result.next_step).toMatch(/Re-check/);
    } finally {
      if (saved === undefined) delete process.env.ZOMA_X_ADS_MEDIA_ENABLED; else process.env.ZOMA_X_ADS_MEDIA_ENABLED = saved;
    }
  });
});
