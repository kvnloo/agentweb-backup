// ENG-3857: "organizations" found nothing, and the order of the results depended on the API key's scopes.
jest.mock('../mcp/server/httpClient', () => ({ mcpFetch: jest.fn() }));

import '../mcp/server/apiTools';
import '../mcp/server/evaluationTools';
import '../mcp/server/workflowTools';
import '../mcp/server/landingWorkflowTools';
import '../mcp/server/publishWorkflowTools';
import '../mcp/server/reviewSiteTool';
import { searchTools } from '../mcp/server/toolDiscovery';

const key = (...apiKeyScopes: string[]) => ({ externalMcp: true, authMethod: 'api_key', apiKeyScopes });
const small = key('tools:read', 'tools:execute', 'email:read');
const large = key('tools:read', 'tools:execute', 'email:read', 'smartlead:read', 'lemlist:read', 'memory:org', 'gtm:email');
const names = (query: string, caller?: object, limit = 20): string[] => searchTools(query, limit, caller).map((d) => d.name);

it.each(['organization', 'organizations', 'my organizations', 'Organisation'])('%s finds what "org" finds', (query) => {
  expect(names(query, small)).toEqual(names('org', small));
  expect(names(query, small, 8)).toContain('share_landing_page_with_org');
});

it.each(['send campaign email', 'email update', 'list user', 'campaigns status', 'campaigns create'])('%s: two keys get the tools they share in one order', (query) => {
  const [a, b] = [names(query, small), names(query, large)];
  const shared = a.filter((n) => b.includes(n));
  expect(shared.length).toBeGreaterThan(1);
  expect(b.filter((n) => a.includes(n))).toEqual(shared);
});

it('a tool the key has no scope for is still not found', () => {
  expect(names('lemlist campaigns', small).filter((n) => n.includes('lemlist'))).toEqual([]);
  expect(names('lemlist campaigns', large)).toContain('list_lemlist_campaigns');
});
