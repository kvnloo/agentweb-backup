/**
 * ENG-3441
 *  - effectiveApiKeyScopes: only a record with no `scopes` attribute (undefined) gets the default read+execute scopes. Any other value
 *    that is not a list grants nothing, and a call with such a key is refused exactly like a key with no scopes.
 *  - InMemoryMcpSessionStore.touch does not extend a record that is already past its ttl; the next get reads not found.
 */
import { API_KEY_SCOPE_EXECUTE, API_KEY_SCOPE_READ, DEFAULT_API_KEY_SCOPES, effectiveApiKeyScopes, findScopeDenial } from '../apiKeyScopes';
import { InMemoryMcpSessionStore } from '../mcpSessionStore';

const lookup = (name: string) => (name === 'list_things' ? { readOnly: true } : name === 'change_thing' ? { readOnly: false } : undefined);
const call = (name: string) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name } });

const MALFORMED: Array<[string, unknown]> = [
  ['null', null],
  ['a string naming a real scope', 'tools:read'],
  ['a comma-joined string', 'tools:read,tools:execute'],
  ['an empty string', ''],
  ['a number', 1],
  ['zero', 0],
  ['true', true],
  ['false', false],
  ['an empty object', {}],
  ['an object keyed like a list', { 0: 'tools:read', length: 1 }],
  ['a Set (how a DynamoDB string set can arrive)', new Set(['tools:read', 'tools:execute'])],
  ['a DynamoDB set wrapper', { wrapperName: 'Set', type: 'String', values: ['tools:read', 'tools:execute'] }],
  ['a Map', new Map([['tools:read', true]])],
  ['a function', () => ['tools:read']],
];

describe('ENG-3441 effectiveApiKeyScopes fails closed on a malformed stored grant', () => {
  it('a record with no scopes attribute still gets the default read+execute scopes', () => {
    expect(effectiveApiKeyScopes(undefined)).toEqual([API_KEY_SCOPE_READ, API_KEY_SCOPE_EXECUTE]);
    expect(effectiveApiKeyScopes(({} as { scopes?: unknown }).scopes)).toEqual([API_KEY_SCOPE_READ, API_KEY_SCOPE_EXECUTE]);
  });

  it('the defaults are handed out as a copy', () => {
    const first = effectiveApiKeyScopes(undefined);
    first.push('knowledge:write');
    expect(effectiveApiKeyScopes(undefined)).toEqual([API_KEY_SCOPE_READ, API_KEY_SCOPE_EXECUTE]);
    expect(DEFAULT_API_KEY_SCOPES).toEqual([API_KEY_SCOPE_READ, API_KEY_SCOPE_EXECUTE]);
  });

  it.each(MALFORMED)('%s grants nothing', (_label, stored) => {
    expect(effectiveApiKeyScopes(stored)).toEqual([]);
  });

  it.each(MALFORMED)('a call with scopes stored as %s is refused the same way as a key with no scopes', (_label, stored) => {
    const granted = effectiveApiKeyScopes(stored);
    for (const tool of ['list_things', 'change_thing', 'unknown_thing']) {
      const denial = findScopeDenial(call(tool), granted, lookup);
      expect(denial).not.toBeNull();
      expect(denial).toEqual(findScopeDenial(call(tool), [], lookup));
    }
  });

  it('a real list is unchanged: kept as given, non-text entries dropped, empty stays empty', () => {
    expect(effectiveApiKeyScopes([API_KEY_SCOPE_READ])).toEqual([API_KEY_SCOPE_READ]);
    expect(effectiveApiKeyScopes([API_KEY_SCOPE_READ, 7, null, API_KEY_SCOPE_EXECUTE])).toEqual([API_KEY_SCOPE_READ, API_KEY_SCOPE_EXECUTE]);
    expect(effectiveApiKeyScopes([])).toEqual([]);
    expect(findScopeDenial(call('list_things'), effectiveApiKeyScopes([API_KEY_SCOPE_READ]), lookup)).toBeNull();
    expect(findScopeDenial(call('change_thing'), effectiveApiKeyScopes(undefined), lookup)).toBeNull();
  });
});

describe('ENG-3441 InMemoryMcpSessionStore.touch does not revive an expired session', () => {
  const T0 = Date.parse('2026-12-18T00:00:00.000Z');
  const TTL_MS = 10_000;
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(T0);
  });
  afterEach(() => jest.useRealTimers());

  it('touch at the ttl second, before any get, leaves the session not found', async () => {
    const store = new InMemoryMcpSessionStore(TTL_MS);
    await store.set({ sessionId: 'a', agentUserId: 'user-1', isInternal: false });
    jest.setSystemTime(T0 + TTL_MS);
    await store.touch('a');
    expect(await store.get('a')).toBeNull();
  });

  it('touch long after expiry does not extend it, and turning the clock back does not bring it back', async () => {
    const store = new InMemoryMcpSessionStore(TTL_MS);
    await store.set({ sessionId: 'a', isInternal: false });
    jest.setSystemTime(T0 + TTL_MS * 50);
    await store.touch('a');
    await store.touch('a');
    expect(await store.get('a')).toBeNull();
    jest.setSystemTime(T0);
    expect(await store.get('a')).toBeNull();
  });

  it('touch one millisecond before expiry still extends a live session', async () => {
    const store = new InMemoryMcpSessionStore(TTL_MS);
    await store.set({ sessionId: 'a', isInternal: false });
    jest.setSystemTime(T0 + TTL_MS - 1);
    await store.touch('a');
    jest.setSystemTime(T0 + TTL_MS + 5_000);
    expect(await store.get('a')).toMatchObject({ sessionId: 'a', lastActivity: T0 + TTL_MS - 1 });
  });

  it('an expired touch on one session leaves a live neighbour alone', async () => {
    const store = new InMemoryMcpSessionStore(TTL_MS);
    await store.set({ sessionId: 'old', isInternal: false });
    jest.setSystemTime(T0 + 6_000);
    await store.set({ sessionId: 'new', isInternal: false });
    jest.setSystemTime(T0 + TTL_MS);
    await store.touch('old');
    expect(await store.get('old')).toBeNull();
    expect(await store.get('new')).toMatchObject({ sessionId: 'new', ttl: (T0 + 16_000) / 1000 });
  });

  it('touch on an absent session is still a no-op', async () => {
    const store = new InMemoryMcpSessionStore(TTL_MS);
    await expect(store.touch('ghost')).resolves.toBeUndefined();
    expect(await store.get('ghost')).toBeNull();
  });
});
