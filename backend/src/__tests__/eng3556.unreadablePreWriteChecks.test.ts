// ENG-3556: a Meta answer without a list is a failed read. The checks before a boost or an ad
// set must say so, not that the customer's account, Page, post, conversion or pixel event is missing.
jest.mock('../config/jwt', () => ({ getJwtSecret: () => 'test-secret' }));
const mockGet = jest.fn();
jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  return { ...actual, __esModule: true, default: Object.assign(Object.create(actual.default ?? actual), { get: mockGet }), get: mockGet };
});

import { AgentModeService } from '../services/agentModeService';
import { runMetaBoostTool, type MetaBoostDeps } from '../mcp/metaToolkitBoost';
import { assertOptimisationEventConfigured } from '../mcp/metaToolkitConversionGate';

const UNREADABLE: Array<[string, any]> = [
  ['null', null],
  ['an empty string', ''],
  ['an object without data', {}],
  ['data: null', { data: null }],
  ['data as an object', { data: { id: '1' } }],
];

describe('ENG-3556 ads_boost_ig_post', () => {
  const answers = (over: Record<string, any>) => ({
    'act_123/instagram_accounts': { data: [{ id: '555', username: 'shop' }] },
    'act_123/promote_pages': { data: [{ id: '777', name: 'Shop Page' }] },
    '555/media': { data: [{ id: '9001' }] },
    ...over,
  } as Record<string, any>);

  async function boost(over: Record<string, any>) {
    const preview = jest.fn();
    const dispatch = jest.fn();
    const createCreative = jest.fn();
    const all = answers(over);
    const deps = {
      assertReady: async () => undefined,
      listAccounts: async () => [],
      readGraph: async (_u: string, _a: string, path: string) => all[path],
      preview, dispatch, createCreative,
    } as unknown as MetaBoostDeps;
    const args = { ig_account_id: '555', ig_media_id: '9001', page_id: '777', daily_budget: 20, countries: ['US'] };
    const message = await runMetaBoostTool('ads_boost_ig_post', 'u1', '123', args, deps).then(() => 'no error', (e) => e.message);
    expect(preview).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(createCreative).not.toHaveBeenCalled();
    return message;
  }

  describe.each(['act_123/instagram_accounts', 'act_123/promote_pages', '555/media'])('%s', (path) => {
    it.each(UNREADABLE)('%s is a failed read', async (_label, body) => {
      expect(await boost({ [path]: body })).toBe('Could not read from Meta: Meta request failed. Nothing was changed.');
    });
  });

  it.each([
    ['act_123/instagram_accounts', 'Instagram account 555 is not available to this ad account. Nothing was changed.'],
    ['act_123/promote_pages', 'Page 777 is not one this ad account can promote. Nothing was changed.'],
    ['555/media', 'Post 9001 was not found among the recent posts of Instagram account 555. Nothing was changed.'],
  ])('a real empty list from %s keeps its message', async (path, message) => {
    expect(await boost({ [path]: { data: [] } })).toBe(message);
  });
});

