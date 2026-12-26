/**
 * ENG-3555: an X answer without a list is a failed read in x_ads_read, before and after an X Ads write, and
 * when connecting X Ads. It is never "nothing there". Only X's HTTP answers are faked.
 */
jest.mock('../mcp/zomaOnboarding', () => ({
  assertZomaWriteReady: jest.fn(),
  ZomaNotReadyError: class ZomaNotReadyError extends Error {},
}));
jest.mock('../mcp/zomaSetupLog', () => ({ logZomaSetup: jest.fn() }));

import { executeXAdsRead } from '../mcp/xAdsToolkitManifest';
import { executeXAdsWrite, type XAdsWriteDeps } from '../mcp/xAdsToolkitWrites';
import { completeXAdsConnect, PendingXConnects, type ZomaXAdsConnectDeps } from '../mcp/zomaXAdsConnect';
import { xAdsListAll, xAdsRequest } from '../services/xAdsClient';

const credentials = { consumerKey: 'ck', consumerSecret: 'cs', token: 't', tokenSecret: 'ts' };
const NO_LIST = 'X Ads API 200: the answer has no list';
const UNREADABLE: Array<[string, unknown]> = [
  ['{}', {}],
  ['a null list', { data: null }],
  ['an object instead of a list', { data: { id: 'c1' } }],
  ['an empty body', ''],
];
const http = (body: unknown) => ({ status: 200, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

describe('ENG-3555 x_ads_read', () => {
  const read = (args: any, ...bodies: unknown[]) => {
    const queue = [...bodies];
    const fetchImpl = jest.fn(async () => {
      if (!queue.length) throw new Error('the test gave too few answers');
      return http(queue.shift());
    });
    return executeXAdsRead(args, { accountId: 'acc1', credentials, fetchImpl } as any);
  };
  const stats = { action: 'GET_STATS', entity: 'CAMPAIGN', entity_ids: ['c1'], start_date: '2026-12-01', end_date: '2026-12-11', granularity: 'TOTAL' };
  const week = { data: [{ id: 'c1', id_data: [{ metrics: { impressions: [10] } }] }] };
  const none = { data: [] }; // GET_STATS asks X once per placement, so three answers make one week (ENG-3482)

  describe.each(['LIST_ACCOUNTS', 'LIST_FUNDING_INSTRUMENTS', 'LIST_CAMPAIGNS', 'LIST_LINE_ITEMS', 'LIST_PROMOTED_TWEETS'])('%s', (action) => {
    it.each(UNREADABLE)('%s is an error, not an empty result', async (_label, body) => {
      await expect(read({ action }, body)).rejects.toThrow(NO_LIST);
    });

    it('an unreadable second page is an error, not a shorter list', async () => {
      await expect(read({ action }, { data: [{ id: 'c1' }], next_cursor: 'n' }, {})).rejects.toThrow(NO_LIST);
    });

    it('a real empty list is still an empty result', async () => {
      expect(await read({ action }, { data: [] })).toMatchObject({ success: true, data: [] });
    });
  });

  it.each(UNREADABLE)('GET_STATS: %s in one part of the date range is an error, not a lower total', async (_label, body) => {
    for (const secondWeek of [[body, none, none], [week, body, none], [week, none, body]]) {
      await expect(read(stats, week, none, none, ...secondWeek)).rejects.toThrow(NO_LIST);
    }
  });

  it('GET_STATS: complete and empty answers are as before', async () => {
    expect(await read(stats, week, none, none, week, none, none)).toMatchObject({ windows: 2, data: [{ id: 'c1', metrics: { impressions: 20 } }] });
    // ENG-3822: a campaign without a row is looked up; this one is in the account.
    expect(await read(stats, none, none, none, none, none, none, { data: [{ id: 'c1' }] })).toMatchObject({ success: true, data: [] });
  });
});

describe('ENG-3555 x_ads_write', () => {
  /** An X account whose answer for one list path is `body`; everything else is a healthy account. */
  function account(unreadablePath: string, body: unknown) {
    const sent: string[] = [];
    let created = false;
    const fetchImpl = jest.fn(async (url: string, init: any) => {
      const path = new URL(url).pathname.replace(/^\/\d+/, '');
      if (init.method !== 'GET') { sent.push(`${init.method} ${path}`); created = true; return http({ data: [{ id: 'pt1', tweet_id: '1' }] }); }
      if (path === unreadablePath) return http(body);
      if (path === '/accounts/acc1/campaigns/c2') return http({ data: { id: 'c2', name: 'Spring', entity_status: 'PAUSED', budget_optimization: 'LINE_ITEM' } });
      if (path === '/accounts/acc1/line_items/l1') return http({ data: { id: 'l1', name: 'LI', entity_status: 'PAUSED', campaign_id: 'c2', objective: 'ENGAGEMENTS' } });
      if (path === '/accounts/acc1/line_items') return http({ data: [{ id: 'l1', name: 'LI', entity_status: 'PAUSED', campaign_id: 'c2', daily_budget_amount_local_micro: 20_000_000 }] });
      if (path === '/accounts/acc1/promoted_tweets') return http({ data: created ? [{ id: 'pt1', tweet_id: '1' }] : [] });
      return http({ data: [] });
    });
    const deps = {
      assertReady: jest.fn().mockResolvedValue(undefined), request: xAdsRequest, listAll: (o: any) => xAdsListAll(o),
      spendCeilingPolicy: () => null, secret: () => 'test-secret', now: () => Date.parse('2026-12-22T00:00:00Z'), consumedTokens: new Map(),
    } as unknown as XAdsWriteDeps;
    const write = (args: any): Promise<any> => executeXAdsWrite('u1', args, { accountId: 'acc1', credentials, fetchImpl } as any, 'USD', deps);
    return { write, sent };
  }
  const ACTIVATE = { entity_type: 'CAMPAIGN', action: 'ACTIVATE', campaign_id: 'c2' };
  const PROMOTE = { entity_type: 'PROMOTED_TWEET', action: 'CREATE', line_item_id: 'l1', tweet_ids: ['1'] };

  it.each(UNREADABLE)('activating a campaign whose line items are %s is refused, not previewed as "no line items yet"', async (_label, body) => {
    const x = account('/accounts/acc1/line_items', body);
    await expect(x.write(ACTIVATE)).rejects.toThrow(NO_LIST);
    expect(x.sent).toEqual([]);
  });

  it('activating a campaign with a readable list still shows what it can spend', async () => {
    const preview = await account('none', {}).write(ACTIVATE);
    expect(preview.status).toBe('PREVIEW');
    expect(preview.preview).toMatch(/can spend up to .*20/);
  });

  it('activating a campaign that really has no line items still says so', async () => {
    expect((await account('/accounts/acc1/line_items', { data: [] }).write(ACTIVATE)).preview).toContain('It has no line items yet');
  });

  it('a write whose read-back has no list is UNCONFIRMED, not a mismatch', async () => {
    const x = account('/accounts/acc1/promoted_tweets', {});
    const preview = await x.write(PROMOTE);
    const done = await x.write({ ...PROMOTE, confirm: true, preview_token: preview.preview_token });
    expect(done).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
    expect(done.missing_tweet_ids).toBeUndefined();
    expect(x.sent).toHaveLength(1);
  });
});

describe('ENG-3555 connecting X Ads', () => {
  const connect = async (body: unknown) => {
    const queue: unknown[] = ['oauth_token=at&oauth_token_secret=as&user_id=9&screen_name=me', body];
    const d = {
      enabled: () => true, backendUrl: () => 'https://api.test/', getAppCredentials: async () => ({ consumerKey: 'ck', consumerSecret: 'cs' }),
      encrypt: (p: string) => `enc(${p.length})`, saveAccount: jest.fn(), pending: new PendingXConnects(), now: () => 1_000_000,
      fetchImpl: jest.fn(async () => http(queue.shift())),
      connectFailures: { save: jest.fn(), get: jest.fn(), clear: jest.fn() },
    } as unknown as ZomaXAdsConnectDeps;
    d.pending.add('rt', 'u1', 'rs', 1_000_000);
    const step: any = await completeXAdsConnect({ oauth_token: 'rt', oauth_verifier: 'v' }, d);
    expect(d.saveAccount).not.toHaveBeenCalled();
    return step;
  };

  it.each(UNREADABLE)('%s: asks to try again, and does not say the login has no X Ads account', async (_label, body) => {
    const step = await connect(body);
    expect(step.title).toBe('X Ads not connected');
    expect(step.body).toContain('X did not share your X Ads accounts just now');
  });

  it('a real empty list still says the login has no X Ads account', async () => {
    expect((await connect({ data: [] })).title).toBe('No X Ads account');
  });
});
