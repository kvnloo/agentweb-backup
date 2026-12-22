// Mock the catalogue/connection boundaries, not the filtering, ranking or MCP serializer.
jest.mock('../registry', () => ({ mcpToolRegistry: {
  getToolDefinitions: jest.fn(), getTool: jest.fn(), register: jest.fn(),
} }));
jest.mock('../workflowTools', () => ({ WORKFLOW_TOOL_NAMES: ['emma_run_marketing_task'] }));
jest.mock('../landingWorkflowTools', () => ({ LANDING_WORKFLOW_TOOL_NAMES: ['emma_create_landing_page'] }));
jest.mock('../publishWorkflowTools', () => ({ PUBLISH_WORKFLOW_TOOL_NAMES: ['emma_publish_social_post'] }));
jest.mock('../../../services/stackadapt/stackadaptConnection', () => ({ hasStackAdaptConnection: jest.fn() }));

import { mcpToolRegistry } from '../registry';
import { hasStackAdaptConnection } from '../../../services/stackadapt/stackadaptConnection';
import { connectedToolNamesFor, getListedToolDefinitions, searchTools, SEARCH_TOOL_NAME } from '../toolDiscovery';

const registry = jest.mocked(mcpToolRegistry);
const connection = jest.mocked(hasStackAdaptConnection);
// Capture registration before clearMocks clears call history; exercise the real handler below.
const searchHandler = registry.register.mock.calls.find(([handler]) => handler.name === SEARCH_TOOL_NAME)![0];
const definition = (name: string, description = '') => ({
  name, description,
  inputSchema: { type: 'object', properties: { account: { type: 'string' } }, required: ['account'] },
  annotations: { readOnlyHint: true },
});
const names = (items: ReturnType<typeof searchTools>) => items.map(item => item.name);
const externalKey = (apiKeyScopes: string[]) => ({ externalMcp: true, authMethod: 'api_key', apiKeyScopes });

beforeEach(() => {
  registry.getToolDefinitions.mockReturnValue([]);
  registry.getTool.mockReturnValue(undefined);
  connection.mockReset().mockResolvedValue(false);
});

describe('ENG-3374 deterministic discovery contract', () => {
  it('ranks name matches above description-only matches and preserves registry order for ties', () => {
    const catalogue = [
      definition('inspect_account', 'campaign reports'),
      definition('campaign_zeta', 'metrics'),
      definition('campaign_alpha', 'metrics'),
      definition('campaign_report', 'campaign reports'),
      definition('unrelated', 'calendar'),
    ];
    registry.getToolDefinitions.mockReturnValue(catalogue);
    const expected = [catalogue[3], catalogue[1], catalogue[2], catalogue[0]];
    expect(searchTools('CAMPAIGN')).toEqual(expected);
    expect(searchTools('campaign')).toEqual(expected);
    expect(catalogue.map(item => item.name)).toEqual(['inspect_account', 'campaign_zeta', 'campaign_alpha', 'campaign_report', 'unrelated']);
    expect(searchTools('campaign')[0]).toBe(catalogue[3]);
  });

  it('normalizes punctuation/case and matches partial name tokens without fuzzy description hits', () => {
    const catalogue = [definition('google_ads_keywords'), definition('inspect_account', 'google ads keywords'), definition('other', 'keywording')];
    registry.getToolDefinitions.mockReturnValue(catalogue);
    expect(searchTools(' GOOGLE-ADS, key! ')).toEqual(catalogue.slice(0, 2));
    expect(searchTools('keywords')).toEqual(catalogue.slice(0, 2));
  });

  it.each(['', ' \n\t ', '---?!', 'a I 7', 'no_such_capability'])('returns no matches for %p', (query) => {
    registry.getToolDefinitions.mockReturnValue([definition('campaign_report', 'advertising metrics')]);
    expect(searchTools(query)).toEqual([]);
  });

  it('handles an empty catalogue and an absent description', () => {
    expect(searchTools('report')).toEqual([]);
    const withoutDescription = { name: 'campaign_report', inputSchema: { type: 'object' } };
    registry.getToolDefinitions.mockReturnValue([withoutDescription]);
    expect(searchTools('report')).toEqual([withoutDescription]);
    expect(searchTools('undefined')).toEqual([]);
  });

  it('excludes default-listed tools even when their descriptions would outrank granular matches', () => {
    const listed = ['emma_run_marketing_task', 'emma_create_landing_page', 'emma_publish_social_post', 'emma_create_session', 'emma_review_site', SEARCH_TOOL_NAME];
    const granular = definition('campaign_report');
    registry.getToolDefinitions.mockReturnValue([...listed.map(name => definition(name, 'campaign')), granular]);
    expect(searchTools('campaign')).toEqual([granular]);
  });

  it.each([[undefined, 8], [1, 1], [3, 3], [0, 1], [-1, 1], [20, 20], [100, 20]])
  ('bounds the result count for limit %p to %p', (limit, count) => {
    const catalogue = Array.from({ length: 25 }, (_, i) => definition(`campaign_${i}`));
    registry.getToolDefinitions.mockReturnValue(catalogue);
    expect(searchTools('campaign', limit)).toEqual(catalogue.slice(0, count));
  });

  it('lists only registered defaults/scoped/connected tools in registry order, without duplicates', () => {
    const catalogue = ['read_email', 'campaign_report', 'emma_create_session', 'call_stackadapt_reporting_api', 'list_connected_accounts', SEARCH_TOOL_NAME].map(name => definition(name));
    registry.getToolDefinitions.mockReturnValue(catalogue);
    expect(names(getListedToolDefinitions())).toEqual(['emma_create_session', SEARCH_TOOL_NAME]);
    expect(names(getListedToolDefinitions(['unknown:scope']))).toEqual(['emma_create_session', SEARCH_TOOL_NAME]);
    expect(getListedToolDefinitions(['email:read', 'email:read'], new Set(['call_stackadapt_reporting_api', 'campaign_report'])))
      .toEqual([catalogue[0], catalogue[2], catalogue[3], catalogue[4], catalogue[5]]);
  });

  it.each([
    { externalMcp: true, authMethod: 'oauth', apiKeyScopes: ['smartlead:read'] },
    { externalMcp: true, authMethod: 'anonymous' },
    externalKey([]), externalKey(['smartlead:control']),
  ])('withholds API-key-only metadata from an ineligible caller: %p', (caller) => {
    const gated = definition('list_smartlead_campaigns');
    registry.getToolDefinitions.mockReturnValue([gated]);
    registry.getTool.mockReturnValue({ name: gated.name, definition: gated, execute: jest.fn(), apiKeyOnly: true, requiredScope: 'smartlead:read' });
    expect(searchTools('smartlead', 8, caller)).toEqual([]);
  });

  it('offers scoped metadata to an eligible key or in-process caller; missing requiredScope fails closed externally', () => {
    const gated = definition('list_smartlead_campaigns');
    registry.getToolDefinitions.mockReturnValue([gated]);
    registry.getTool.mockReturnValue({ name: gated.name, definition: gated, execute: jest.fn(), apiKeyOnly: true, requiredScope: 'smartlead:read' });
    expect(searchTools('smartlead', 8, externalKey(['smartlead:read']))).toEqual([gated]);
    expect(searchTools('smartlead')).toEqual([gated]);
    registry.getTool.mockReturnValue({ name: gated.name, definition: gated, execute: jest.fn(), apiKeyOnly: true });
    expect(searchTools('smartlead', 8, externalKey(['smartlead:read']))).toEqual([]);
  });
});

