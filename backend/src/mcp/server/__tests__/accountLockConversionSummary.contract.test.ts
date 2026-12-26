/**
 * ENG-3363: contract tests for the per-account lock (accountLock.ts) and the
 * get_conversion_summary tool's validation / malformed-response handling.
 * Pure: the user DB and the REST self-call client are mocked.
 */
jest.mock('../../../services/db', () => ({ userDb: { getUserByIdConsistent: jest.fn() } }));
jest.mock('../httpClient', () => ({
  mcpFetch: jest.fn(),
  generateSelfCallToken: jest.fn().mockReturnValue('mock-token'),
  clearUserCache: jest.fn(),
}));

import { userDb } from '../../../services/db';
import { mcpFetch } from '../httpClient';
import { accountLockKey, withAccountLock } from '../accountLock';
import { mcpToolRegistry } from '../registry';
import { resolveRange, MAX_LEADS_SCANNED } from '../conversionSummaryTool';

const getUser = (userDb as any).getUserByIdConsistent as jest.Mock;
const mockFetch = mcpFetch as jest.MockedFunction<typeof mcpFetch>;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const parse = (r: any) => JSON.parse(r.content[0].text);

describe('accountLock', () => {
  beforeEach(() => getUser.mockReset());

  it('keys by org when the caller belongs to one, else by user', async () => {
    getUser.mockResolvedValueOnce({ userId: 'u1', orgId: 'o1' });
    await expect(accountLockKey('strategy', { userId: 'u1' })).resolves.toBe('strategy:org:o1');
    getUser.mockResolvedValueOnce({ userId: 'u2' });
    await expect(accountLockKey('strategy', { agentUserId: 'u2' })).resolves.toBe('strategy:user:u2');
    expect(getUser).toHaveBeenLastCalledWith('u2');
  });

  it('serializes two members of one org, in arrival order', async () => {
    getUser.mockImplementation(async (id: string) => ({ userId: id, orgId: 'shared' }));
    const log: string[] = [];
    const run = (who: string, ms: number) =>
      withAccountLock('brand', { userId: who }, async (key) => {
        log.push(`start ${who} ${key}`); await tick(ms); log.push(`end ${who}`); return who;
      });
    await expect(Promise.all([run('owner', 20), run('editor', 1)])).resolves.toEqual(['owner', 'editor']);
    expect(log).toEqual(['start owner brand:org:shared', 'end owner', 'start editor brand:org:shared', 'end editor']);
  });

  it('does not hold up a different account', async () => {
    getUser.mockImplementation(async (id: string) => ({ userId: id, orgId: id === 'a' ? 'oa' : 'ob' }));
    const log: string[] = [];
    const slow = withAccountLock('brand', { userId: 'a' }, async () => { log.push('a start'); await tick(30); log.push('a end'); });
    await tick(5);
    await withAccountLock('brand', { userId: 'b' }, async () => { log.push('b'); });
    await slow;
    expect(log).toEqual(['a start', 'b', 'a end']);
  });

  it('refuses without running work when the lookup throws, and hides the DB message', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    getUser.mockRejectedValueOnce(new Error('AccessDenied role/secret table AW-Users'));
    const work = jest.fn();
    const p = withAccountLock('strategy', { userId: 'u1' }, work);
    await expect(p).rejects.toThrow('strategy: the account could not be identified, so nothing was changed. Try again.');
    await expect(withAccountLock('strategy', { userId: 'u1' }, work)).rejects.not.toThrow(/AccessDenied|AW-Users/);
    expect(work).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it('refuses without running work when the caller has no record', async () => {
    getUser.mockResolvedValueOnce(null);
    const work = jest.fn();
    await expect(withAccountLock('brand', {}, work)).rejects.toThrow(/could not be identified/);
    expect(getUser).toHaveBeenCalledWith('unknown');
    expect(work).not.toHaveBeenCalled();
  });

  it('releases the lock after success and after a thrown error', async () => {
    getUser.mockResolvedValue({ userId: 'u', orgId: 'o' });
    await expect(withAccountLock('x', { userId: 'u' }, async () => 1)).resolves.toBe(1);
    const failing = withAccountLock('x', { userId: 'u' }, async () => { throw new Error('boom'); });
    const next = withAccountLock('x', { userId: 'u' }, async () => 'ran');
    await expect(failing).rejects.toThrow('boom');
    await expect(next).resolves.toBe('ran');
  });
});

describe('get_conversion_summary contract', () => {
  const tool = () => mcpToolRegistry.getTool('get_conversion_summary')!;
  const exec = (args: any) => tool().execute(args, { userId: 'me' });

  beforeAll(async () => { await import('../conversionSummaryTool'); });
  beforeEach(() => mockFetch.mockReset());

  it.each([
    [{ start_date: '2026/11/01' }, /start_date must be a date in YYYY-MM-DD format/],
    [{ end_date: 20261101 }, /end_date must be a date in YYYY-MM-DD format/],
    [{ end_date: '2026-02-30' }, /end_date is not a valid date/],
    [{ start_date: '2026-11-02', end_date: '2026-11-01' }, /start_date must be on or before end_date/],
    [{ start_date: '2025-01-01', end_date: '2026-11-01' }, /maximum is 366 days/],
    [{ client_id: 'other' }, /only reports on your own account/],
    [{ userId: 'other' }, /only reports on your own account/],
  ])('rejects %j before any fetch', async (args, msg) => {
    await expect(exec(args)).rejects.toThrow(msg);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('resolveRange is deterministic for a fixed clock', () => {
    const now = Date.parse('2026-12-11T15:00:00Z');
    expect(resolveRange({}, now)).toMatchObject({ start: '2026-11-12', end: '2026-12-11' });
    expect(resolveRange({ start_date: ' ', end_date: null }, now)).toEqual(resolveRange({}, now));
  });

  const RANGE = { start_date: '2026-11-01', end_date: '2026-11-30' };
  const MALFORMED = [null, undefined, '', 'not-json', {}, { error: 'x' }, 0];

  it.each(MALFORMED)('errors instead of reporting zeros when the lead lists come back as %j', async (body) => {
    mockFetch.mockImplementation(async ({ path }: any) => (path === '/api/crm/lists' ? body : { pages: [] }));
    await expect(exec(RANGE)).rejects.toThrow('get_conversion_summary: the lead lists could not be read. Try again.');
  });

  it.each([...MALFORMED, { pages: null }, { pages: { p1: {} } }])('errors instead of reporting zeros when the landing pages come back as %j', async (body) => {
    mockFetch.mockImplementation(async ({ path }: any) => (path === '/api/crm/lists' ? [] : body));
    await expect(exec(RANGE)).rejects.toThrow('get_conversion_summary: the landing pages could not be read. Try again.');
  });

  it('an account with no lists or pages is a real zero, not an error', async () => {
    mockFetch.mockImplementation(async ({ path }: any) => (path === '/api/crm/lists' ? [] : { pages: [] }));
    expect(parse(await exec(RANGE))).toEqual({
      range: RANGE,
      totals: { leads: 0, landing_page_conversions: 0, lists: 0, landing_pages: 0 },
      landing_pages: [],
      lists: [],
      truncated: false,
    });
  });

  it('reports a list as skipped when its leads request fails or comes back malformed', async () => {
    mockFetch.mockImplementation(async ({ path }: any) => {
      if (path === '/api/crm/lists') return ['ok', 'down', 'garbled'].map((id) => ({ id, userId: 'me', name: id }));
      if (path.startsWith('/api/landing-pages')) return { pages: [] };
      if (path.includes('/down/')) throw new Error('500');
      return path.includes('/garbled/') ? { leads: { not: 'an array' }, hasMore: true } : { leads: [], hasMore: false };
    });
    const out = parse(await exec(RANGE));
    expect(out.lists).toEqual([{ list_id: 'ok', name: 'ok', list_type: null, leads: 0 }]);
    expect(out.skipped_lists).toEqual([{ list_id: 'down', name: 'down' }, { list_id: 'garbled', name: 'garbled' }]);
    expect(out.totals.lists).toBe(1);
  });

  it('a list that breaks on a later page adds nothing to the landing page counts', async () => {
    const lead = { email: 'a@x.com', createdAt: '2026-11-05T00:00:00Z', customFields: { landingPageId: 'p1' } };
    mockFetch.mockImplementation(async ({ path, queryParams }: any) => {
      if (path === '/api/crm/lists') return [{ id: 'l1', userId: 'me', name: 'L1' }];
      if (path.startsWith('/api/landing-pages')) return { pages: [{ id: 'p1', userId: 'me', name: 'P1' }] };
      return queryParams.page === '1' ? { leads: [lead], hasMore: true } : 'gateway error';
    });
    const out = parse(await exec(RANGE));
    expect(out.skipped_lists).toEqual([{ list_id: 'l1', name: 'L1' }]);
    expect(out.landing_pages).toEqual([{ page_id: 'p1', name: 'P1', leads: 0, conversions: 0 }]);
    expect(out.totals).toEqual({ leads: 0, landing_page_conversions: 0, lists: 0, landing_pages: 1 });
  });

  it('formats identical output for identical inputs, and paginates', async () => {
    const leads = [
      { email: 'a@x.com', createdAt: '2026-11-05T00:00:00Z', customFields: { landingPageId: 'P1' } },
      { createdAt: '2026-11-06T00:00:00Z', customFields: { landingPageId: 'p1' } },
    ];
    mockFetch.mockImplementation(async ({ path, queryParams }: any) => {
      if (path === '/api/crm/lists') return [{ listId: 'l1', userId: 'me', name: 'L1', listType: 'sales' }];
      if (path.startsWith('/api/landing-pages')) return { pages: [{ id: 'p1', userId: 'me', name: 'P1' }] };
      return queryParams.page === '1' ? { leads: [leads[0]], hasMore: true } : { leads: [leads[1]], hasMore: false };
    });
    const args = { start_date: '2026-11-01', end_date: '2026-11-30' };
    const first = (await exec(args)).content[0].text;
    const second = (await exec(args)).content[0].text;
    expect(second).toBe(first);
    const out = JSON.parse(first);
    expect(out.landing_pages).toEqual([{ page_id: 'p1', name: 'P1', leads: 2, conversions: 2 }]);
    expect(out.totals).toEqual({ leads: 2, landing_page_conversions: 2, lists: 1, landing_pages: 1 });
    expect(out.truncated).toBe(false);
  });

  it('stops at MAX_LEADS_SCANNED and says the result is partial', async () => {
    const page = Array.from({ length: 200 }, () => ({ createdAt: '2020-01-01T00:00:00Z' }));
    mockFetch.mockImplementation(async ({ path }: any) => {
      if (path === '/api/crm/lists') return [{ id: 'big', userId: 'me' }];
      if (path.startsWith('/api/landing-pages')) return { pages: [] };
      return { leads: page, hasMore: true };
    });
    const out = parse(await exec({}));
    expect(out.truncated).toBe(true);
    expect(out.note).toContain(String(MAX_LEADS_SCANNED));
    // lists + pages + 50 full pages, plus the one page on which the bound is detected; no further fetches.
    expect(mockFetch.mock.calls.length).toBe(2 + MAX_LEADS_SCANNED / 200 + 1);
  });
});
