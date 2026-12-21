/**
 * ENG-3362 criterion 2 — a stored MCP session is never served across orgs.
 *
 * Runs the real POST/DELETE /mcp routes, the real in-memory session store and the real
 * `rehydrateAndServe` (real MCP SDK transport) together. The session is seeded in the store
 * only, so every request takes the "opened on another instance" path. Mocked: API-key lookup,
 * usage events, the tool registry, and the MCP server factory, whose one tool answers with the
 * org data of the user it was built for, so a leak would show up in the response body.
 *
 * A session record holds the owning user, not an org: org isolation here is owner isolation.
 */
import express from 'express';
import request from 'supertest';

const ORG_DATA: Record<string, string> = { 'user-a': 'ORG-A-SECRET', 'user-b': 'ORG-B-SECRET' };

jest.mock('../registry', () => ({
  mcpToolRegistry: { getToolDefinitions: jest.fn(() => []), execute: jest.fn(), getTool: jest.fn() },
}));
jest.mock('../apiTools', () => ({}));
jest.mock('../mcpServerCore', () => ({ createMcpServer: jest.fn() }));
jest.mock('../../../services/mcpUsageEventsService', () => ({
  classifyMcpClient: jest.fn(() => 'unknown'),
  recordMcpConnectionAttempt: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { setupMcpServer } from '../mcpServer';
import { createMcpServer } from '../mcpServerCore';
import { InMemoryMcpSessionStore } from '../mcpSessionStore';
import { agentApiKeyService } from '../../../services/agentApiKeyService';

const createServer = createMcpServer as unknown as jest.Mock;
const SESSION = 'session-of-org-a';
const NOT_FOUND = {
  jsonrpc: '2.0',
  error: { code: -32001, message: 'Session not found. Please reinitialize.' },
  id: null,
};

describe('ENG-3362 cross-org session rehydration', () => {
  const originalEnv = process.env;
  let store: InMemoryMcpSessionStore;
  let app: express.Express;

  beforeEach(async () => {
    jest.clearAllMocks();
    process.env = { ...originalEnv, MCP_HTTP_ENABLED: 'true' };
    delete process.env.MCP_ACCESS_TOKEN;
    delete process.env.MCP_ANONYMOUS_DISCOVERY;

    createServer.mockImplementation((_name: string, context: { agentUserId?: string }) => {
      const server = new Server({ name: 't', version: '1' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: ORG_DATA[context.agentUserId ?? ''] ?? 'NO-ORG', inputSchema: { type: 'object' as const } }],
      }));
      return server;
    });
    (agentApiKeyService.validateKey as jest.Mock).mockImplementation(async (token: string) => {
      if (token === 'aw_a') return { keyId: 'key-a', userId: 'user-a', rateLimitPerMin: 60 };
      if (token === 'aw_b') return { keyId: 'key-b', userId: 'user-b', rateLimitPerMin: 60 };
      return null;
    });

    store = new InMemoryMcpSessionStore(60_000);
    await store.set({ sessionId: SESSION, agentUserId: 'user-a', isInternal: false });
    app = express();
    setupMcpServer(app, store);
  });

  afterEach(async () => {
    await (app as any).mcpShutdown?.();
    process.env = originalEnv;
  });

  const listTools = (key: string, params: Record<string, unknown> = {}) =>
    request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${key}`)
      .set('Accept', 'application/json, text/event-stream')
      .set('mcp-session-id', SESSION)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params });

  it('control: the owning org gets its session back with its own data', async () => {
    const res = await listTools('aw_a');
    expect(res.status).toBe(200);
    expect(res.body.result.tools[0].name).toBe('ORG-A-SECRET');
    expect(createServer).toHaveBeenCalledTimes(1);
    expect(createServer.mock.calls[0][1]).toMatchObject({ agentUserId: 'user-a', sessionId: SESSION, apiKeyId: 'key-a' });
  });

  it('another org holding the session id gets 404, no server is built and no org data is returned', async () => {
    const res = await listTools('aw_b');
    expect(res.status).toBe(404);
    expect(res.body).toEqual(NOT_FOUND);
    expect(res.text).not.toMatch(/ORG-[AB]-SECRET/);
    expect(createServer).not.toHaveBeenCalled();
  });

  it('naming the owner in the request body does not get another org in', async () => {
    const res = await listTools('aw_b', { userId: 'user-a', agentUserId: 'user-a', _meta: { userId: 'user-a' } });
    expect(res.status).toBe(404);
    expect(res.body).toEqual(NOT_FOUND);
    expect(createServer).not.toHaveBeenCalled();
  });

  it('a refused org cannot tell a real session from one that does not exist', async () => {
    const real = await listTools('aw_b');
    await store.delete(SESSION);
    const missing = await listTools('aw_b');
    expect([missing.status, missing.body]).toEqual([real.status, real.body]);
  });

  it('another org cannot end the session: DELETE is a no-op and the owner still restores it', async () => {
    const del = await request(app).delete('/mcp').set('Authorization', 'Bearer aw_b').set('mcp-session-id', SESSION);
    expect(del.status).toBe(204);
    expect((await store.get(SESSION))?.agentUserId).toBe('user-a');
    expect((await listTools('aw_a')).body.result.tools[0].name).toBe('ORG-A-SECRET');
  });

  it('a record with no owner is served to neither org', async () => {
    await store.set({ sessionId: SESSION, isInternal: false });
    expect((await listTools('aw_a')).status).toBe(404);
    expect((await listTools('aw_b')).status).toBe(404);
    expect(createServer).not.toHaveBeenCalled();
  });

  it('an expired session is not restored, even for its owner', async () => {
    const expired = new InMemoryMcpSessionStore(-1_000);
    await expired.set({ sessionId: SESSION, agentUserId: 'user-a', isInternal: false });
    app = express();
    setupMcpServer(app, expired);
    expect((await listTools('aw_a')).status).toBe(404);
    expect(createServer).not.toHaveBeenCalled();
  });
});
