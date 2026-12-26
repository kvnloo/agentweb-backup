/**
 * ENG-1611 acceptance: the list tools are bounded for large (admin client_id-scoped) accounts,
 * while the portal's unpaged responses are unchanged. The routes are in eng1611.tasksPage.test.ts and orgSharedCrm.test.ts.
 */
jest.mock('../mcp/server/httpClient', () => ({ mcpFetch: jest.fn() }));
jest.mock('../services/skillService', () => ({ skillService: {} }));
jest.mock('../services/subscriptionService', () => ({}));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { parseListPage, encodeListCursor } from '../utils/listPage';
import { mcpFetch } from '../mcp/server/httpClient';
import { mcpToolRegistry } from '../mcp/server/registry';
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
});
