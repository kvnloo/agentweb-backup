/**
 * ENG-3298 AC3: own-tenant / other-tenant isolation matrix for the AgentSuite org-bound guard.
 *
 * The guard runs in the MCP CallTool dispatcher before any tool, so it covers every read and write path the same way. The matrix drives the real
 * dispatcher (createMcpServer's CallTool handler) with a mocked tool registry, and asserts for each read and write tool that the bound org runs
 * and a control org is refused with the typed error before the tool executes.
 */

let callToolHandler: ((request: any) => Promise<any>) | null = null;

jest.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: jest.fn().mockImplementation(() => ({
    server: {
      setRequestHandler: jest.fn().mockImplementation((schema: any, handler: any) => {
        if (schema === 'CallToolRequestSchema') callToolHandler = handler;
      }),
      connect: jest.fn(),
      close: jest.fn(),
      onerror: null,
    },
  })),
}));
jest.mock('@modelcontextprotocol/sdk/server/index.js', () => ({ Server: jest.fn() }));
jest.mock('@modelcontextprotocol/sdk/types.js', () => ({
  CallToolRequestSchema: 'CallToolRequestSchema',
  ListToolsRequestSchema: 'ListToolsRequestSchema',
}));
jest.mock('../../../services/mcpUsageEventsService', () => ({
  recordMcpToolUse: jest.fn().mockResolvedValue(undefined),
  recordMcpFirstToolUse: jest.fn().mockResolvedValue(undefined),
}));

const USERS: Record<string, { userId: string; email: string; orgId?: string }> = {
  'hue-shared': { userId: 'hue-shared', email: 'hue@agentweb.pro', orgId: 'org-agentweb' },
  'u-bound': { userId: 'u-bound', email: 'owner@bound.example', orgId: 'org-bound' },
  'u-control': { userId: 'u-control', email: 'owner@control.example', orgId: 'org-control' },
  'u-orgless': { userId: 'u-orgless', email: 'solo@none.example' },
};
jest.mock('../../../services/db', () => ({
  userDb: {
    getUserById: jest.fn(async (id: string) => USERS[id] ?? null),
    getUserByEmail: jest.fn(async (email: string) => Object.values(USERS).find((u) => u.email === email) ?? null),
    getUserByIdConsistent: jest.fn(async (id: string) => USERS[id] ?? null),
  },
}));

import { mcpToolRegistry } from '../registry';
import { createMcpServer } from '../mcpServerCore';
import {
  AgentSuiteOrgBindingError,
  enforceAgentSuiteOrgBinding,
  envChannelOrgResolver,
  readAgentSuiteChannel,
} from '../agentSuiteOrgGuard';

const READ_TOOLS = ['list_leads', 'get_brand_profile', 'ads_report', 'meta_ads_read', 'read_email'];
const WRITE_TOOLS = ['manage_leads', 'manage_brand', 'meta_ads_write', 'publish_social_post', 'send_gtm_email'];

const CHANNEL = 'C-AGENTSUITE-BOUND';
const UNSCOPED_TOOL = 'tool_without_client_scope';

beforeEach(() => {
  process.env.AGENTSUITE_CHANNEL_ORG_BINDINGS = JSON.stringify({ [CHANNEL]: 'org-bound' });
  jest.spyOn(mcpToolRegistry, 'execute').mockResolvedValue({ content: [{ type: 'text', text: 'ran' }] } as any);
  // Every matrix tool declares client_id; UNSCOPED_TOOL stands for a tool that ignores it and runs as the caller.
  jest.spyOn(mcpToolRegistry, 'getTool').mockImplementation(((name: string) =>
    ({ definition: { name, inputSchema: { type: 'object', properties: name === UNSCOPED_TOOL ? { query: {} } : { client_id: {} } } } })) as any);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.AGENTSUITE_CHANNEL_ORG_BINDINGS;
});

function serverFor(agentUserId: string, agentSuiteChannelId?: string) {
  callToolHandler = null;
  createMcpServer('test', { agentUserId, authMethod: 'oauth', isInternal: false, agentSuiteChannelId });
  if (!callToolHandler) throw new Error('CallTool handler not registered');
  return callToolHandler as (r: any) => Promise<any>;
}
const call = (h: (r: any) => Promise<any>, name: string, args: Record<string, unknown> = {}) => h({ params: { name, arguments: args } });

describe('ENG-3298 isolation matrix through the MCP dispatcher', () => {
  describe.each([...READ_TOOLS.map((t) => ['read', t]), ...WRITE_TOOLS.map((t) => ['write', t])])('%s tool %s', (_kind, tool) => {
    it('bound org (caller in bound org) runs', async () => {
      const res = await call(serverFor('u-bound', CHANNEL), tool);
      expect(res.isError).toBeUndefined();
      expect(mcpToolRegistry.execute).toHaveBeenCalledTimes(1);
    });

    it('bound org via client_id (shared identity re-pointed at own account) runs', async () => {
      const res = await call(serverFor('hue-shared', CHANNEL), tool, { client_id: 'owner@bound.example' });
      expect(res.isError).toBeUndefined();
      expect(mcpToolRegistry.execute).toHaveBeenCalledTimes(1);
    });

    it('control org via client_id is refused before the tool runs', async () => {
      const res = await call(serverFor('hue-shared', CHANNEL), tool, { client_id: 'u-control' });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(/only act for its own account/);
      expect(mcpToolRegistry.execute).not.toHaveBeenCalled();
    });

    it('control org as the caller is refused before the tool runs', async () => {
      const res = await call(serverFor('u-control', CHANNEL), tool);
      expect(res.isError).toBe(true);
      expect(mcpToolRegistry.execute).not.toHaveBeenCalled();
    });

    it('no AgentSuite context behaves as today (control org runs)', async () => {
      const res = await call(serverFor('u-control'), tool, { client_id: 'u-bound' });
      expect(res.isError).toBeUndefined();
      expect(mcpToolRegistry.execute).toHaveBeenCalledTimes(1);
    });
  });
});

