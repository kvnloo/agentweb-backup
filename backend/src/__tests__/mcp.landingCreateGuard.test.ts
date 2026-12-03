/**
 * ENG-2840: creating a page needs no publish scope, so an outside agent must not be able to use it to write over a page that is live. A page
 * with unpublished changes is not treated as taken by the create route, which is why the tools check first.
 */
const mockFetch = jest.fn();
const mockPages = jest.fn();

jest.mock('../mcp/server/httpClient', () => ({ mcpFetch: (...a: any[]) => mockFetch(...a) }));
jest.mock('../services/v0Service', () => ({
  ...jest.requireActual('../services/v0Service'),
  listLandingPages: (...a: any[]) => mockPages(...a),
}));

import { mcpToolRegistry } from '../mcp/server/mcpServerCore';
import '../mcp/server/apiTools';
import '../mcp/server/landingWorkflowTools';

const outside = { userId: 'user-1', agentUserId: 'user-1', externalMcp: true, isInternal: false, authMethod: 'api_key', apiKeyId: 'key-1', apiKeyScopes: ['tools:read', 'tools:execute', 'content:publish'] };
const LIVE = 'https://site.test/summer-sale';
const page = (over: Record<string, unknown>) => ({ id: 'page-1', userId: 'user-1', name: 'Summer sale', slug: 'summer-sale', status: 'draft', deployedUrl: LIVE, ...over });
const created = () => mockFetch.mock.calls.filter(([o]) => o.method === 'POST' && o.path === '/api/landing-pages/v0/generate');

const CREATES: Array<[string, (name: string) => Record<string, unknown>]> = [
  ['generate_landing_page', (name) => ({ prompt: 'a page', name })],
  ['emma_create_landing_page', (name) => ({ description: 'a page', name })],
];

beforeEach(() => {
  mockPages.mockReset().mockResolvedValue([page({})]);
  mockFetch.mockReset().mockResolvedValue({ id: 'page-2', status: 'deployed', deployedUrl: 'https://site.test/x' });
});

describe.each(CREATES)('%s', (tool, args) => {
  const create = (name: string, context: any = outside) => mcpToolRegistry.execute(tool, args(name), context);

  it.each(['draft', 'failed'])('refuses an outside agent a name whose page is live and %s, and calls nothing', async (status) => {
    mockPages.mockResolvedValue([page({ status })]);
    await expect(create('Summer  Sale!')).rejects.toThrow(/"Summer sale" \(page id page-1\) is live at that address.*Nothing was changed/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['another name', { name: 'Winter sale', over: {} }],
    ['a page that is deployed (the route reuses it)', { name: 'Summer sale', over: { status: 'deployed' } }],
    ['a draft that never went live', { name: 'Summer sale', over: { deployedUrl: undefined } }],
  ])('goes ahead for %s', async (_label, { name, over }) => {
    mockPages.mockResolvedValue([page(over)]);
    await create(name);
    expect(created()).toHaveLength(1);
  });

  it("leaves Emma's own calls as they were", async () => {
    await create('Summer sale', { userId: 'user-1' });
    expect(created()).toHaveLength(1);
    expect(mockPages).not.toHaveBeenCalled();
  });
});

describe('generate_landing_page without a name', () => {
  it('checks the name the route would take from the prompt', async () => {
    await expect(mcpToolRegistry.execute('generate_landing_page', { prompt: 'Summer sale' }, outside)).rejects.toThrow('is live at that address');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