// The real lookup and the real signals read; only the HTTP answer and the credentials are fake.
describe('ENG-3556 conversion check before an ad set', () => {
  const COULD_NOT_CHECK = 'Could not check the optimisation event with Meta right now (Meta\'s answer could not be read.). Nothing was sent; try again shortly.';
  const conversion = { custom_conversion_id: '42' };
  const pixelEvent = { pixel_id: '9', custom_event_type: 'OTHER', custom_event_str: 'BookedCall' };

  async function check(promoted: any, answer: (path: string, params: any) => any) {
    mockGet.mockReset().mockImplementation(async (url: string, config: any) => {
      const path = url.replace(/^https:\/\/graph\.facebook\.com\/[^/]+\//, '');
      return { data: path === 'act_123/adspixels' ? { data: [{ id: '9' }] } : answer(path, config.params) };
    });
    const service = { getMetaCredentials: async () => ({ accountId: '123', accessToken: 'tok' }) };
    const lookup = await AgentModeService.prototype.toolkitMetaConversionLookup.call(service as any, 'u1', '123');
    return assertOptimisationEventConfigured(promoted, lookup).then(() => 'allowed', (e) => e.message);
  }

  it.each(UNREADABLE)('custom conversions: %s is a failed read', async (_label, body) => {
    expect(await check(conversion, () => body)).toBe(COULD_NOT_CHECK);
  });

  it.each(UNREADABLE)('pixel events: %s is a failed read', async (_label, body) => {
    expect(await check(pixelEvent, () => body)).toBe(COULD_NOT_CHECK);
  });

  it('an unreadable second page of custom conversions is a failed read', async () => {
    const first = { data: [{ id: '1' }], paging: { cursors: { after: 'c1' }, next: 'https://graph.facebook.com/next' } };
    expect(await check(conversion, (_path, params) => (params.after === 'c1' ? {} : first))).toBe(COULD_NOT_CHECK);
  });

  it('a transient failure says to try again once, and keeps Meta\'s reason', async () => {
    const refused = (status: number, error: any) => () => { throw Object.assign(new Error('failed'), { response: { status, data: { error } } }); };
    expect(await check(conversion, refused(500, { message: 'Service temporarily unavailable', code: 2 })))
      .toBe('Could not check the optimisation event with Meta right now (Service temporarily unavailable). Nothing was sent; try again shortly.');
    expect(await check(conversion, () => ({ error: { message: 'Please reduce the amount of data', code: 1 } })))
      .toBe('Could not check the optimisation event with Meta right now (Please reduce the amount of data). Nothing was sent; try again shortly.');
  });

  it('an expired login still says to reconnect', async () => {
    const expired = () => { throw Object.assign(new Error('failed'), { response: { status: 400, data: { error: { message: 'Session has expired', code: 190 } } } }); };
    expect(await check(conversion, expired)).toMatch(/Session has expired .*[Rr]econnect/);
  });

  // ENG-3913: like Meta, the fake reports the last 24 hours when no start time is sent.
  it.each([[0, true], [2, true], [27, true], [29, false]])('an event last reported %i days ago: allowed %p', async (daysAgo, allowed) => {
    const now = Date.now() / 1000;
    const firedAt = now - daysAgo * 86_400;
    const stats = (path: string, params: any) => {
      expect(path).toBe('9/stats');
      const from = params.start_time === undefined ? now - 86_400 : Number(params.start_time);
      return { data: firedAt >= from ? [{ aggregation: 'event', data: [{ value: 'BookedCall', count: 1 }] }] : [] };
    };
    const result = await check(pixelEvent, stats);
    if (allowed) expect(result).toBe('allowed');
    else expect(result).toMatch(/^Pixel 9 has not reported a "BookedCall" event/);
  });

  // ENG-3918: Meta sometimes answers 200 with events left out.
  describe('ENG-3918 an incomplete answer from Meta', () => {
    const names = (...values: string[]) => ({ data: [{ aggregation: 'event', data: values.map((value) => ({ value, count: 1 })) }] });
    const NOT_REPORTED = /^Pixel 9 has not reported a "BookedCall" event, so an ad set optimised for it would get no signal\./;
    const COULD_NOT = /^Could not check the optimisation event with Meta right now/;
    it.each([
      ['in the first answer: no second read', [names('BookedCall')], 'allowed', 1],
      ['missing once, other events present', [names('PageView'), names('PageView', 'BookedCall')], 'allowed', 2],
      ['missing twice, once with an empty list', [{ data: [] }, names('PageView'), names('BookedCall')], 'allowed', 3],
      ['in none of the answers', [names('PageView'), { data: [] }, names('PageView')], NOT_REPORTED, 3],
      ['the second read fails', [names('PageView'), {}], COULD_NOT, 2],
    ])('%s', async (_label, answers: any[], expected: any, reads) => {
      let read = 0;
      const result = await check(pixelEvent, () => answers[read++]);
      if (expected instanceof RegExp) expect(result).toMatch(expected);
      else expect(result).toBe(expected);
      expect(read).toBe(reads);
    });
  });

  it('a real empty list keeps today\'s messages', async () => {
    expect(await check(conversion, () => ({ data: [] }))).toMatch(/^Custom conversion 42 is not configured in this ad account\./);
    expect(await check(pixelEvent, () => ({ data: [] }))).toMatch(/^Pixel 9 has not reported a "BookedCall" event/);
  });

  it('a configured conversion and a reported event still pass', async () => {
    expect(await check(conversion, () => ({ data: [{ id: '42' }] }))).toBe('allowed');
    expect(await check(pixelEvent, () => ({ data: [{ data: [{ value: 'BookedCall', count: 2 }] }] }))).toBe('allowed');
  });
});
