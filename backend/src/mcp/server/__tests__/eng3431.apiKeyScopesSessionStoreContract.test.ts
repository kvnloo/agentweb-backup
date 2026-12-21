/**
 * ENG-3431 (child of ENG-2912): contract for API-key scope enforcement (apiKeyScopes.ts) and the MCP
 * session store (mcpSessionStore.ts). Adds the cases the two existing suites next to this file do not
 * cover:
 *  1. Scope checks fail closed on a missing, empty or malformed grant, and admit a call only when the
 *     scope the tool needs is held (opt-in scopes and narrow scopes included).
 *  2. The session store creates, finds, refreshes, expires and evicts on a fixed clock, and one
 *     session never changes another.
 *  3. An unknown, expired or wrongly-owned session id reads as "not found" instead of throwing.
 *  4. Everything is offline: the clock is faked and aws-sdk is mocked.
 */

const mockPut = jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) });
const mockGet = jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) });
const mockUpdate = jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) });
const mockDelete = jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) });
const mockTransactWrite = jest.fn().mockReturnValue({ promise: jest.fn().mockResolvedValue({}) });

jest.mock('aws-sdk', () => ({
  __esModule: true,
  default: {
    config: { update: jest.fn() },
    DynamoDB: {
      DocumentClient: jest.fn(() => ({
        put: mockPut,
        get: mockGet,
        update: mockUpdate,
        delete: mockDelete,
        transactWrite: mockTransactWrite,
      })),
    },
  },
}));

import {
  API_KEY_SCOPE_EMAIL_READ,
  API_KEY_SCOPE_EXECUTE,
  API_KEY_SCOPE_KNOWLEDGE_DELETE,
  API_KEY_SCOPE_KNOWLEDGE_WRITE,
  API_KEY_SCOPE_READ,
  ApiKeyScopeConflictError,
  DEFAULT_API_KEY_SCOPES,
  effectiveApiKeyScopes,
  findApiKeyOnlyToolCall,
  findApiKeyOnlyToolCallForNonKey,
  findScopeDenial,
  knowledgeScopeConflict,
  requiredScopeForTool,
} from '../apiKeyScopes';
import { DynamoMcpSessionStore, InMemoryMcpSessionStore } from '../mcpSessionStore';

type Tool = { readOnly?: boolean; requiredScope?: string; apiKeyOnly?: boolean; narrowScope?: string | readonly string[] };
const TOOLS: Record<string, Tool> = {
  list_things: { readOnly: true },
  change_thing: { readOnly: false },
  unmarked_thing: {},
  read_email: { readOnly: true, requiredScope: API_KEY_SCOPE_EMAIL_READ },
  key_only_thing: { readOnly: true, apiKeyOnly: true },
  create_kb_file: { readOnly: false, narrowScope: API_KEY_SCOPE_KNOWLEDGE_WRITE },
  list_kbs: { readOnly: true, narrowScope: [API_KEY_SCOPE_KNOWLEDGE_WRITE, API_KEY_SCOPE_KNOWLEDGE_DELETE] },
  delete_kb_file: { readOnly: false, narrowScope: API_KEY_SCOPE_KNOWLEDGE_DELETE },
};
const lookup = (name: string): Tool | undefined => (Object.prototype.hasOwnProperty.call(TOOLS, name) ? TOOLS[name] : undefined);
const call = (name: unknown) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name } });

describe('ENG-3431 scopes a key effectively holds', () => {
  it('drops entries that are not text, so a malformed entry grants nothing', () => {
    expect(effectiveApiKeyScopes([1, null, API_KEY_SCOPE_READ, {}, ['tools:execute'], undefined])).toEqual([API_KEY_SCOPE_READ]);
  });

  it('keeps an empty list empty instead of falling back to the defaults', () => {
    expect(effectiveApiKeyScopes([])).toEqual([]);
  });

  it('hands out a copy of the defaults, so a caller cannot widen them for the next key', () => {
    const scopes = effectiveApiKeyScopes(undefined);
    scopes.push(API_KEY_SCOPE_EMAIL_READ);
    expect(DEFAULT_API_KEY_SCOPES).toEqual([API_KEY_SCOPE_READ, API_KEY_SCOPE_EXECUTE]);
    expect(effectiveApiKeyScopes(undefined)).toEqual([API_KEY_SCOPE_READ, API_KEY_SCOPE_EXECUTE]);
  });
});

