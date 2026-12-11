/**
 * ENG-3362 (ENG-2912.ad) — contract tests for the Zoma MCP scheduled-action
 * validator and cross-instance session rehydration. Pure: aws-sdk and the MCP
 * server factory are mocked; no network, DB, or ad-account calls.
 *
 * Complements (does not duplicate) scheduledActionContract.test.ts,
 * mcpSessionRehydration.test.ts, mcpSessionStore.test.ts and
 * mcp.mcpServer.sessionStore.test.ts (route-level IDOR 404s).
 */

const mockGet = jest.fn();
jest.mock('aws-sdk', () => ({
  __esModule: true,
  default: {
    config: { update: jest.fn() },
    DynamoDB: { DocumentClient: jest.fn(() => ({ get: mockGet })) },
  },
}));
jest.mock('../mcpServerCore', () => ({ createMcpServer: jest.fn() }));

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  validateScheduledAction,
  ScheduledActionToolInfo,
  ScheduledActionToolRegistry,
} from '../../scheduledActionContract';
import { DynamoMcpSessionStore, InMemoryMcpSessionStore, McpSessionRecord } from '../mcpSessionStore';
import { rehydrateAndServe } from '../mcpSessionRehydration';

// ─── Scheduled-action contract ────────────────────────────────────────────────

const tools: Record<string, ScheduledActionToolInfo> = {
  zoma_ads_report: {},
  meta_ads_read: {},
  send_email: { internalOnly: true },
};
const registry: ScheduledActionToolRegistry = { getTool: (n) => tools[n] };

describe('validateScheduledAction — structured codes (ENG-3362)', () => {
  it('accepts a valid Zoma scheduled-action payload', () => {
    const action = {
      tool: 'zoma_ads_report',
      args: { platform: 'meta', date_preset: 'last_7d', breakdown: ['campaign'] },
    };
    expect(validateScheduledAction(action, registry)).toEqual({ ok: true });
  });

  it.each([
    ['undefined action', undefined],
    ['string action', 'zoma_ads_report'],
    ['number action', 42],
    ['missing tool', { args: {} }],
    ['empty tool', { tool: '', args: {} }],
    ['whitespace tool', { tool: '   ', args: {} }],
    ['non-string tool', { tool: 7, args: {} }],
    ['missing args', { tool: 'zoma_ads_report' }],
    ['null args', { tool: 'zoma_ads_report', args: null }],
    ['string args', { tool: 'zoma_ads_report', args: 'x' }],
  ])('rejects %s with invalid_shape and a detail string', (_label, action) => {
    const r = validateScheduledAction(action, registry);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('invalid_shape');
    expect(typeof r.detail).toBe('string');
    expect(r.detail.length).toBeGreaterThan(0);
  });

  it('checks agent-execution before registry lookup (unregistered agent tool is still agent_execution_tool)', () => {
    expect(validateScheduledAction({ tool: 'emma_send_message', args: {} }, registry)).toMatchObject({
      ok: false,
      reason: 'agent_execution_tool',
    });
  });

  it('reports the tool-level gate before an identity-override arg', () => {
    expect(validateScheduledAction({ tool: 'send_email', args: { userId: 'x' } }, registry)).toMatchObject({
      ok: false,
      reason: 'internal_only_tool',
    });
  });

  it('ignores inherited identity keys (own properties only)', () => {
    const args = Object.create({ userId: 'other' });
    expect(validateScheduledAction({ tool: 'meta_ads_read', args }, registry)).toEqual({ ok: true });
  });

  it('is deterministic: identical input yields identical output', () => {
    const a = { tool: 'meta_ads_read', args: { client_id: 'org-b' } };
    expect(validateScheduledAction(a, registry)).toEqual(validateScheduledAction(a, registry));
  });

  it('converts a throwing registry into a structured invalid_shape result', () => {
    const boom: ScheduledActionToolRegistry = { getTool: () => { throw new Error('registry down'); } };
    expect(validateScheduledAction({ tool: 'meta_ads_read', args: {} }, boom)).toEqual({
      ok: false,
      reason: 'invalid_shape',
      detail: 'validation failed: registry down',
    });
  });
});

// ─── Session store: fail closed on missing/expired/mismatched records ────────

const future = () => Math.floor(Date.now() / 1000) + 3600;
const past = () => Math.floor(Date.now() / 1000) - 1;

function dynamoReturns(item: unknown) {
  mockGet.mockReturnValueOnce({ promise: () => Promise.resolve({ Item: item }) });
}

