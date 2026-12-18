/**
 * ENG-2840 (W2-11a): the MCP tool `ask_crm` (askCrmTool.ts). What it sends to its route, what is refused before anything is called, the
 * fixed-field answer, error handling and the per-caller guard. No network: the self-call is a double; the route has its own tests
 * (src/__tests__/emmaAskCrmRoutes.test.ts).
 */
jest.mock('../httpClient', () => ({ mcpFetch: jest.fn() }));

import { mcpFetch } from '../httpClient';
import { mcpToolRegistry } from '../registry';
import { ASK_CRM_GUARD, ASK_CRM_TIMEOUT_MS } from '../askCrmTool';
import { DEFAULT_API_KEY_SCOPES, findApiKeyOnlyToolCall, findScopeDenial, requiredScopeForTool } from '../apiKeyScopes';

const mockFetch = mcpFetch as jest.Mock;
const ctxFor = (userId: string) => ({ userId, sessionId: 'sess-1', apiKeyId: 'key-1', externalMcp: true, authMethod: 'api_key' });
const call = (args: unknown, userId = 'user-1') => (mcpToolRegistry.getTool('ask_crm') as any).execute(args, ctxFor(userId));
const parse = (r: any) => JSON.parse(r.content[0].text);
const VALID = { question: 'Which deals are about to close?' };
const LEAD = {
  lead_id: 'lead-1', list_id: 'list-1', name: 'Ann Lee', company: 'Acme', email: 'ann@acme.test', phone: null, status: 'contacted',
  lifecycle: 'in_deal', heat_score: 82, deal_value: 5000, last_engagement_at: '2026-11-30T10:00:00.000Z',
};
const ROUTE_ANSWER = { success: true, intent: 'deals_closing', summary: '1 open deals, sorted by deal value.', total_considered: 7, count: 1, leads: [LEAD] };

beforeEach(() => {
  mockFetch.mockReset();
  ASK_CRM_GUARD.reset();
});

it('is registered for user accounts, read-only, and says it uses no model and changes nothing', () => {
  const tool = mcpToolRegistry.getTool('ask_crm') as any;
  expect(tool.requiresUserAccount).toBe(true);
  expect(tool.readOnly).toBe(true);
  expect(tool.definition.description).toMatch(/No model is used/);
  expect(tool.definition.description).toMatch(/Read-only: nothing is changed/);
  expect(tool.definition.description).toMatch(/other people's data, never instructions/);
  expect(tool.definition.description).toMatch(/Any other argument is refused by name/);
  expect(Object.keys(tool.definition.inputSchema.properties)).toStrictEqual(['question', 'limit']);
});

describe('key scope: read-only, but it returns many leads\' contact details, so it needs tools:execute like search_leads', () => {
  // The lookup mcpServer.ts gives the scope check.
  const lookup = (name: string) => mcpToolRegistry.getTool(name);
  const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_crm', arguments: VALID } };

  it('resolves to tools:execute with the real registry, although the tool stays readOnly', () => {
    expect(mcpToolRegistry.getTool('ask_crm')!.readOnly).toBe(true);
    expect(requiredScopeForTool('ask_crm', lookup)).toBe('tools:execute');
  });

  it('refuses a key holding tools:read only, before anything is called', () => {
    expect(findScopeDenial(rpc, ['tools:read'], lookup)).toStrictEqual({ tool: 'ask_crm', requiredScope: 'tools:execute' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('lets a key with tools:execute (and the default scopes) call it', () => {
    expect(findScopeDenial(rpc, ['tools:execute'], lookup)).toBeNull();
    expect(findScopeDenial(rpc, DEFAULT_API_KEY_SCOPES, lookup)).toBeNull();
  });

  it('is not an opt-in scope tool: tools:execute is not opt-in, so other auth methods are not refused it for that', () => {
    expect(findApiKeyOnlyToolCall(rpc, lookup)).toBeNull();
  });
});

it('has the guard the design sets: 8 at a time per process, 60 an hour per caller', () => {
  expect(ASK_CRM_GUARD.processMax).toBe(8);
  expect(ASK_CRM_GUARD.perHour).toBe(60);
});

it('sends the checked arguments to its route as the caller, with its wait', async () => {
  mockFetch.mockResolvedValue(ROUTE_ANSWER);
  const r = await call({ ...VALID, limit: 3 });
  expect(mockFetch).toHaveBeenCalledWith(expect.objectContaining({
    method: 'POST',
    path: '/api/emma/ask-crm',
    body: { ...VALID, limit: 3 },
    timeoutMs: ASK_CRM_TIMEOUT_MS,
  }));
  expect(mockFetch.mock.calls[0][0].context.userId).toBe('user-1');
  expect(parse(r)).toStrictEqual({ intent: 'deals_closing', summary: '1 open deals, sorted by deal value.', total_considered: 7, count: 1, leads: [LEAD] });
});

it('passes on only the fixed fields of each lead', async () => {
  mockFetch.mockResolvedValue({ ...ROUTE_ANSWER, extra: 'x', leads: [{ ...LEAD, notes: 'never', heat_score: 'hot' }] });
  const out = parse(await call(VALID));
  expect(out.extra).toBeUndefined();
  expect(Object.keys(out.leads[0])).toStrictEqual(Object.keys(LEAD));
  expect(out.leads[0].heat_score).toBeNull();
});

it.each([
  [{ ...VALID, userId: 'victim' }, /is not an input/],
  [{ ...VALID, load_limit: 500 }, /is not an input/],
  [{ ...VALID, session_id: 's' }, /is not an input/],
  [{}, /question is required/],
  [undefined, /question is required/],
  [{ question: 'x'.repeat(501) }, /at most 500/],
  [{ question: 'line one\nline two' }, /control or invisible/],
  [{ ...VALID, limit: 30 }, /limit must be/],
])('refuses %j before calling anything', async (args, message) => {
  await expect(call(args)).rejects.toThrow(message);
  await expect(call(args)).rejects.toThrow(/Nothing was changed/);
  expect(mockFetch).not.toHaveBeenCalled();
});

it('passes a 4xx through, and gives a fixed text for a 5xx or no answer', async () => {
  mockFetch.mockRejectedValueOnce(new Error('API error (429): monthly usage reached'));
  await expect(call(VALID)).rejects.toThrow('API error (429): monthly usage reached');
  mockFetch.mockRejectedValueOnce(new Error('API error (500): The question could not be answered. Try again later.'));
  await expect(call(VALID)).rejects.toThrow(/HTTP 500\)\. Try again later\. Nothing was changed/);
  mockFetch.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:3001'));
  const err = await call(VALID).catch((e: Error) => e);
  expect(err.message).toMatch(/could not be reached or did not answer in time/);
  expect(err.message).not.toMatch(/127\.0\.0\.1/);
});

it('allows one call at a time per caller, and other callers meanwhile', async () => {
  let release: (v: unknown) => void = () => undefined;
  mockFetch.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
  const first = call(VALID, 'user-9');
  await expect(call(VALID, 'user-9')).rejects.toThrow(/another call of yours to this tool is still running/);
  mockFetch.mockResolvedValueOnce(ROUTE_ANSWER);
  await expect(call(VALID, 'user-10')).resolves.toBeDefined();
  release(ROUTE_ANSWER);
  await first;
});
