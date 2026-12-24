/** ENG-3660: LIST_ACCOUNTS shows only connected X ad accounts, and a list that was cut off says so. Only X's HTTP answers are faked. */
import { handleXAdsToolkitCall } from '../mcp/xAdsToolkitGateway';
import { executeXAdsRead } from '../mcp/xAdsToolkitManifest';

const credentials = { consumerKey: 'ck', consumerSecret: 'cs', token: 't', tokenSecret: 'ts' };
const http = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) }) as any;
const account = (id: string, userId: string) => ({
  platform: 'x_ads', account_id: id, userId, config: { account_type: 'x_ads', ad_account_id: id, access_token: 't', access_token_secret: 'ts' },
}) as any;
const ids = (r: any) => r.data.map((a: any) => a.id);
afterEach(() => jest.restoreAllMocks());

describe('LIST_ACCOUNTS', () => {
  const list = (accounts: any[]) => handleXAdsToolkitCall({ userId: 'u1', authMethod: 'api_key' } as any, { toolName: 'x_ads_read', args: { action: 'LIST_ACCOUNTS', account_id: accounts[0].account_id } }, {
    listAccounts: async () => accounts, now: () => 1, meter: jest.fn(), recordWrite: jest.fn(), accessError: (m: string) => new Error(m),
    getAppCredentials: async () => ({ consumerKey: 'ck', consumerSecret: 'cs' }), decrypt: (s: string) => s,
  } as any);
  beforeEach(() => {
    jest.spyOn(global, 'fetch').mockResolvedValue(http({ data: [{ id: 'shared1', name: 'Shared' }, { id: 'private1', name: 'Another client' }, { id: 'mine1', name: 'Mine' }] }));
  });

  it("leaves out a teammate's accounts that were not shared", async () => {
    const result = await list([account('shared1', 'teammate')]);
    expect(ids(result)).toEqual(['shared1']);
    expect(JSON.stringify(result)).not.toContain('Another client');
  });

  it('shows every connected account, whatever the case of the stored id', async () => {
    expect(ids(await list([account('SHARED1', 'teammate'), account('mine1', 'u1')]))).toEqual(['shared1', 'mine1']);
  });
});

describe('a long list', () => {
  const read = (action: string, pages: number) => {
    let page = 0;
    const fetchImpl = jest.fn(async () => { page += 1; return http({ data: [{ id: `r${page}` }], ...(page < pages ? { next_cursor: `c${page}` } : {}) }); });
    return executeXAdsRead({ action }, { accountId: 'r1', credentials, fetchImpl } as any) as Promise<any>;
  };

  it.each(['LIST_CAMPAIGNS', 'LIST_LINE_ITEMS', 'LIST_PROMOTED_TWEETS', 'LIST_FUNDING_INSTRUMENTS'])('%s says when X had more', async (action) => {
    expect(await read(action, 6)).toMatchObject({ success: true, count: 5, truncated: true, note: expect.stringContaining('not complete') });
  });

  it('LIST_ACCOUNTS says so too', async () => {
    expect(await read('LIST_ACCOUNTS', 6)).toMatchObject({ truncated: true, data: [{ id: 'r1' }] });
  });

  it.each([1, 5])('a complete list of %i page(s) looks as before', async (pages) => {
    const result = await read('LIST_CAMPAIGNS', pages);
    expect(Object.keys(result)).toEqual(['success', 'account_id', 'count', 'data']);
    expect(result.count).toBe(pages);
  });
});
