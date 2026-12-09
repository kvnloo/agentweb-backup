/**
 * Lemlist tools for outside agents over MCP: read only, behind the opt-in `lemlist:read` scope for aw_ keys, over the portal's own routes.
 * Adding contacts and changing a campaign are never on MCP.
 */
const mockFetch = jest.fn();
jest.mock('../mcp/server/httpClient', () => ({ mcpFetch: (...a: any[]) => mockFetch(...a) }));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn(async () => undefined) }));
jest.mock('../services/funding/runFunding', () => ({
  currentRunFunding: () => ({ source: 'test' }),
  resolveRunFunding: jest.fn(),
  withRunFunding: (_f: unknown, fn: () => unknown) => fn(),
}));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn(async () => null),
  attachPublishRevalidation: (_n: string, c: unknown) => c,
}));

import { mcpToolRegistry } from '../mcp/server/registry';
import { LEMLIST_TOOLS_NOT_ON_MCP } from '../mcp/server/lemlistTools';
import { findScopeDenial, DEFAULT_API_KEY_SCOPES } from '../mcp/server/apiKeyScopes';
import { getListedToolDefinitions } from '../mcp/server/toolDiscovery';

const KEY = { userId: 'u-1', externalMcp: true, authMethod: 'api_key', apiKeyId: 'k-1' };
const call = (name: string, args: unknown, context: any = KEY) => mcpToolRegistry.execute(name, args, context);
const parsed = (r: any) => JSON.parse(r.content[0].text);
const toolsCall = (name: string) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } });
const lookup = (name: string) => mcpToolRegistry.getTool(name);
const READ = ['list_lemlist_campaigns', 'get_lemlist_campaign_sequence', 'list_lemlist_senders', 'get_lemlist_campaign_stats', 'get_lemlist_campaign_reply_settings', 'preview_lemlist_push'];
const C = 'cam_abcd1234';

beforeEach(() => {
  mockFetch.mockReset();
  jest.spyOn(console, 'info').mockImplementation(() => {});
});

describe('Lemlist MCP tools', () => {
  it('registers the read tools only, all read-only and api-key-only under lemlist:read', () => {
    for (const n of READ) expect(lookup(n)).toMatchObject({ readOnly: true, apiKeyOnly: true, requiredScope: 'lemlist:read' });
    for (const n of LEMLIST_TOOLS_NOT_ON_MCP) expect(lookup(n)).toBeUndefined();
  });

  it('a default key is refused; a key holding lemlist:read is not; the tools are listed only for it', () => {
    for (const n of READ) {
      expect(findScopeDenial(toolsCall(n), [...DEFAULT_API_KEY_SCOPES], lookup)).not.toBeNull();
      expect(findScopeDenial(toolsCall(n), ['lemlist:read'], lookup)).toBeNull();
    }
    const names = (scopes?: string[]) => getListedToolDefinitions(scopes).map((d: any) => d.name);
    expect(names([...DEFAULT_API_KEY_SCOPES])).not.toContain('list_lemlist_campaigns');
    expect(names(['tools:read', 'lemlist:read'])).toEqual(expect.arrayContaining(READ));
  });

  it('an OAuth client is refused even with the scope', async () => {
    await expect(call('list_lemlist_campaigns', {}, { userId: 'u-1', externalMcp: true, authMethod: 'oauth' })).rejects.toThrow(/API key/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('calls the portal routes with checked arguments', async () => {
    mockFetch.mockResolvedValue({ connection: { name: 'Lemlist' }, campaigns: [{ id: C }], steps: [], mailboxes: [], teamSenders: [] });
    expect(parsed(await call('list_lemlist_campaigns', { accountId: 'lemlist-u2' }))).toEqual({ lemlistAccount: { name: 'Lemlist' }, campaigns: [{ id: C }] });
    expect(mockFetch.mock.calls[0][0]).toMatchObject({ method: 'GET', path: '/api/lemlist/campaigns', queryParams: { accountId: 'lemlist-u2' } });
    await call('get_lemlist_campaign_sequence', { campaignId: C });
    expect(mockFetch.mock.calls[1][0].path).toBe(`/api/lemlist/campaigns/${C}/sequences`);
    await call('list_lemlist_senders', { campaignId: C });
    expect(mockFetch.mock.calls[2][0]).toMatchObject({ path: '/api/lemlist/senders', queryParams: { campaignId: C } });
    await expect(call('get_lemlist_campaign_stats', { campaignId: '../../oauth' })).rejects.toThrow(/campaignId/);
  });

  it('the preview returns findings only, never a token', async () => {
    mockFetch.mockResolvedValue({ preview: { token: 'SIGNED', fingerprint: 'fp', campaign: { id: C }, list: { eligible: 3 }, canStart: true } });
    const r = parsed(await call('preview_lemlist_push', { listId: 'l1', campaignId: C }));
    expect(JSON.stringify(r)).not.toMatch(/SIGNED|fp/);
    expect(mockFetch.mock.calls[0][0]).toMatchObject({ method: 'POST', path: '/api/lemlist/push/preview', body: { listId: 'l1', campaignId: C, includeUnverified: false } });
  });

  it('names the connections to choose from', async () => {
    mockFetch.mockRejectedValue(Object.assign(new Error('Several Lemlist connections are available.'), { details: [{ accountId: 'lemlist-u2', accountName: 'Team', shared: true }] }));
    await expect(call('list_lemlist_campaigns', {})).rejects.toThrow(/lemlist-u2 \(Team\), shared by a teammate.*accountId/);
  });
});
