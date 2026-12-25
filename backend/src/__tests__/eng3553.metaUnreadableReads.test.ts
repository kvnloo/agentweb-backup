/**
 * ENG-3553: a Meta answer without a list is a failed read in the Page, Instagram and Ad Library
 * tools, never "none". Mock-only: no live Meta call.
 */
import { runMetaPagesTool } from '../mcp/metaToolkitPages';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';

const UNREADABLE: Array<[string, unknown]> = [
  ['{}', {}],
  ['a null list', { data: null }],
  ['an object instead of a list', { data: { id: '1' } }],
  ['an empty body', ''],
  ['no body', undefined],
  ['an HTML page', '<html></html>'],
];
const PAGES_ERROR = 'Could not read from Meta: Meta request failed.';

/** Gives `answer` on the path that ends with `edge`; every other read is healthy. */
const pages = (name: any, args: any, edge: string, answer: unknown) => {
  const readGraph = jest.fn(async (_u: string, _a: string, path: string) => {
    if (path.endsWith(edge)) return answer;
    return path === 'act_9' ? { business: { id: '77', name: 'Biz' } } : { data: [{ id: '5' }] };
  });
  const readGrantedPages = jest.fn().mockResolvedValue({ pages: [], total: 0, incomplete: false });
  return runMetaPagesTool(name, 'u', '9', args, { readGraph, readGrantedPages } as any) as Promise<any>;
};

const PAGE_READS: Array<[string, string, Record<string, unknown>, string]> = [
  ['ads_get_ad_account_pages', '/promote_pages', {}, 'pages'],
  ['ads_get_pages_for_business', '/owned_pages', {}, ''],
  ['ads_get_pages_for_business', '/client_pages', {}, ''],
  ['ads_get_user_pages', 'me/accounts', {}, 'pages'],
  ['ads_get_ig_accounts', '/instagram_accounts', {}, 'instagram_accounts'],
  ['ads_get_ig_media', '/instagram_accounts', { ig_account_id: '5' }, ''],
  ['ads_get_ig_media', '/media', { ig_account_id: '5' }, 'media'],
  ['ads_library_search', 'ads_archive', { ad_reached_countries: ['US'], search_terms: 'x' }, 'ads'],
];

describe.each(PAGE_READS)('ENG-3553 %s (%s)', (name, edge, args, key) => {
  it.each(UNREADABLE)('%s is an error, not an empty result', async (_label, answer) => {
    const failure = await pages(name, args, edge, answer).catch((e) => e);
    expect(failure).toBeInstanceOf(MetaToolkitRefusal);
    expect(failure.message).toBe(PAGES_ERROR);
  });
  if (key) {
    it('a real empty list is still an empty result', async () => {
      expect((await pages(name, args, edge, { data: [] }))[key]).toEqual([]);
    });
  }
});