describe('DynamoMcpSessionStore.get — fails closed (ENG-3362)', () => {
  const store = new DynamoMcpSessionStore(60_000);
  beforeEach(() => mockGet.mockReset());

  it('returns a valid record unchanged', async () => {
    const rec = { sessionId: 's1', agentUserId: 'org-a-user', isInternal: false, createdAt: 'x', lastActivity: 1, ttl: future() };
    dynamoReturns(rec);
    await expect(store.get('s1')).resolves.toEqual(rec);
  });

  it('returns null when the row is missing', async () => {
    dynamoReturns(undefined);
    await expect(store.get('s1')).resolves.toBeNull();
  });

  it('returns null when the row is expired', async () => {
    dynamoReturns({ sessionId: 's1', agentUserId: 'u', isInternal: false, ttl: past() });
    await expect(store.get('s1')).resolves.toBeNull();
  });

  it('returns null when the stored sessionId does not match the requested id', async () => {
    dynamoReturns({ sessionId: 'other-session', agentUserId: 'u', isInternal: false, ttl: future() });
    await expect(store.get('s1')).resolves.toBeNull();
  });

  it.each([['empty owner', ''], ['non-string owner', 123]])('returns null for an %s', async (_l, owner) => {
    dynamoReturns({ sessionId: 's1', agentUserId: owner, isInternal: false, ttl: future() });
    await expect(store.get('s1')).resolves.toBeNull();
  });

  it('propagates a store error instead of returning a record', async () => {
    mockGet.mockReturnValueOnce({ promise: () => Promise.reject(new Error('dynamo down')) });
    await expect(store.get('s1')).rejects.toThrow('dynamo down');
  });
});

describe('InMemoryMcpSessionStore — no cross-session leakage (ENG-3362)', () => {
  it('a session id never resolves to another owner’s record', async () => {
    const store = new InMemoryMcpSessionStore(60_000);
    await store.set({ sessionId: 'a', agentUserId: 'org-a', isInternal: false });
    await store.set({ sessionId: 'b', agentUserId: 'org-b', isInternal: false });
    expect((await store.get('a'))?.agentUserId).toBe('org-a');
    expect((await store.get('b'))?.agentUserId).toBe('org-b');
    expect(await store.get('c')).toBeNull();
  });
});

// ─── rehydrateAndServe: identity comes from the stored record ────────────────

function makeRes() {
  return {
    statusCode: 0,
    headersSent: false,
    body: undefined as string | undefined,
    status(c: number) { this.statusCode = c; return this; },
    setHeader() { /* noop */ },
    end(t?: string) { this.body = t; this.headersSent = true; },
  };
}

function factory() {
  return jest.fn(() => {
    const s = new Server({ name: 't', version: '1' }, { capabilities: { tools: {} } });
    s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
    return s;
  });
}

describe('rehydrateAndServe — deterministic identity binding (ENG-3362)', () => {
  const record: McpSessionRecord = {
    sessionId: 'sid', agentUserId: 'org-a-user', isInternal: false, createdAt: 'x', lastActivity: 1, ttl: future(),
  };
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

  it('uses the record’s agentUserId/isInternal, never caller-supplied identity fields', async () => {
    const createServer = factory();
    const req = {
      headers: {},
      _agentApiUserId: 'org-b-user',
      _mcpIsInternal: true,
      _mcpAuthMethod: 'api_key',
      _mcpApiKeyId: 'key-1',
    } as any;
    await rehydrateAndServe(req, makeRes() as any, 'sid', record, body, createServer);
    expect(createServer).toHaveBeenCalledTimes(1);
    expect(createServer.mock.calls[0]).toEqual([
      expect.objectContaining({ agentUserId: 'org-a-user', isInternal: false, sessionId: 'sid', apiKeyId: 'key-1' }),
    ]);
  });

  it('produces the same response for the same record and request', async () => {
    const r1 = makeRes();
    const r2 = makeRes();
    await rehydrateAndServe({ headers: {} } as any, r1 as any, 'sid', record, body, factory());
    await rehydrateAndServe({ headers: {} } as any, r2 as any, 'sid', record, body, factory());
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(r1.statusCode);
    expect(JSON.parse(r2.body!)).toEqual(JSON.parse(r1.body!));
  });

  it('fails loud (rejects, writes nothing) when the server factory throws', async () => {
    const res = makeRes();
    const boom = jest.fn(() => { throw new Error('factory failed'); });
    await expect(
      rehydrateAndServe({ headers: {} } as any, res as any, 'sid', record, body, boom as any),
    ).rejects.toThrow('factory failed');
    expect(res.headersSent).toBe(false);
  });
});