describe('ENG-3431 the scope a tool needs', () => {
  it('is read only for a tool declared read-only, and execute for everything else', () => {
    expect(requiredScopeForTool('list_things', lookup)).toBe(API_KEY_SCOPE_READ);
    expect(requiredScopeForTool('change_thing', lookup)).toBe(API_KEY_SCOPE_EXECUTE);
    expect(requiredScopeForTool('unmarked_thing', lookup)).toBe(API_KEY_SCOPE_EXECUTE);
    expect(requiredScopeForTool('no_such_tool', lookup)).toBe(API_KEY_SCOPE_EXECUTE);
  });

  it('is the declared opt-in scope when a tool has one, even if the tool is read-only', () => {
    expect(requiredScopeForTool('read_email', lookup)).toBe(API_KEY_SCOPE_EMAIL_READ);
  });
});

describe('ENG-3431 scope checks fail closed', () => {
  it('refuses when the grant is empty', () => {
    expect(findScopeDenial(call('list_things'), [], lookup)).toEqual({ tool: 'list_things', requiredScope: API_KEY_SCOPE_READ });
  });

  it.each([['TOOLS:EXECUTE'], [' tools:execute'], ['tools:execute '], ['tools'], ['*'], ['']])(
    'refuses a grant of %p: a scope matches exactly or not at all',
    (scope) => {
      expect(findScopeDenial(call('change_thing'), [scope], lookup)).toEqual({ tool: 'change_thing', requiredScope: API_KEY_SCOPE_EXECUTE });
      expect(findScopeDenial(call('list_things'), [scope], lookup)).toEqual({ tool: 'list_things', requiredScope: API_KEY_SCOPE_READ });
    },
  );

  it('does not let tools:execute stand in for an opt-in scope', () => {
    expect(findScopeDenial(call('read_email'), [API_KEY_SCOPE_READ, API_KEY_SCOPE_EXECUTE], lookup)).toEqual({
      tool: 'read_email',
      requiredScope: API_KEY_SCOPE_EMAIL_READ,
    });
  });

  it('does not let an opt-in scope stand in for read or execute', () => {
    expect(findScopeDenial(call('read_email'), [API_KEY_SCOPE_EMAIL_READ], lookup)).toBeNull();
    expect(findScopeDenial(call('list_things'), [API_KEY_SCOPE_EMAIL_READ], lookup)).toEqual({ tool: 'list_things', requiredScope: API_KEY_SCOPE_READ });
    expect(findScopeDenial(call('change_thing'), [API_KEY_SCOPE_EMAIL_READ], lookup)).toEqual({ tool: 'change_thing', requiredScope: API_KEY_SCOPE_EXECUTE });
  });

  it('admits a narrow-scope key to exactly the tools that name its scope', () => {
    const writeOnly = [API_KEY_SCOPE_KNOWLEDGE_WRITE];
    expect(findScopeDenial(call('create_kb_file'), writeOnly, lookup)).toBeNull();
    expect(findScopeDenial(call('list_kbs'), writeOnly, lookup)).toBeNull();
    expect(findScopeDenial(call('delete_kb_file'), writeOnly, lookup)).toEqual({ tool: 'delete_kb_file', requiredScope: API_KEY_SCOPE_EXECUTE });
    expect(findScopeDenial(call('change_thing'), writeOnly, lookup)).toEqual({ tool: 'change_thing', requiredScope: API_KEY_SCOPE_EXECUTE });
    expect(findScopeDenial(call('delete_kb_file'), [API_KEY_SCOPE_KNOWLEDGE_DELETE], lookup)).toBeNull();
  });

  it('reports the first refused call of a batch even when allowed calls surround it', () => {
    const batch = [call('list_things'), call('change_thing'), call('list_things')];
    expect(findScopeDenial(batch, [API_KEY_SCOPE_READ], lookup)).toEqual({ tool: 'change_thing', requiredScope: API_KEY_SCOPE_EXECUTE });
    expect(findScopeDenial(batch, [API_KEY_SCOPE_EXECUTE], lookup)).toBeNull();
  });

  it.each([[null], [undefined], ['tools/call'], [42], [[]], [[null, 'x', 7]], [{}], [{ method: 'tools/list' }]])(
    'has nothing to refuse, and does not throw, for a body of %p',
    (body) => {
      expect(findScopeDenial(body, [], lookup)).toBeNull();
      expect(findApiKeyOnlyToolCall(body, lookup)).toBeNull();
      expect(findApiKeyOnlyToolCallForNonKey(body, lookup)).toBeNull();
    },
  );

  it('treats a tools/call with no params as an unknown tool, which needs execute', () => {
    expect(findScopeDenial({ method: 'tools/call' }, [API_KEY_SCOPE_READ], lookup)).toEqual({ tool: '', requiredScope: API_KEY_SCOPE_EXECUTE });
  });
});