describe('ENG-3374 mocked connection and registered handler boundaries', () => {
  it.each([undefined, null, '', 12, {}, []])('invalid identity %p never reaches the connection service', async (userId) => {
    expect(await connectedToolNamesFor(userId)).toEqual(new Set());
    expect(connection).not.toHaveBeenCalled();
  });

  it('keeps connection-gated metadata hidden from both list and search after a lookup failure', async () => {
    connection.mockRejectedValue(new Error('fixture connection failure'));
    const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      registry.getToolDefinitions.mockReturnValue([definition('call_stackadapt_reporting_api')]);
      const connectedTools = await connectedToolNamesFor('fixture-user');
      expect(connectedTools.size).toBe(0);
      expect(connection).toHaveBeenCalledWith('fixture-user');
      expect(getListedToolDefinitions(undefined, connectedTools)).toEqual([]);
      expect(searchTools('stackadapt', 8, { connectedTools })).toEqual([]);
      expect(warning).toHaveBeenCalledTimes(1);
    } finally { warning.mockRestore(); }
  });

  it('reflects connection changes per caller without caching an earlier grant', async () => {
    const tool = definition('call_stackadapt_reporting_api');
    registry.getToolDefinitions.mockReturnValue([tool]);
    connection.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const connectedTools = await connectedToolNamesFor('connected-user');
    expect(getListedToolDefinitions(undefined, connectedTools)).toEqual([tool]);
    expect(searchTools('stackadapt', 8, { connectedTools })).toEqual([tool]);
    expect(searchTools('stackadapt')).toEqual([]);
    expect(await connectedToolNamesFor('other-user')).toEqual(new Set());
    expect(connection.mock.calls).toEqual([['connected-user'], ['other-user']]);
  });

  it('returns full matching schema in a real MCP text envelope without exposing extra registry metadata', async () => {
    const tool = definition('campaign_report', 'Campaign metrics');
    registry.getToolDefinitions.mockReturnValue([tool]);
    const result = await searchHandler.execute({ query: 'campaign', limit: 1 });
    expect(result.content).toEqual([{ type: 'text', text: expect.any(String) }]);
    expect(JSON.parse(result.content[0].text)).toEqual({
      query: 'campaign', count: 1,
      tools: [{ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }],
      hint: expect.any(String),
    });
    expect(connection).not.toHaveBeenCalled();
  });

  it.each([undefined, null, {}, { query: '' }, { query: 'unknown' }])
  ('returns an empty MCP result for missing/empty/unknown handler args: %p', async (args) => {
    registry.getToolDefinitions.mockReturnValue([definition('campaign_report')]);
    const result = JSON.parse((await searchHandler.execute(args)).content[0].text);
    expect(result).toMatchObject({ count: 0, tools: [], hint: expect.any(String) });
  });

  it('uses the current caller lookup rather than trusting a supplied connection grant', async () => {
    registry.getToolDefinitions.mockReturnValue([definition('call_stackadapt_reporting_api')]);
    const result = await searchHandler.execute({ query: 'stackadapt' }, {
      userId: 'disconnected-user', connectedTools: new Set(['call_stackadapt_reporting_api']),
    });
    expect(JSON.parse(result.content[0].text)).toMatchObject({ count: 0, tools: [] });
    expect(connection).toHaveBeenCalledWith('disconnected-user');
  });
});
