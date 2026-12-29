/** ENG-3880: an answer with success: false is a failed call (isError) for an outside agent, and unchanged for Emma's own calls. */

import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

// Capture the CallToolRequest handler when it's registered
let callToolHandler: ((request: any) => Promise<any>) | null = null;

// Mock MCP SDK
jest.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: jest.fn().mockImplementation(() => ({
    server: {
      setRequestHandler: jest.fn().mockImplementation((schema: any, handler: any) => {
        if (schema === CallToolRequestSchema) {
          callToolHandler = handler;
        }
      }),
      connect: jest.fn().mockResolvedValue(undefined),
      close: jest.fn().mockResolvedValue(undefined),
      onerror: null,
    }
  }))
}));

jest.mock('@modelcontextprotocol/sdk/server/index.js', () => ({
  Server: jest.fn()
}));

jest.mock('@modelcontextprotocol/sdk/types.js', () => ({
  CallToolRequestSchema: 'CallToolRequestSchema',
  ListToolsRequestSchema: 'ListToolsRequestSchema',
}));

// Mock the tool registry to capture what userId is passed
const mockExecute = jest.fn().mockResolvedValue({ success: true });
jest.mock('../mcp/server/registry', () => ({
  mcpToolRegistry: {
    register: jest.fn(),
    getToolDefinitions: jest.fn().mockReturnValue([]),
    getTool: jest.fn().mockReturnValue(undefined),
    execute: (...args: any[]) => mockExecute(...args),
  },
  // evaluationTools.ts (pulled in transitively via mcpServerCore's import chain, same
  // reason apiTools/workflowTools are stubbed below) does `new McpToolRegistry()` via
  // emma/registry.ts and then `emmaToolRegistry.register(mcpToolRegistry.getTool(...))`.
  // This suite exercises the IDOR dispatch, not tool registration, so a no-op class
  // stub is enough to satisfy that side-effecting import without doing real work.
  McpToolRegistry: jest.fn().mockImplementation(() => ({
    register: jest.fn(),
    getToolDefinitions: jest.fn().mockReturnValue([]),
    getAllToolDefinitions: jest.fn().mockReturnValue([]),
    getToolNames: jest.fn().mockReturnValue([]),
    getTool: jest.fn().mockReturnValue(undefined),
    getAllTools: jest.fn().mockReturnValue([]),
    execute: jest.fn(),
  })),
}));

jest.mock('../mcp/server/apiTools', () => ({}));
// ENG-982 added a second registering module to mcpServerCore's import chain.
// Stubbed for the same reason as apiTools: this suite exercises the IDOR
// dispatch, not tool registration, and the registry above is a partial mock
// with no `register`.
jest.mock('../mcp/server/workflowTools', () => ({}));

import { createMcpServer, McpSessionContext } from '../mcp/server/mcpServerCore';

const asText = (data: unknown) => ({ content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] });

async function call(toolResult: unknown, session: McpSessionContext = { agentUserId: 'user-1', authMethod: 'api_key', isInternal: false }) {
  mockExecute.mockResolvedValueOnce(toolResult);
  createMcpServer('test-server', session);
  return callToolHandler!({ params: { name: 'search_leads', arguments: {} } });
}

describe('success: false over MCP (ENG-3880)', () => {
  const refused = { success: false, message: 'Nothing was searched', error: 'filters[0] needs a value for contains.' };

  it.each([
    ['API key', { agentUserId: 'user-1', authMethod: 'api_key', isInternal: false }],
    ['OAuth', { agentUserId: 'user-1', authMethod: 'oauth', isInternal: false }],
  ] as [string, McpSessionContext][])('is a failed call with the same text for %s', async (_name, session) => {
    expect(await call(asText(refused), session)).toEqual({ ...asText(refused), isError: true });
  });

  it('is a failed call when the tool returns a plain object', async () => {
    expect(await call(refused)).toEqual({ ...asText(refused), isError: true });
  });

  it('is a failed call when the answer is nothing but an error', async () => {
    const unknown = asText({ error: 'Unknown action: nope' });
    expect(await call(unknown)).toEqual({ ...unknown, isError: true });
    expect(await call(unknown, { isInternal: true, agentUserId: 'user-1' })).toEqual(unknown);
  });

  it.each(['requiresConfirmation', 'requires_confirmation', 'awaitingUserConfirmation'])('stays successful when it asks for a confirmation (%s)', async (flag) => {
    const ask = asText({ success: false, message: 'Replace the active plan?', [flag]: true });
    expect(await call(ask)).toEqual(ask);
  });

  it('is a failed call when it says that no confirmation is needed', async () => {
    expect((await call(asText({ ...refused, requiresConfirmation: false }))).isError).toBe(true);
  });

  it.each([
    ['success: true', { success: true, leads: [] }],
    ['no success field', { leads: [] }],
    ['an error next to data', { error: 'One list could not be read', leads: [] }],
    ['an empty error field', { error: null }],
    ['one failed row', { success: true, rows: [{ success: false }] }],
    ['a failed row without a top-level success', { rows: [{ success: false }] }],
    ['a list', [{ success: false }]],
    ['text that quotes it', 'The API answered {"success": false} twice.'],
    ['the word as text', { success: 'false' }],
  ])('leaves an answer unchanged: %s', async (_name, data) => {
    expect(await call(asText(data))).toEqual(asText(data));
  });

  it("leaves the answer to Emma's own calls unchanged", async () => {
    expect(await call(asText(refused), { isInternal: true, agentUserId: 'user-1' })).toEqual(asText(refused));
    expect(await call(refused, { isInternal: true, agentUserId: 'user-1' })).toEqual(asText(refused));
  });
});
