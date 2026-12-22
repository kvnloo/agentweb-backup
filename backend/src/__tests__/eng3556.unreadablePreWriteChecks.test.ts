// ENG-3556: a Meta answer without a list is a failed read. The checks before a boost must
// say so, not that the customer's Instagram account, Page or post is missing.
jest.mock('../config/jwt', () => ({ getJwtSecret: () => 'test-secret' }));

import { runMetaBoostTool, type MetaBoostDeps } from '../mcp/metaToolkitBoost';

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
