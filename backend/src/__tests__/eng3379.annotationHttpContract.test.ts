jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() } }));
import { mcpFetch } from '../mcp/server/httpClient';
import { SelfCallTimeoutError } from '../mcp/server/selfCallTimeoutError';
import { classifyMcpTool, MCP_TOOL_SIDE_EFFECTS, UnclassifiedMcpToolError } from '../mcp/server/toolAnnotationPolicy';
import { getToolkitToolAnnotations } from '../mcp/toolkitToolAnnotations';
import { userDb } from '../services/db';

// No HTTP listener or live self-call: every transport outcome is injected.
let transport: jest.SpyInstance;
const context = { overrideToken: 'client-scoped-token', sessionId: 'scheduled-session' };
const response = (status: number, data: unknown, type = 'application/json') => ({ ok: status < 400, status, headers: { get: () => type }, json: async () => data, text: async () => String(data) });
beforeEach(() => {
  jest.clearAllMocks();
  transport = jest.spyOn(globalThis, 'fetch');
});
afterEach(() => { transport.mockRestore(); jest.useRealTimers(); jest.restoreAllMocks(); });

describe('ENG-3379 annotation policy', () => {
  it('maps Zoma read annotations to safe hints and unknown/write tools to conservative hints', () => {
    // Connected-account-only reads/deletes are closed world; future/unlisted tools are not.
    expect(getToolkitToolAnnotations('meta_ads_read')).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(getToolkitToolAnnotations('meta_ads_delete')).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
    for (const name of ['meta_ads_write', 'unknown_future_tool']) {
      expect(getToolkitToolAnnotations(name)).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
    }
  });
  it.each(['missing_tool', '', '__proto__', 'constructor', 'toString'])('fails closed for unlisted/inherited entry %p', (name) => {
    expect(() => classifyMcpTool(name)).toThrow(UnclassifiedMcpToolError);
  });
  it.each([['emma_search_tools', 'read'], ['read_email', 'read'], ['execute_task', 'write'], ['delete_memory', 'write']])('classifies %s as %s', (name, classification) => {
    expect(classifyMcpTool(name)).toBe(classification);
  });
  it('does not expose a mutable annotation inventory', () => {
    expect(Object.isFrozen(MCP_TOOL_SIDE_EFFECTS)).toBe(true);
    expect(new Set(Object.values(MCP_TOOL_SIDE_EFFECTS))).toEqual(new Set(['read', 'write']));
  });
});

describe('ENG-3379 authenticated self-call boundary', () => {
  it('preserves delegated auth, scheduled identity, encoded query values and JSON body', async () => {
    transport.mockResolvedValue(response(200, { accepted: true }));
    await expect(mcpFetch({ method: 'POST', path: '/api/test', context, body: { value: 'x' }, queryParams: { q: 'a&b', empty: '' } })).resolves.toEqual({ accepted: true });
    const [url, options] = transport.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/test\?q=a%26b$/);
    expect(options).toMatchObject({ method: 'POST', body: '{"value":"x"}', headers: { Authorization: 'Bearer client-scoped-token', 'Content-Type': 'application/json', 'X-AgentWeb-Channel': 'agent' } });
    expect(Object.values(options.headers)).toContain('scheduled-session');
    expect(options.signal.aborted).toBe(false);
    expect(userDb.getUserById).not.toHaveBeenCalled();
  });
  it.each([400, 401, 403, 404, 429, 500, 503])('preserves structured refusal on HTTP %s without retrying', async (status) => {
    transport.mockResolvedValue(response(status, { message: 'Refused', error: 'denied', details: { key: 'required' } }));
    await expect(mcpFetch({ method: 'GET', path: '/api/test', context })).rejects.toMatchObject({ message: `API error (${status}): Refused`, code: 'denied', details: { key: 'required' } });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('handles a non-JSON upstream refusal', async () => {
    transport.mockResolvedValue(response(502, 'unavailable', 'text/plain'));
    await expect(mcpFetch({ method: 'POST', path: '/api/test', context })).rejects.toThrow('API error (502): unavailable');
  });
  it.each(['POST', 'PATCH', 'DELETE'] as const)('never replays ambiguous %s network failures', async (method) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    transport.mockRejectedValue(new TypeError('fetch failed'));
    await expect(mcpFetch({ method, path: '/api/test', context })).rejects.toThrow('failed after 1 attempt(s)');
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it('retries transient GET failures twice and returns the third response', async () => {
    jest.useFakeTimers();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    transport.mockRejectedValueOnce(new TypeError('fetch failed')).mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValue(response(200, { ok: true }));
    const result = mcpFetch({ method: 'GET', path: '/api/test', context });
    const assertion = expect(result).resolves.toEqual({ ok: true });
    await jest.advanceTimersByTimeAsync(600);
    await assertion;
    expect(transport).toHaveBeenCalledTimes(3);
    expect(jest.getTimerCount()).toBe(0);
  });
  it('classifies timeout as outcome-unknown rather than retrying a write', async () => {
    jest.useFakeTimers();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    transport.mockImplementation((_url, options) => new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')))));
    const assertion = expect(mcpFetch({ method: 'POST', path: '/api/test', context, timeoutMs: 20 })).rejects.toBeInstanceOf(SelfCallTimeoutError);
    await jest.advanceTimersByTimeAsync(20);
    await assertion;
    expect(transport).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });
  it('refuses path steering before lookup or transport', async () => {
    await expect(mcpFetch({ method: 'GET', path: '/api/tasks/../admin', context })).rejects.toThrow('Nothing was sent');
    expect(transport).not.toHaveBeenCalled();
    expect(userDb.getUserById).not.toHaveBeenCalled();
  });
});
