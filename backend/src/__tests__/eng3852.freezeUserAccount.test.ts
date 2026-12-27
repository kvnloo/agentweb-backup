// ENG-3852: freeze_user_account unfroze the account for every action that wasn't exactly "freeze".
jest.mock('../mcp/server/httpClient', () => ({ mcpFetch: jest.fn() }));

import { mcpFetch } from '../mcp/server/httpClient';
import { mcpToolRegistry } from '../mcp/server/registry';
import '../mcp/server/apiTools';

const mockMcpFetch = mcpFetch as jest.MockedFunction<typeof mcpFetch>;
const context = { userId: 'admin-1', agentUserId: 'admin-1' };
const call = (args: unknown) => mcpToolRegistry.execute('freeze_user_account', args, context);

beforeEach(() => mockMcpFetch.mockReset().mockResolvedValue({ success: true } as any));

it.each([
  ['freeze', 'deactivate'],
  ['unfreeze', 'reactivate'],
])('%s calls %s', async (action, route) => {
  await call({ user_id: 'u1', action });
  expect(mockMcpFetch).toHaveBeenCalledTimes(1);
  expect(mockMcpFetch.mock.calls[0][0]).toMatchObject({ method: 'POST', path: `/api/admin/users/u1/${route}` });
});

it.each([[undefined], [null], [''], ['Freeze'], ['deactivate'], ['reactivate'], [['freeze']]])('action %j changes nothing', async (action) => {
  await expect(call({ user_id: 'u1', action })).rejects.toThrow('action must be "freeze" or "unfreeze". Nothing was changed.');
  expect(mockMcpFetch).not.toHaveBeenCalled();
});