describe('ENG-3431 callers that are not an API key', () => {
  it('are refused a tool gated on an opt-in scope, and nothing else by that check', () => {
    expect(findApiKeyOnlyToolCall(call('read_email'), lookup)).toEqual({ tool: 'read_email', requiredScope: API_KEY_SCOPE_EMAIL_READ });
    expect(findApiKeyOnlyToolCall([call('list_things'), call('change_thing'), call('no_such_tool')], lookup)).toBeNull();
  });

  it('are refused an apiKeyOnly tool, found anywhere in a batch', () => {
    expect(findApiKeyOnlyToolCallForNonKey([call('list_things'), call('key_only_thing')], lookup)).toEqual({ tool: 'key_only_thing', requiredScope: '' });
    expect(findApiKeyOnlyToolCallForNonKey(call('read_email'), lookup)).toBeNull();
  });
});

describe('ENG-3431 knowledge scopes may not be combined with wider ones', () => {
  it('allows a set with no knowledge scope, and a knowledge scope with tools:read only', () => {
    expect(knowledgeScopeConflict(undefined)).toBeNull();
    expect(knowledgeScopeConflict([])).toBeNull();
    expect(knowledgeScopeConflict([API_KEY_SCOPE_READ, API_KEY_SCOPE_EXECUTE, API_KEY_SCOPE_EMAIL_READ])).toBeNull();
    expect(knowledgeScopeConflict([API_KEY_SCOPE_KNOWLEDGE_WRITE, API_KEY_SCOPE_KNOWLEDGE_DELETE, API_KEY_SCOPE_READ])).toBeNull();
  });

  it('names the scope that conflicts, including an empty one', () => {
    expect(knowledgeScopeConflict([API_KEY_SCOPE_KNOWLEDGE_WRITE, API_KEY_SCOPE_EXECUTE])).toBe(API_KEY_SCOPE_EXECUTE);
    expect(knowledgeScopeConflict([API_KEY_SCOPE_EMAIL_READ, API_KEY_SCOPE_KNOWLEDGE_DELETE])).toBe(API_KEY_SCOPE_EMAIL_READ);
    expect(knowledgeScopeConflict([API_KEY_SCOPE_KNOWLEDGE_DELETE, ''])).toBe('');
  });

  it('raises an error that carries the conflicting scope', () => {
    const err = new ApiKeyScopeConflictError(API_KEY_SCOPE_EXECUTE);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('ApiKeyScopeConflictError');
    expect(err.scope).toBe(API_KEY_SCOPE_EXECUTE);
  });
});

