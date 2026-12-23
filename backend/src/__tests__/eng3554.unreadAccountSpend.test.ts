/**
 * ENG-3554: with several Meta ad accounts and no account_id, Zoma runs on the biggest spender. When Meta
 * does not say what one account spent, that account may be the biggest, so Zoma must ask instead of
 * choosing another one. Only `fetch` is faked: the real spend read runs.
 */
import { resolveMetaToolkitAdAccount, __resetActiveMetaAccountCache } from '../mcp/metaToolkitGateway';

const BIG = '111';
const SMALL = '222';
const account = (id: string, name: string) => ({
  platform: 'meta', account_id: id, account_name: name, account_type: 'ad_account',
  config: { ad_account_id: id, access_token: `tok-${id}`, account_type: 'ad_account' },
}) as any;
const deps = { listAccounts: async () => [account(BIG, 'Big'), account(SMALL, 'Small')], now: () => 1_000 } as any;

const answer = (status: number, body: unknown) => () =>
  Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
const spent = (spend: string) => answer(200, { data: [{ spend }] });
const refused = (status: number, code: number, error_subcode?: number) => answer(status, { error: { message: 'no', type: 'OAuthException', code, error_subcode } });

const realFetch = global.fetch;
let big: () => Promise<Response>;
let small: () => Promise<Response>;
const fetchMock = jest.fn((url: any) => (String(url).includes(`act_${BIG}/`) ? big() : small()));
const pick = () => resolveMetaToolkitAdAccount('u1', undefined, deps);

beforeEach(() => {
  __resetActiveMetaAccountCache();
  fetchMock.mockClear();
  global.fetch = fetchMock as any;
  small = spent('5');
});
afterAll(() => { global.fetch = realFetch; });

describe('ENG-3554 an account whose spend could not be read', () => {
  it.each<[string, () => Promise<Response>]>([
    ['a timeout', () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))],
    ['no connection', () => Promise.reject(new TypeError('fetch failed'))],
    ['HTTP 429', answer(429, '')],
    ['a rate limit sent as HTTP 400', refused(400, 80004)],
    ['a rate limit sent as HTTP 403', refused(403, 4)],
    ['HTTP 429 with code 100', refused(429, 100)],
    ['HTTP 429 with a permission code', refused(429, 200)],
    ['HTTP 400 with code 100 and no reason', refused(400, 100)],
    ['a code Zoma does not know', refused(400, 2635)],
    ['HTTP 400 without a code', answer(400, '')],
    ['a server error with a JSON body', refused(500, 2)],
    ['a server error page', answer(502, '<html></html>')],
    ['a server error with a permission code', refused(503, 200)],
    ['an answer without a list', answer(200, {})],
    ['a null list', answer(200, { data: null })],
    ['an object instead of a list', answer(200, { data: { spend: '1' } })],
    ['an HTML page with HTTP 200', answer(200, '<html></html>')],
    ['an empty body with HTTP 200', answer(200, '')],
  ])('%s: asks for account_id and names both accounts, and does not pick the other one', async (_label, failure) => {
    big = failure;
    await expect(pick()).rejects.toThrow(
      'Multiple Meta ad accounts are connected and none is clearly the active one; pass account_id. Connected: Big (111), Small (222).',
    );
  });

  it('is asked for again on the next call, which then picks the biggest spender', async () => {
    big = () => Promise.reject(new TypeError('fetch failed'));
    await expect(pick()).rejects.toThrow(/pass account_id/);
    big = spent('900');
    await expect(pick()).resolves.toBe(BIG);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe('ENG-3554 what stays the same', () => {
  it.each<[string, () => Promise<Response>]>([
    ['no permission', refused(403, 200)],
    ['a bad token', refused(400, 190)],
    ['an account that does not exist or is not shared (100/33)', refused(400, 100, 33)],
    ['HTTP 403 without a code', answer(403, '')],
    ['a real empty answer', answer(200, { data: [] })],
  ])('%s still counts as $0, so the other account is picked', async (_label, response) => {
    big = response;
    await expect(pick()).resolves.toBe(SMALL);
  });

  it('picks the biggest spender and asks Meta once in 10 minutes', async () => {
    big = spent('900');
    await expect(pick()).resolves.toBe(BIG);
    await expect(pick()).resolves.toBe(BIG);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a named account is used without asking for spend', async () => {
    await expect(resolveMetaToolkitAdAccount('u1', SMALL, deps)).resolves.toBe(SMALL);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('ENG-3554 an account with two connection rows', () => {
  const legacy = { ...account(BIG, 'Big'), platform: 'facebook' };
  const twoRows = { ...deps, listAccounts: async () => [account(BIG, 'Big'), account(SMALL, 'Small'), legacy] } as any;

  it('is named once when Zoma asks', async () => {
    big = answer(500, '');
    await expect(resolveMetaToolkitAdAccount('u1', undefined, twoRows)).rejects.toThrow('Connected: Big (111), Small (222).');
  });

  it('does not tie with itself', async () => {
    big = spent('900');
    await expect(resolveMetaToolkitAdAccount('u1', undefined, twoRows)).resolves.toBe(BIG);
  });
});
