/**
 * ENG-3563: with several Meta ad accounts and no account_id, Zoma runs on the biggest spender. Meta reports
 * spend in each account's own currency, so amounts in different currencies can't be compared and Zoma must
 * ask. Only `fetch` is faked: the real spend read runs, and like Meta it returns only the fields asked for.
 */
import { resolveMetaToolkitAdAccount, __resetActiveMetaAccountCache } from '../mcp/metaToolkitGateway';

type Row = { spend: string; account_currency?: string };
const NAMES: Record<string, string> = { '111': 'Tokyo', '222': 'Texas', '333': 'Berlin' };
const account = (id: string) => ({
  platform: 'meta', account_id: id, account_name: NAMES[id], account_type: 'ad_account',
  config: { ad_account_id: id, access_token: `tok-${id}`, account_type: 'ad_account' },
}) as any;

const realFetch = global.fetch;
let rows: Record<string, Row[]>;
const fetchMock = jest.fn(async (input: any) => {
  const url = new URL(String(input));
  const id = /act_(\d+)\//.exec(url.pathname)![1];
  const fields = url.searchParams.get('fields')!.split(',');
  const data = rows[id].map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => fields.includes(k))));
  return new Response(JSON.stringify({ data }), { status: 200 });
});
const pick = (given: Record<string, Row[]>, requested?: string) => {
  rows = given;
  return resolveMetaToolkitAdAccount('u1', requested, { listAccounts: async () => Object.keys(given).map(account), now: () => 1_000 } as any);
};
const spent = (spend: string, account_currency?: string): Row[] => [{ spend, ...(account_currency ? { account_currency } : {}) }];

beforeEach(() => {
  __resetActiveMetaAccountCache();
  fetchMock.mockClear();
  global.fetch = fetchMock as any;
});
afterAll(() => { global.fetch = realFetch; });

describe('ENG-3563 spend in different currencies', () => {
  it('asks for account_id and names every account, instead of picking the bigger number', async () => {
    await expect(pick({ '111': spent('30000', 'JPY'), '222': spent('5000', 'USD') })).rejects.toThrow(
      'Multiple Meta ad accounts are connected and none is clearly the active one; pass account_id. Connected: Tokyo (111), Texas (222).',
    );
  });

  it('asks when only a smaller spender uses another currency', async () => {
    await expect(pick({ '222': spent('5000', 'USD'), '333': spent('40', 'EUR'), '111': spent('900', 'USD') })).rejects.toThrow(/pass account_id/);
  });

  it('asks when Meta gives a currency for only one of the spending accounts', async () => {
    await expect(pick({ '111': spent('30000'), '222': spent('5000', 'USD') })).rejects.toThrow(/pass account_id/);
  });

  it('remembers that it could not choose, and still accepts a named account', async () => {
    const mixed = { '111': spent('30000', 'JPY'), '222': spent('5000', 'USD') };
    await expect(pick(mixed)).rejects.toThrow(/pass account_id/);
    await expect(pick(mixed)).rejects.toThrow(/pass account_id/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(pick(mixed, '222')).resolves.toBe('222');
  });
});

describe('ENG-3563 what stays the same', () => {
  it('reads the spend with the configured Meta API version (ENG-3793)', async () => {
    const before = process.env.META_API_VERSION;
    process.env.META_API_VERSION = 'v99.0';
    try {
      await pick({ '111': spent('30000', 'JPY'), '222': spent('5000', 'JPY') });
    } finally {
      if (before === undefined) delete process.env.META_API_VERSION;
      else process.env.META_API_VERSION = before;
    }
    expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/v99.0/act_111/insights', '/v99.0/act_222/insights']);
  });

  it('picks the biggest spender when the currencies match', async () => {
    await expect(pick({ '111': spent('30000', 'JPY'), '222': spent('5000', 'JPY') })).resolves.toBe('111');
  });

  it.each<[string, Row[]]>([
    ['no rows', []],
    ['a row with $0', spent('0', 'JPY')],
  ])('an account that spent nothing (%s) does not count, whatever its currency', async (_label, idle) => {
    await expect(pick({ '111': idle, '222': spent('5', 'USD') })).resolves.toBe('222');
  });
});