const T0 = Date.parse('2026-12-18T00:00:00.000Z');
const TTL_MS = 10_000;

describe('ENG-3431 in-memory session store on a fixed clock', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(T0);
  });
  afterEach(() => jest.useRealTimers());

  it('stamps a new session from the clock', async () => {
    const store = new InMemoryMcpSessionStore(TTL_MS);
    await store.set({ sessionId: 'a', agentUserId: 'user-1', isInternal: false });
    expect(await store.get('a')).toEqual({
      sessionId: 'a',
      agentUserId: 'user-1',
      isInternal: false,
      createdAt: '2026-12-18T00:00:00.000Z',
      lastActivity: T0,
      ttl: (T0 + TTL_MS) / 1000,
    });
  });

  it('is live until the ttl second and gone from that second on', async () => {
    const store = new InMemoryMcpSessionStore(TTL_MS);
    await store.set({ sessionId: 'a', isInternal: false });
    jest.setSystemTime(T0 + TTL_MS - 1);
    expect(await store.get('a')).not.toBeNull();
    jest.setSystemTime(T0 + TTL_MS);
    expect(await store.get('a')).toBeNull();
    // Evicted, not just hidden: turning the clock back does not bring it back.
    jest.setSystemTime(T0);
    expect(await store.get('a')).toBeNull();
  });

  it('touch moves the expiry forward from the moment of the touch', async () => {
    const store = new InMemoryMcpSessionStore(TTL_MS);
    await store.set({ sessionId: 'a', isInternal: false });
    jest.setSystemTime(T0 + 6_000);
    await store.touch('a');
    jest.setSystemTime(T0 + 15_000);
    expect(await store.get('a')).toMatchObject({ lastActivity: T0 + 6_000, ttl: (T0 + 16_000) / 1000, createdAt: '2026-12-18T00:00:00.000Z' });
    jest.setSystemTime(T0 + 16_000);
    expect(await store.get('a')).toBeNull();
  });

  it('touching one session does not extend another', async () => {
    const store = new InMemoryMcpSessionStore(TTL_MS);
    await store.set({ sessionId: 'a', agentUserId: 'user-1', isInternal: false });
    await store.set({ sessionId: 'b', agentUserId: 'user-2', isInternal: true });
    jest.setSystemTime(T0 + 6_000);
    await store.touch('a');
    jest.setSystemTime(T0 + TTL_MS);
    expect(await store.get('b')).toBeNull();
    expect(await store.get('a')).toMatchObject({ sessionId: 'a', agentUserId: 'user-1', isInternal: false });
  });

  it('setting an id again replaces the whole record and carries nothing over', async () => {
    const store = new InMemoryMcpSessionStore(TTL_MS);
    await store.set({ sessionId: 'a', agentUserId: 'user-1', isInternal: true });
    jest.setSystemTime(T0 + 3_000);
    await store.set({ sessionId: 'a', isInternal: false });
    const record = await store.get('a');
    expect(record).toMatchObject({ sessionId: 'a', isInternal: false, lastActivity: T0 + 3_000 });
    expect(record?.agentUserId).toBeUndefined();
  });

  it('deleting one session leaves the others, and an id can be used again afterwards', async () => {
    const store = new InMemoryMcpSessionStore(TTL_MS);
    await store.set({ sessionId: 'a', agentUserId: 'user-1', isInternal: false });
    await store.set({ sessionId: 'b', agentUserId: 'user-2', isInternal: false });
    await store.delete('a');
    expect(await store.get('a')).toBeNull();
    expect(await store.get('b')).toMatchObject({ agentUserId: 'user-2' });
    await store.set({ sessionId: 'a', agentUserId: 'user-3', isInternal: false });
    expect(await store.get('a')).toMatchObject({ agentUserId: 'user-3' });
  });

  it('two stores share nothing', async () => {
    const one = new InMemoryMcpSessionStore(TTL_MS);
    const two = new InMemoryMcpSessionStore(TTL_MS);
    await one.set({ sessionId: 'a', agentUserId: 'user-1', isInternal: false });
    expect(await two.get('a')).toBeNull();
  });

  it.each([['never-created'], [''], ['__proto__'], ['constructor']])('an unknown id %p is not found, and touch and delete on it do nothing', async (id) => {
    const store = new InMemoryMcpSessionStore(TTL_MS);
    await expect(store.get(id)).resolves.toBeNull();
    await expect(store.touch(id)).resolves.toBeUndefined();
    await expect(store.delete(id)).resolves.toBeUndefined();
    await expect(store.get(id)).resolves.toBeNull();
  });
});

