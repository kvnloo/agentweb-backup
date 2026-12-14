import { runMetaPagesTool } from '../mcp/metaToolkitPages';

function deps(responses: Record<string, any>, granted?: any) {
  const calls: string[] = [];
  return {
    calls,
    readGraph: jest.fn(async (_u: string, _a: string, path: string) => {
      calls.push(path);
      if (!(path in responses)) throw new Error(`unexpected ${path}`);
      return responses[path];
    }),
    readGrantedPages: jest.fn(async (_u: string, _a: string, _limit: number) => {
      if (granted instanceof Error) throw granted;
      return granted;
    }),
  };
}

describe('ENG-3244 ads_get_user_pages granular fallback + promote_pages note', () => {
  it('falls back to granular pages_show_list targets when me/accounts is empty, and flags the source', async () => {
    const d = deps({ 'me/accounts': { data: [] } }, { pages: [{ id: '1499619153225877', name: 'TeroAI', category: 'Brand' }], total: 1, incomplete: false });
    const out: any = await runMetaPagesTool('ads_get_user_pages', 'u', '42', {}, d);
    expect(d.readGrantedPages).toHaveBeenCalledWith('u', '42', 25);
    expect(out.pages).toEqual([{ id: '1499619153225877', name: 'TeroAI', category: 'Brand' }]);
    expect(out.source).toBe('granular_scopes');
    expect(out.note).toMatch(/Business/);
    expect(out.incomplete).toBeUndefined();
  });

  it('never returns Page access tokens from the fallback', async () => {
    const d = deps({ 'me/accounts': { data: [] } }, { pages: [{ id: '7', name: 'X', access_token: 'PAGE_SECRET' }], total: 1, incomplete: false });
    const out: any = await runMetaPagesTool('ads_get_user_pages', 'u', '42', {}, d);
    expect(JSON.stringify(out)).not.toContain('PAGE_SECRET');
    expect(out.pages[0]).not.toHaveProperty('access_token');
  });

  it('marks the fallback list incomplete when some granted Pages could not be read', async () => {
    const d = deps({ 'me/accounts': { data: [] } }, { pages: [{ id: '7' }], total: 2, incomplete: true });
    const out: any = await runMetaPagesTool('ads_get_user_pages', 'u', '42', {}, d);
    expect(out.incomplete).toBe(true);
    expect(out.note).toMatch(/incomplete/i);
  });

  it('marks truncated (no 50-Page cap, but honours limit) when more granted Pages exist than were read', async () => {
    const d = deps({ 'me/accounts': { data: [] } }, { pages: [{ id: '1' }, { id: '2' }], total: 60, incomplete: false });
    const out: any = await runMetaPagesTool('ads_get_user_pages', 'u', '42', { limit: 2 }, d);
    expect(d.readGrantedPages).toHaveBeenCalledWith('u', '42', 2);
    expect(out.truncated).toBe(true);
  });

  it('reports a fallback failure as incomplete rather than a confirmed zero', async () => {
    const d = deps({ 'me/accounts': { data: [] } }, new Error('debug_token failed: boom'));
    const out: any = await runMetaPagesTool('ads_get_user_pages', 'u', '42', {}, d);
    expect(out.pages).toEqual([]);
    expect(out.incomplete).toBe(true);
    expect(out.note).toMatch(/boom/);
  });

  it('does not use the fallback when me/accounts has Pages', async () => {
    const d = deps({ 'me/accounts': { data: [{ id: '5', tasks: ['ADVERTISE'] }] } });
    const out: any = await runMetaPagesTool('ads_get_user_pages', 'u', '42', {}, d);
    expect(d.readGrantedPages).not.toHaveBeenCalled();
    expect(out.source).toBeUndefined();
    expect(out.pages).toEqual([{ id: '5', tasks: ['ADVERTISE'] }]);
  });

  it('ads_get_ad_account_pages adds a note pointing at ads_get_user_pages when promote_pages is empty', async () => {
    const d = deps({ 'act_42/promote_pages': { data: [] } });
    const out: any = await runMetaPagesTool('ads_get_ad_account_pages', 'u', '42', {}, d);
    expect(out.pages).toEqual([]);
    expect(out.note).toMatch(/ads_get_user_pages/);
    expect(d.calls).toEqual(['act_42/promote_pages']);
  });

  it('ads_get_ad_account_pages adds no note when promote_pages has Pages', async () => {
    const d = deps({ 'act_42/promote_pages': { data: [{ id: '9' }] } });
    const out: any = await runMetaPagesTool('ads_get_ad_account_pages', 'u', '42', {}, d);
    expect(out.note).toBeUndefined();
  });
});
