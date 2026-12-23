/**
 * ENG-3388 — contract tests for the Zoma MCP client configuration (`mcp/client/mcp_config.ts`)
 * and the parts of `mcp/client/mcpClientService.ts` that read it.
 *
 * Everything is mocked: no network, no stdio subprocess, no DynamoDB. The existing suites
 * (mcp.mcpClientService, mcpClientService.lifecycle, mcpClientService.placeholders) cover
 * transports, pooling and the circuit breaker; this file covers what they do not — the shipped
 * config itself, how malformed stored config fails closed, and how a tool result is normalized.
 */

import { McpClientService } from '../mcp/client/mcpClientService';

jest.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: jest.fn(),
}));
jest.mock('@modelcontextprotocol/sdk/client/sse.js', () => ({
  SSEClientTransport: jest.fn().mockImplementation(() => ({ onclose: null, onerror: null })),
}));
jest.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: jest.fn().mockImplementation(() => ({ onclose: null, onerror: null })),
}));
jest.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: jest.fn().mockImplementation(() => ({ onclose: null, onerror: null })),
}));
jest.mock('../services/settingsService', () => ({
  settingsService: { getSetting: jest.fn() },
}));
jest.mock('../utils/crypto', () => ({
  decryptPassword: jest.fn().mockImplementation((val) => ({ password: val, userId: 'test' })),
}));
jest.mock('axios', () => {
  const mocked = jest.fn();
  (mocked as any).isAxiosError = jest.fn().mockReturnValue(false);
  return mocked;
});
// The service reads this object at initialize(); tests fill it per case.
jest.mock('../mcp/client/mcp_config', () => ({ internalMcpServers: {} }));

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { settingsService } from '../services/settingsService';
import { internalMcpServers } from '../mcp/client/mcp_config';

type AnyConfig = Record<string, any>;

/** Loads the real, unmocked mcp_config.ts under a given environment. */
function loadShippedConfig(env: Record<string, string | undefined>): Record<string, AnyConfig> {
  const saved = process.env;
  const next: NodeJS.ProcessEnv = { ...saved };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  process.env = next;
  let loaded: Record<string, AnyConfig> = {};
  try {
    jest.isolateModules(() => {
      loaded = jest.requireActual('../mcp/client/mcp_config').internalMcpServers;
    });
  } finally {
    process.env = saved;
  }
  return loaded;
}