describe('ENG-3431 DynamoDB session store reads a wrong row as not found (aws-sdk mocked)', () => {
  const liveTtl = Math.floor(T0 / 1000) + 3_600;
  const row = (item: Record<string, unknown> | undefined) => mockGet.mockReturnValueOnce({ promise: async () => ({ Item: item }) });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.setSystemTime(T0);
  });
  afterEach(() => jest.useRealTimers());

  it('returns a live row whose id and owner are well formed', async () => {
    row({ sessionId: 's1', agentUserId: 'user-1', isInternal: false, ttl: liveTtl });
    await expect(new DynamoMcpSessionStore(TTL_MS).get('s1')).resolves.toMatchObject({ sessionId: 's1', agentUserId: 'user-1' });
  });

  it.each([
    ['a row stored under another session id', { sessionId: 'other', agentUserId: 'user-1', isInternal: false, ttl: liveTtl }],
    ['a row with an empty owner', { sessionId: 's1', agentUserId: '', isInternal: false, ttl: liveTtl }],
    ['a row whose owner is not text', { sessionId: 's1', agentUserId: 42, isInternal: false, ttl: liveTtl }],
    ['a row whose owner is null', { sessionId: 's1', agentUserId: null, isInternal: false, ttl: liveTtl }],
    ['a row that expires this second', { sessionId: 's1', agentUserId: 'user-1', isInternal: false, ttl: Math.floor(T0 / 1000) }],
    ['no row', undefined],
  ])('get is null for %s', async (_label, item) => {
    row(item);
    await expect(new DynamoMcpSessionStore(TTL_MS).get('s1')).resolves.toBeNull();
    expect(mockGet).toHaveBeenCalledWith({ TableName: expect.stringMatching(/AW-MCPSessions$/), Key: { sessionId: 's1' } });
    expect(mockPut).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockTransactWrite).not.toHaveBeenCalled();
  });

  it('touch on an id with no row writes nothing', async () => {
    row(undefined);
    await expect(new DynamoMcpSessionStore(TTL_MS).touch('gone')).resolves.toBeUndefined();
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockTransactWrite).not.toHaveBeenCalled();
  });

  it('touch refuses to refresh a row stored under another session id, and writes nothing', async () => {
    row({ sessionId: 'other', agentUserId: 'user-1', isInternal: false, ttl: liveTtl });
    await expect(new DynamoMcpSessionStore(TTL_MS).touch('s1')).rejects.toThrow('Invalid MCP session owner');
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockTransactWrite).not.toHaveBeenCalled();
  });

  it('touch refreshes only the row of the owner it just read', async () => {
    row({ sessionId: 's1', agentUserId: 'user-1', isInternal: false, ttl: liveTtl });
    await new DynamoMcpSessionStore(TTL_MS).touch('s1');
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    const args = mockUpdate.mock.calls[0][0];
    expect(args.Key).toEqual({ sessionId: 's1' });
    expect(args.ConditionExpression).toBe('attribute_exists(sessionId) AND agentUserId = :owner');
    expect(args.ExpressionAttributeValues).toEqual({ ':owner': 'user-1', ':la': T0, ':ttl': (T0 + TTL_MS) / 1000 });
  });
});