describe('ENG-3298 a call cannot reach another org around client_id', () => {
  it('own client_id on a tool that ignores client_id is refused: the tool would run as the shared identity', async () => {
    const res = await call(serverFor('hue-shared', CHANNEL), UNSCOPED_TOOL, { client_id: 'u-bound' });
    expect(res.isError).toBe(true);
    expect(mcpToolRegistry.execute).not.toHaveBeenCalled();
  });
  it('a caller in the bound org may use a tool that ignores client_id', async () => {
    const res = await call(serverFor('u-bound', CHANNEL), UNSCOPED_TOOL);
    expect(res.isError).toBeUndefined();
    expect(mcpToolRegistry.execute).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['client_name_or_email', 'owner@control.example'],
    ['user_id', 'u-control'],
    ['clientId', 'u-control'],
  ])('own client_id plus %s naming the control org is refused', async (key, value) => {
    const res = await call(serverFor('hue-shared', CHANNEL), 'list_leads', { client_id: 'u-bound', [key]: value });
    expect(res.isError).toBe(true);
    expect(mcpToolRegistry.execute).not.toHaveBeenCalled();
  });
  it('client_name_or_email given as a display name cannot be resolved and is refused', async () => {
    const res = await call(serverFor('u-bound', CHANNEL), 'list_leads', { client_name_or_email: 'Control Inc' });
    expect(res.isError).toBe(true);
    expect(mcpToolRegistry.execute).not.toHaveBeenCalled();
  });
  it('client_name_or_email and user_id naming the bound org run', async () => {
    const res = await call(serverFor('u-bound', CHANNEL), 'list_leads', { client_name_or_email: 'owner@bound.example', user_id: 'u-bound' });
    expect(res.isError).toBeUndefined();
    expect(mcpToolRegistry.execute).toHaveBeenCalledTimes(1);
  });
  it('a client_id that is not a string is refused, not ignored', async () => {
    const res = await call(serverFor('u-bound', CHANNEL), 'list_leads', { client_id: ['u-control'] });
    expect(res.isError).toBe(true);
    expect(mcpToolRegistry.execute).not.toHaveBeenCalled();
  });
  it('an internal caller cannot use the userId override to pick the control org', async () => {
    callToolHandler = null;
    createMcpServer('test', { agentUserId: 'u-bound', authMethod: 'api_key', isInternal: true, agentSuiteChannelId: CHANNEL });
    const res = await callToolHandler!({ params: { name: 'list_leads', arguments: { userId: 'u-control' } } });
    expect(res.isError).toBe(true);
    expect(mcpToolRegistry.execute).not.toHaveBeenCalled();
  });
});

describe('ENG-3298 guard fails closed', () => {
  const users = {
    getUserById: async (id: string) => USERS[id] ?? null,
    getUserByEmail: async (e: string) => Object.values(USERS).find((u) => u.email === e) ?? null,
  };
  const expectReason = async (p: Promise<void>, reason: string) => {
    await expect(p).rejects.toBeInstanceOf(AgentSuiteOrgBindingError);
    await expect(p).rejects.toMatchObject({ code: 'AGENTSUITE_ORG_BINDING_DENIED', reason });
  };

  it('unbound channel', () =>
    expectReason(enforceAgentSuiteOrgBinding({ channelId: 'C-OTHER', callerUserId: 'u-bound', toolArgs: {}, users }), 'unbound_channel'));
  it('malformed bindings bind nothing', async () => {
    process.env.AGENTSUITE_CHANNEL_ORG_BINDINGS = '{not json';
    await expect(envChannelOrgResolver(CHANNEL)).resolves.toBeUndefined();
  });
  it('unknown target account', () =>
    expectReason(enforceAgentSuiteOrgBinding({ channelId: CHANNEL, callerUserId: 'hue-shared', toolArgs: { clientId: 'ghost@x.example' }, toolDeclaresClientScope: true, users }), 'unknown_target'));
  it('target lookup error', () =>
    expectReason(
      enforceAgentSuiteOrgBinding({
        channelId: CHANNEL, callerUserId: 'u-bound', toolArgs: {},
        users: { getUserById: async () => { throw new Error('ddb down'); }, getUserByEmail: async () => null },
      }),
      'unknown_target',
    ));
  it('no caller and no client_id', () =>
    expectReason(enforceAgentSuiteOrgBinding({ channelId: CHANNEL, callerUserId: undefined, toolArgs: {}, users }), 'unknown_target'));
  it('target with no org', () =>
    expectReason(enforceAgentSuiteOrgBinding({ channelId: CHANNEL, callerUserId: 'u-orgless', toolArgs: {}, users }), 'target_has_no_org'));
  it('blank client_id falls back to the caller, not to "anyone"', () =>
    expectReason(enforceAgentSuiteOrgBinding({ channelId: CHANNEL, callerUserId: 'u-control', toolArgs: { client_id: '   ' }, users }), 'org_mismatch'));
  it('no channel is a no-op', async () => {
    await expect(enforceAgentSuiteOrgBinding({ channelId: undefined, callerUserId: 'u-control', toolArgs: {}, users })).resolves.toBeUndefined();
  });
  it('header normalisation', () => {
    expect(readAgentSuiteChannel(undefined)).toBeUndefined();
    expect(readAgentSuiteChannel('  ')).toBeUndefined();
    expect(readAgentSuiteChannel(['C1'])).toBeUndefined();
    expect(readAgentSuiteChannel(' C1 ')).toBe('C1');
  });
});
