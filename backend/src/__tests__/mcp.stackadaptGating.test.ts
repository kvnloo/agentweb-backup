/**
 * ENG-2491: call_stackadapt_reporting_api ships dark. It is in MCP tools/list and emma_search_tools results only
 * for a caller whose org has a StackAdapt token connected, it is annotated read-only, and calling it without a
 * connection returns "not connected" without any request to StackAdapt.
 */
const CONNECTED = new Set<string>();
jest.mock('../services/stackadapt/stackadaptConnection', () => ({
  ...jest.requireActual('../services/stackadapt/stackadaptConnection'),
  hasStackAdaptConnection: jest.fn(async (userId: unknown) => CONNECTED.has(String(userId))),
  resolveStackAdapt: jest.fn(async () => ({ ok: false, reason: 'not_connected', message: 'StackAdapt is not connected for this organization.' })),
}));

// Capture request handlers registered on the MCP server
let listToolsHandler: (() => Promise<any>) | null = null;
let callToolHandler: ((request: any) => Promise<any>) | null = null;

jest.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: jest.fn().mockImplementation(() => ({
    server: {
      setRequestHandler: jest.fn().mockImplementation((schema: any, handler: any) => {
        if (schema === 'ListToolsRequestSchema') {
          listToolsHandler = handler;
        }
        if (schema === 'CallToolRequestSchema') {
          callToolHandler = handler;
        }
      }),
      connect: jest.fn().mockResolvedValue(undefined),
      close: jest.fn().mockResolvedValue(undefined),
      onerror: null,
    },
  })),
}));

jest.mock('@modelcontextprotocol/sdk/server/index.js', () => ({
  Server: jest.fn(),
}));

jest.mock('@modelcontextprotocol/sdk/types.js', () => ({
  CallToolRequestSchema: 'CallToolRequestSchema',
  ListToolsRequestSchema: 'ListToolsRequestSchema',
}));

// Mock httpClient so apiTools can register without needing a real server
jest.mock('../mcp/server/httpClient', () => ({
  mcpFetch: jest.fn().mockResolvedValue({ success: true }),
  generateSelfCallToken: jest.fn().mockReturnValue('mock-jwt'),
  clearUserCache: jest.fn(),
}));

jest.mock('../services/skillService', () => ({
  skillService: {
    getPublishedSkills: jest.fn().mockResolvedValue([]),
  },
}));

jest.mock('../services/subscriptionService', () => ({
  getAllowedSkills: jest.fn().mockResolvedValue(['*']),
}));

jest.mock('../services/agentModeService', () => ({
  agentModeService: {
    installSkills: jest.fn().mockResolvedValue({ success: true }),
    getUnassociatedToolNames: jest.fn().mockReturnValue([]),
  },
}));

// Mock agentApiKeyService for auth tests
const mockValidateKey = jest.fn();
jest.mock('../services/agentApiKeyService', () => ({
  agentApiKeyService: {
    validateKey: (...args: any[]) => mockValidateKey(...args),
  },
}));

// Mock mcpOAuthService for auth tests
const mockValidateAccessToken = jest.fn();
jest.mock('../mcp/oauth/oauthService', () => ({
  mcpOAuthService: {
    validateAccessToken: (...args: any[]) => mockValidateAccessToken(...args),
  },
}));

jest.mock('@modelcontextprotocol/sdk/server/streamableHttp.js', () => ({
  StreamableHTTPServerTransport: jest.fn(),
}));

jest.mock('aws-sdk', () => ({
  __esModule: true,
  default: {
    config: { update: jest.fn() },
    DynamoDB: {
      DocumentClient: jest.fn(() => ({
        put: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) }),
        get: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) }),
        query: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({ Items: [] }) }),
        update: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) }),
        scan: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({ Items: [] }) }),
        delete: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) }),
        batchWrite: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) }),
      })),
    },
    S3: jest.fn(() => ({})),
    SecretsManager: jest.fn(() => ({
      getSecretValue: jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({ SecretString: '{}' }) }),
    })),
  },
}));

jest.mock('../services/db', () => ({
  taskDb: {},
  scheduleDb: {},
  userDb: { getUserById: jest.fn() },
}));



import { createMcpServer, mcpToolRegistry } from '../mcp/server/mcpServerCore';

const NAME = 'call_stackadapt_reporting_api';

async function listedFor(userId: string, extra: Record<string, unknown> = {}): Promise<any[]> {
  listToolsHandler = null;
  createMcpServer('t', { agentUserId: userId, isInternal: false, ...extra } as any);
  return (await listToolsHandler!()).tools;
}

async function call(userId: string, name: string, args: Record<string, unknown>) {
  callToolHandler = null;
  createMcpServer('t', { agentUserId: userId, isInternal: false, authMethod: 'api_key', apiKeyScopes: ['tools:execute'] } as any);
  return callToolHandler!({ params: { name, arguments: args } });
}

describe('StackAdapt reporting tool is offered only with a connection (ENG-2491)', () => {
  let fetchSpy: jest.SpyInstance;
  beforeEach(() => {
    CONNECTED.clear();
    fetchSpy = jest.spyOn(global, 'fetch' as any);
  });
  afterEach(() => fetchSpy.mockRestore());

  it('is registered read-only (readOnlyHint true, destructiveHint false)', () => {
    const def = mcpToolRegistry.getToolDefinitions().find((d: any) => d.name === NAME);
    expect(def?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it('tools/list hides it from a caller whose org has no StackAdapt token', async () => {
    expect((await listedFor('user-no-connection')).map((d) => d.name)).not.toContain(NAME);
  });

  it('tools/list offers it, read-only, to a caller whose org has a token', async () => {
    CONNECTED.add('user-connected');
    const def = (await listedFor('user-connected')).find((d) => d.name === NAME);
    expect(def).toBeDefined();
    expect(def.annotations.readOnlyHint).toBe(true);
  });

  it('emma_search_tools finds it only for a connected caller', async () => {
    const search = async (userId: string) => {
      const res: any = await call(userId, 'emma_search_tools', { query: 'stackadapt reporting campaign stats' });
      return JSON.parse(res.content[0].text).tools.map((t: any) => t.name);
    };
    expect(await search('user-no-connection')).not.toContain(NAME);
    CONNECTED.add('user-connected');
    expect(await search('user-connected')).toContain(NAME);
  });

  it('calling it by name without a connection returns not_connected and sends nothing to StackAdapt', async () => {
    const res: any = await call('user-no-connection', NAME, { action: 'list_advertisers' });
    expect(JSON.parse(res.content[0].text)).toMatchObject({ success: false, error_type: 'not_connected' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
