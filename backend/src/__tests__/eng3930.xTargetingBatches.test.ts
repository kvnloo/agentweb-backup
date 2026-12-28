/**
 * ENG-3930: X refuses a targeting batch of more than 500 values, and pages its lists. The real X client
 * runs here; only the HTTP answers are faked, with X's documented limits.
 */
jest.mock('../mcp/zomaOnboarding', () => ({
  assertZomaWriteReady: jest.fn(),
  ZomaNotReadyError: class ZomaNotReadyError extends Error {},
}));

import { executeXAdsWrite, type XAdsWriteDeps } from '../mcp/xAdsToolkitWrites';
import { xAdsListAll, xAdsRequest } from '../services/xAdsClient';

const locations = (n: number) => Array.from({ length: n }, (_, i) => i.toString(16).padStart(16, '0'));
const keywords = Array.from({ length: 100 }, (_, i) => `keyword ${i}`);
const users = Array.from({ length: 100 }, (_, i) => String(1000 + i));

function fakeX(failBatch?: { nth: number; status: number }) {
  const batches: any[][] = [];
  const stored: any[] = [];
  let lineItem: any;
  const answer = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) });
  const fetchImpl = async (raw: string, init: { method: string; body?: string }) => {
    const url = new URL(raw);
    if (url.pathname.endsWith('/batch/accounts/acc1/targeting_criteria')) {
      const items = JSON.parse(init.body!);
      batches.push(items);
      if (items.length > 500) return answer(400, { errors: [{ code: 'TOO_MANY_ITEMS', message: 'max batch size exceeded' }] });
      if (failBatch?.nth === batches.length) return answer(failBatch.status, { errors: [{ code: 'INVALID', message: 'bad location' }] });
      stored.push(...items.map((o: any) => o.params));
      return answer(200, { data: items.map((o: any) => o.params) });
    }
    if (url.pathname.endsWith('/accounts/acc1/targeting_criteria')) {
      const count = Number(url.searchParams.get('count'));
      if (count > 1000) return answer(400, { errors: [{ code: 'INVALID_PARAMETER', message: 'count' }] });
      const from = Number(url.searchParams.get('cursor') ?? 0);
      return answer(200, { data: stored.slice(from, from + count), next_cursor: from + count < stored.length ? String(from + count) : null });
    }
    if (url.pathname.endsWith('/campaigns/c1')) return answer(200, { data: { id: 'c1', name: 'Launch', entity_status: 'PAUSED' } });
    if (init.method === 'POST') lineItem = { ...Object.fromEntries(url.searchParams), id: 'l1' };
    return answer(200, { data: lineItem });
  };
  return { batches, stored, fetchImpl };
}

async function create(targeting: Record<string, string[]>, x: ReturnType<typeof fakeX>): Promise<any> {
  const deps: XAdsWriteDeps = {
    assertReady: async () => undefined, request: xAdsRequest, listAll: (o) => xAdsListAll(o), spendCeilingPolicy: () => null,
    secret: () => 'test-secret', now: () => Date.parse('2026-12-28T00:00:00Z'), consumedTokens: new Map(), shadowClassify: () => undefined,
  };
  const session: any = { accountId: 'acc1', credentials: { consumerKey: 'a', consumerSecret: 'b', token: 'c', tokenSecret: 'd' }, fetchImpl: x.fetchImpl };
  const args = { entity_type: 'LINE_ITEM', action: 'CREATE', campaign_id: 'c1', name: 'Zips', objective: 'WEBSITE_CLICKS', daily_budget: 10, targeting };
  const preview: any = await executeXAdsWrite('u1', args, session, 'USD', deps);
  return executeXAdsWrite('u1', { ...args, confirm: true, preview_token: preview.preview_token }, session, 'USD', deps);
}

describe('ENG-3930: targeting of a new X line item is sent in batches X accepts', () => {
  it.each([
    [500, [500]],
    [501, [500, 1]],
    [1200, [500, 500, 200]],
  ])('%i locations are all set and confirmed', async (n, sizes) => {
    const x = fakeX();
    expect(await create({ locations: locations(n) }, x)).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(x.batches.map((b) => b.length)).toEqual(sizes);
    expect(x.stored.map((c) => c.targeting_value)).toEqual(locations(n));
  });

  it('the most a line item can have, 2,200 values, is set and confirmed', async () => {
    const x = fakeX();
    const done = await create({ locations: locations(2000), keywords, follower_lookalike_user_ids: users }, x);
    expect(done).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(x.stored).toHaveLength(2200);
  });

  it('a refused second batch stops there: not a success, X\'s reason, and the values that are missing', async () => {
    const x = fakeX({ nth: 2, status: 400 });
    const done = await create({ locations: locations(1200) }, x);
    expect(done).toMatchObject({ success: false, verification: 'MISMATCH' });
    expect(x.batches).toHaveLength(2);
    expect(done.targeting_error).toMatch(/bad location/);
    expect(done.targeting_error).not.toMatch(/was not set|definite answer/);
    expect(done.missing_targeting.map((c: any) => c.targeting_value)).toEqual(locations(1200).slice(500));
  });

  it('a second batch without a definite answer says so', async () => {
    const done = await create({ locations: locations(501) }, fakeX({ nth: 2, status: 503 }));
    expect(done).toMatchObject({ success: false, verification: 'MISMATCH' });
    expect(done.targeting_error).toMatch(/did not give a definite answer/);
    expect(done.missing_targeting).toHaveLength(1);
  });
});