function mockClient(overrides: Record<string, unknown> = {}) {
  const client = {
    connect: jest.fn().mockResolvedValue(undefined),
    listTools: jest.fn().mockResolvedValue({ tools: [] }),
    callTool: jest.fn().mockResolvedValue({ content: [] }),
    close: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  (Client as jest.Mock).mockImplementation(() => client);
  return client;
}

function storedServers(value: unknown): void {
  (settingsService.getSetting as jest.Mock).mockResolvedValue({
    settingValue: typeof value === 'string' ? value : JSON.stringify(value),
  });
}

const context = { userId: 'user-1', sessionId: 'session-1', llmModel: 'model-1', service: {} } as any;

describe('ENG-3388 MCP client config contract', () => {
  let service: McpClientService;
  let silenced: jest.SpyInstance[];

  beforeEach(() => {
    jest.clearAllMocks();
    Object.keys(internalMcpServers).forEach((key) => delete (internalMcpServers as AnyConfig)[key]);
    (settingsService.getSetting as jest.Mock).mockResolvedValue(null);
    silenced = (['log', 'warn', 'error'] as const).map((level) =>
      jest.spyOn(console, level).mockImplementation(() => {}),
    );
    service = new McpClientService();
  });

  afterEach(async () => {
    await service.shutdown();
    silenced.forEach((spy) => spy.mockRestore());
  });

  describe('shipped mcp_config.ts', () => {
    it('points agentweb-tools at this process on the default port when PORT is unset', () => {
      const config = loadShippedConfig({ PORT: undefined });
      expect(config['agentweb-tools']).toMatchObject({
        transport: 'streamable-http',
        url: 'http://localhost:3001/mcp',
        isInternal: true,
      });
    });

    it('uses PORT for the agentweb-tools url when it is set', () => {
      const config = loadShippedConfig({ PORT: '4555' });
      expect(config['agentweb-tools'].url).toBe('http://localhost:4555/mcp');
    });

    it('takes the agentweb-tools access token from MCP_ACCESS_TOKEN and has none when it is unset', () => {
      expect(loadShippedConfig({ MCP_ACCESS_TOKEN: 'tok-abc' })['agentweb-tools'].accessToken).toBe('tok-abc');
      expect(loadShippedConfig({ MCP_ACCESS_TOKEN: undefined })['agentweb-tools'].accessToken).toBeUndefined();
    });

    it('carries the github token only as a per-user placeholder, never a value from the environment', () => {
      const config = loadShippedConfig({ GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_from_env' });
      expect(config.github).toMatchObject({ transport: 'stdio', command: 'npx' });
      expect(config.github.env).toEqual({ GITHUB_PERSONAL_ACCESS_TOKEN: '{{github_access_token}}' });
      expect(JSON.stringify(config.github)).not.toContain('ghp_from_env');
    });

    it('marks agentweb-tools, and nothing else, as internal', () => {
      const config = loadShippedConfig({});
      const internal = Object.entries(config).filter(([, c]) => c.isInternal).map(([name]) => name);
      expect(internal).toEqual(['agentweb-tools']);
    });

    it('opens no connection at start-up: the internal server is skipped and github waits for a user secret', async () => {
      Object.assign(internalMcpServers, loadShippedConfig({}));
      mockClient();

      await service.initialize();

      expect(Client).not.toHaveBeenCalled();
      expect(StdioClientTransport).not.toHaveBeenCalled();
      expect(StreamableHTTPClientTransport).not.toHaveBeenCalled();
      expect(service.getTools()).toEqual([]);
    });
  });

  describe('stored server config fails closed', () => {
    it('connects nothing when the stored value is not valid JSON', async () => {
      storedServers('{not json');
      mockClient();

      await expect(service.initialize()).resolves.toBeUndefined();

      expect(Client).not.toHaveBeenCalled();
      expect(service.getTools()).toEqual([]);
    });

    it('connects nothing when the stored value is an object instead of a list', async () => {
      storedServers({ mcpServers: { rogue: { transport: 'sse', url: 'http://rogue.example.com/mcp' } } });
      mockClient();

      await service.initialize();

      expect(Client).not.toHaveBeenCalled();
      expect(SSEClientTransport).not.toHaveBeenCalled();
    });

    it('skips an entry with no name and still connects the named one', async () => {
      storedServers([
        { transport: 'sse', url: 'http://nameless.example.com/mcp' },
        { name: 'named', transport: 'sse', url: 'http://named.example.com/mcp' },
      ]);
      mockClient();

      await service.initialize();

      expect(SSEClientTransport).toHaveBeenCalledTimes(1);
      expect(String((SSEClientTransport as jest.Mock).mock.calls[0][0])).toContain('named.example.com');
    });

    it('never connects a server marked excludeFromAgent', async () => {
      storedServers([{ name: 'backend-only', transport: 'sse', url: 'http://b.example.com/mcp', excludeFromAgent: true }]);
      mockClient({ listTools: jest.fn().mockResolvedValue({ tools: [{ name: 't', inputSchema: { type: 'object' } }] }) });

      await service.initialize();

      expect(Client).not.toHaveBeenCalled();
      expect(service.getTools()).toEqual([]);
    });

    it('creates no transport for a streamable-http server without a url, and still connects the next server', async () => {
      storedServers([
        { name: 'no-url', transport: 'streamable-http' },
        { name: 'good', transport: 'sse', url: 'http://good.example.com/mcp' },
      ]);
      mockClient({
        listTools: jest.fn().mockResolvedValue({ tools: [{ name: 'ping', description: 'p', inputSchema: { type: 'object' } }] }),
      });

      await service.initialize();

      expect(StreamableHTTPClientTransport).not.toHaveBeenCalled();
      expect(service.getTools().map((t) => t.name)).toEqual(['good_ping']);
    });

    it('does not let a stored server replace a code-configured server of the same name', async () => {
      Object.assign(internalMcpServers, { shared: { transport: 'sse', url: 'http://code.example.com/mcp' } });
      storedServers([{ name: 'shared', transport: 'sse', url: 'http://stored.example.com/mcp' }]);
      mockClient();

      await service.initialize();

      expect(SSEClientTransport).toHaveBeenCalledTimes(1);
      expect(String((SSEClientTransport as jest.Mock).mock.calls[0][0])).toContain('code.example.com');
    });
  });

  describe('tool-call dispatch and result normalization', () => {
    const tool = { name: 'lookup', description: 'Looks something up', inputSchema: { type: 'object' } };

    it('exposes a code-configured tool unprefixed and a stored server tool prefixed with its server name', async () => {
      Object.assign(internalMcpServers, { code: { transport: 'sse', url: 'http://code.example.com/mcp' } });
      storedServers([{ name: 'stored', transport: 'sse', url: 'http://stored.example.com/mcp' }]);
      mockClient({ listTools: jest.fn().mockResolvedValue({ tools: [tool] }) });

      await service.initialize();

      expect(service.getTools().map((t) => t.name)).toEqual(['lookup', 'stored_lookup']);
      expect(service.getTools().map((t) => t.definition.function.name)).toEqual(['lookup', 'stored_lookup']);
    });

    it('joins text parts with newlines, drops non-text parts, and keeps the raw result', async () => {
      storedServers([{ name: 'srv', transport: 'sse', url: 'http://srv.example.com/mcp' }]);
      const result = {
        content: [
          { type: 'text', text: 'first' },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
          { type: 'text', text: 'second' },
        ],
      };
      const client = mockClient({
        listTools: jest.fn().mockResolvedValue({ tools: [tool] }),
        callTool: jest.fn().mockResolvedValue(result),
      });
      await service.initialize();

      const out = await service.getTools()[0].execute({ q: 'x' }, context);

      expect(out.content).toBe('first\nsecond');
      expect(out.raw).toBe(result);
      expect(client.callTool).toHaveBeenCalledWith({ name: 'lookup', arguments: { q: 'x' } }, undefined, { timeout: 3600000 });
    });

    it('returns empty text, not an error, when the server sends no content', async () => {
      storedServers([{ name: 'srv', transport: 'sse', url: 'http://srv.example.com/mcp' }]);
      mockClient({
        listTools: jest.fn().mockResolvedValue({ tools: [tool] }),
        callTool: jest.fn().mockResolvedValue({}),
      });
      await service.initialize();

      await expect(service.getTools()[0].execute({}, context)).resolves.toMatchObject({ content: '' });
    });

    it('turns an isError result into a thrown Error carrying the server text, never a success', async () => {
      storedServers([{ name: 'srv', transport: 'sse', url: 'http://srv.example.com/mcp' }]);
      const client = mockClient({
        listTools: jest.fn().mockResolvedValue({ tools: [tool] }),
        callTool: jest.fn().mockResolvedValue({
          isError: true,
          content: [{ type: 'text', text: 'quota exceeded' }, { type: 'text', text: 'retry later' }],
        }),
      });
      await service.initialize();

      await expect(service.getTools()[0].execute({}, context)).rejects.toThrow('quota exceeded\nretry later');
      // A tool-logic error is not a connection failure: one attempt, no retry.
      expect(client.callTool).toHaveBeenCalledTimes(1);
    });

    it('rethrows the transport error object unchanged when the call itself rejects', async () => {
      storedServers([{ name: 'srv', transport: 'sse', url: 'http://srv.example.com/mcp' }]);
      const failure = new Error('upstream returned 502');
      mockClient({
        listTools: jest.fn().mockResolvedValue({ tools: [tool] }),
        callTool: jest.fn().mockRejectedValue(failure),
      });
      await service.initialize();

      await expect(service.getTools()[0].execute({}, context)).rejects.toBe(failure);
    });
  });
});
