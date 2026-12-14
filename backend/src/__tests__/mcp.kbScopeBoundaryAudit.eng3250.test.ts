/**
 * ENG-3250: a knowledge-base write refused at the MCP scope boundary (mcpServer.ts, 403 before any tool runs) still writes its
 * `mcp_kb_write` audit line: outcome refused, tool, keyId, userId. Other refused tools write none. Same harness as mcp.memoryScopeGate.
 */
import express from 'express';
import request from 'supertest';

const mockValidateKey = jest.fn();

jest.mock('../utils/instanceState', () => ({ isCronEnabled: () => true }));
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: (...a: any[]) => mockValidateKey(...a) } }));
jest.mock('../mcp/oauth/oauthService', () => ({
  mcpOAuthService: { validateAccessToken: jest.fn(), getClient: jest.fn().mockResolvedValue(null) },
}));
jest.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: jest.fn().mockImplementation(() => ({ server: { setRequestHandler: jest.fn(), connect: jest.fn(), close: jest.fn() } })),
}));
jest.mock('@modelcontextprotocol/sdk/server/index.js', () => ({ Server: jest.fn() }));
jest.mock('@modelcontextprotocol/sdk/server/streamableHttp.js', () => ({
  StreamableHTTPServerTransport: jest.fn().mockImplementation(() => ({
    sessionId: 'gate-session',
    handleRequest: jest.fn().mockImplementation(async (_req: any, res: any) => { if (!res.headersSent) res.status(200).json({ result: 'ok' }); }),
    close: jest.fn().mockResolvedValue(undefined),
    onclose: null,
  })),
}));
jest.mock('@modelcontextprotocol/sdk/types.js', () => ({
  isInitializeRequest: jest.fn().mockReturnValue(true),
  CallToolRequestSchema: 'CallToolRequestSchema',
  ListToolsRequestSchema: 'ListToolsRequestSchema',
}));
jest.mock('../mcp/server/mcpServerCore', () => ({ createMcpServer: jest.fn().mockReturnValue({ connect: jest.fn(), close: jest.fn() }) }));
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() }, orgDb: {}, taskDb: {} }));

import { mcpToolRegistry } from '../mcp/server/registry';
import { API_KEY_SCOPE_KNOWLEDGE_DELETE, API_KEY_SCOPE_KNOWLEDGE_WRITE } from '../mcp/server/apiKeyScopes';
import { setupMcpServer } from '../mcp/server/mcpServer';

// The three KB write tools as registered in apiTools.ts (same narrowScope); the boundary only consults the registry entry.
for (const [name, narrowScope] of [
  ['create_knowledge_base_file', API_KEY_SCOPE_KNOWLEDGE_WRITE],
  ['update_knowledge_base_file_content', API_KEY_SCOPE_KNOWLEDGE_WRITE],
  ['delete_knowledge_base_file', API_KEY_SCOPE_KNOWLEDGE_DELETE],
] as const) {
  if (!mcpToolRegistry.getTool(name)) {
    mcpToolRegistry.register({ name, narrowScope, definition: { name, description: name, inputSchema: { type: 'object', properties: {} } }, execute: jest.fn() } as any);
  }
}

const callOf = (name: string) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { kb_id: 'kb-1', file_name: 'a.md' } } });

let seq = 0;
function appFor(scopes: string[]) {
  const keyId = `kb-key-${++seq}`;
  mockValidateKey.mockResolvedValue({ keyId, userId: 'user-1', rateLimitPerMin: 600, scopes });
  const app = express();
  app.use(express.json());
  process.env.MCP_HTTP_ENABLED = 'true';
  delete process.env.MCP_ACCESS_TOKEN;
  setupMcpServer(app);
  return { app, keyId };
}
const send = (app: express.Express, body: unknown) => request(app).post('/mcp').set('Authorization', 'Bearer aw_test').send(body as any);

let auditLines: any[];
let infoSpy: jest.SpyInstance;
beforeEach(() => {
  jest.clearAllMocks();
  auditLines = [];
  infoSpy = jest.spyOn(console, 'info').mockImplementation((line: any) => {
    try {
      const parsed = JSON.parse(line);
      if (parsed?.event === 'mcp_kb_write') auditLines.push(parsed);
    } catch { /* not an audit line */ }
  });
});
afterEach(() => infoSpy.mockRestore());

describe('a knowledge-base write refused at the MCP boundary is audited', () => {
  it('a knowledge:write key calling delete_knowledge_base_file gets 403 and one refused audit line', async () => {
    const { app, keyId } = appFor(['tools:read', 'knowledge:write']);
    const res = await send(app, callOf('delete_knowledge_base_file'));
    expect(res.status).toBe(403);
    expect(auditLines).toEqual([{
      event: 'mcp_kb_write', tool: 'delete_knowledge_base_file', authMethod: 'api_key', keyId, userId: 'user-1',
      outcome: 'refused', reason: 'scope_boundary',
    }]);
  });

  it('a tools:read-only key calling create_knowledge_base_file is audited too', async () => {
    const { app } = appFor(['tools:read']);
    expect((await send(app, callOf('create_knowledge_base_file'))).status).toBe(403);
    expect(auditLines).toEqual([expect.objectContaining({ tool: 'create_knowledge_base_file', outcome: 'refused' })]);
  });

  it('a refused tool that is not a KB write writes no audit line', async () => {
    const { app } = appFor(['tools:read', 'knowledge:write']);
    expect((await send(app, callOf('emma_send_message'))).status).toBe(403);
    expect(auditLines).toEqual([]);
  });

  it('a call the boundary admits writes no boundary line (the tool audits it)', async () => {
    const { app } = appFor(['tools:read', 'knowledge:delete']);
    expect((await send(app, callOf('delete_knowledge_base_file'))).status).not.toBe(403);
    expect(auditLines).toEqual([]);
  });
});
