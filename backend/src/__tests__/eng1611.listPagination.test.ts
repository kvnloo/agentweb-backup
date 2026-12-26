/**
 * ENG-1611 acceptance: the list tools are bounded for large (admin client_id-scoped) accounts,
 * while the portal's unpaged responses are unchanged. The routes are in eng1611.tasksPage.test.ts and orgSharedCrm.test.ts.
 */
jest.mock('../mcp/server/httpClient', () => ({ mcpFetch: jest.fn() }));
jest.mock('../services/skillService', () => ({ skillService: {} }));
jest.mock('../services/subscriptionService', () => ({}));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { parseListPage, encodeListCursor, pageOf } from '../utils/listPage';
import { mcpFetch } from '../mcp/server/httpClient';
import { mcpToolRegistry } from '../mcp/server/registry';
import { sanitizePublicToolResult } from '../mcp/server/publicResponseSanitizer';
import '../mcp/server/apiTools';

const mockMcpFetch = mcpFetch as jest.MockedFunction<typeof mcpFetch>;

describe('parseListPage', () => {
  it('returns null when the caller does not opt in (legacy bare-array response)', () => {
    expect(parseListPage({})).toBeNull();
    expect(parseListPage(undefined)).toBeNull();
  });

  it('clamps limit to [1, 200]', () => {
    expect(parseListPage({ limit: '5000' })).toEqual({ limit: 200, offset: 0 });
    expect(parseListPage({ limit: '0' })).toEqual({ limit: 1, offset: 0 });
    expect(parseListPage({ limit: '20' })).toEqual({ limit: 20, offset: 0 });
  });

  it('round-trips a cursor and defaults limit to 50', () => {
    expect(parseListPage({ cursor: encodeListCursor(150) })).toEqual({ limit: 50, offset: 150 });
  });

  it('rejects malformed input', () => {
    expect(parseListPage({ limit: 'abc' })).toEqual({ error: 'limit must be a number' });
    expect(parseListPage({ cursor: 'not-a-cursor' })).toEqual({ error: 'cursor is invalid' });
    expect(parseListPage({ cursor: encodeListCursor(-1) })).toEqual({ error: 'cursor is invalid' });
    expect(parseListPage({ cursor: ['a', 'b'] })).toEqual({ error: 'cursor is invalid' });
  });
});

describe.each([
  ['list_scheduled_chats', '/api/agent-mode/scheduled-chats'],
  ['list_tasks', '/api/tasks'],
  ['list_lead_lists', '/api/crm/lists'],
])('%s MCP tool', (name, path) => {
  const context = { userId: 'user-123', agentUserId: 'user-123' };
  beforeEach(() => {
    jest.clearAllMocks();
    mockMcpFetch.mockResolvedValue({ items: [], nextCursor: null });
  });

  it('always requests a bounded page (default 50)', async () => {
    await mcpToolRegistry.getTool(name)!.execute({}, context);
    expect(mockMcpFetch).toHaveBeenCalledWith(expect.objectContaining({ path, queryParams: { limit: '50' } }));
  });

  it.each([[null], [''], ['  '], [0], [-5], [false], [[]], ['many'], [NaN]])('asks for the default page when limit is %p', async (limit) => {
    await mcpToolRegistry.getTool(name)!.execute({ limit }, context);
    expect(mockMcpFetch).toHaveBeenCalledWith(expect.objectContaining({ queryParams: { limit: '50' } }));
  });

  it.each([[2, '2'], ['20', '20'], [1, '1'], [7.9, '7']])('keeps a limit of %p', async (limit, sent) => {
    await mcpToolRegistry.getTool(name)!.execute({ limit }, context);
    expect(mockMcpFetch).toHaveBeenCalledWith(expect.objectContaining({ queryParams: { limit: sent } }));
  });

  it('caps an oversized limit at 200 and forwards the cursor', async () => {
    await mcpToolRegistry.getTool(name)!.execute({ limit: 10000, cursor: 'abc' }, context);
    expect(mockMcpFetch).toHaveBeenCalledWith(expect.objectContaining({ queryParams: { limit: '200', cursor: 'abc' } }));
  });

  it('advertises limit and cursor in its schema', () => {
    const def = mcpToolRegistry.getTool(name)!.definition as any;
    expect(Object.keys(def.inputSchema.properties)).toEqual(expect.arrayContaining(['client_id', 'limit', 'cursor']));
  });

  // An outside agent's answer goes through sanitizePublicToolResult, which nulls everything past its node budget.
  describe('for an outside agent', () => {
    const outside = { ...context, externalMcp: true };
    const rowsOf = (count: number, values: number) =>
      Array.from({ length: count }, (_, i) => ({ id: `r-${i}`, data: Array.from({ length: values }, (_v, n) => n) }));
    const serve = (rows: any[]) => mockMcpFetch.mockImplementation(async ({ queryParams }: any) => pageOf(rows, parseListPage(queryParams) as any));
    const call = async (args: any, ctx: any = outside) => {
      const result = await mcpToolRegistry.getTool(name)!.execute(args, ctx);
      return JSON.parse(sanitizePublicToolResult(result, name).content[0].text);
    };
    const walk = async (limit: number) => {
      const pages: any[][] = [];
      let cursor: string | null = null;
      do {
        const body: any = await call({ limit, ...(cursor ? { cursor } : {}) });
        pages.push(body.items);
        cursor = body.nextCursor;
      } while (cursor && pages.length < 50);
      return pages;
    };

    it.each([[51, 250, 50], [300, 55, 200], [7, 9_000, 50]])('walks %i rows of %i values with none lost, null or repeated', async (count, values, limit) => {
      const rows = rowsOf(count, values);
      serve(rows);
      const pages = await walk(limit);
      expect(pages.flat()).toEqual(rows);
    });

    it('a row bigger than the whole budget does not end the walk', async () => {
      const rows = [...rowsOf(1, 1), { id: 'huge', data: Array(20_000).fill(1) }, { id: 'last', data: [1] }];
      serve(rows);
      const pages = await walk(50);
      expect(pages.map((p) => p.map((r) => r.id))).toEqual([['r-0'], ['huge'], ['last']]);
    });

    it('a small page keeps all its rows and the route\'s own cursor', async () => {
      serve(rowsOf(51, 1));
      const body = await call({});
      expect(body.items).toHaveLength(50);
      expect(body.nextCursor).toBe(encodeListCursor(50));
    });

    it('a call from inside the product keeps the page as the route sent it', async () => {
      serve(rowsOf(51, 250));
      const result = await mcpToolRegistry.getTool(name)!.execute({}, context);
      expect(JSON.parse(result.content[0].text).items).toHaveLength(50);
    });
  });
});
