// ENG-3855: emma_search_tools matched the start of a word ("me" and memory, "use" and user) and counted "the" as much as "image".
jest.mock('../mcp/server/httpClient', () => ({ mcpFetch: jest.fn() }));

import '../mcp/server/apiTools';
import '../mcp/server/evaluationTools';
import '../mcp/server/workflowTools';
import '../mcp/server/landingWorkflowTools';
import '../mcp/server/publishWorkflowTools';
import '../mcp/server/reviewSiteTool';
import { mcpToolRegistry } from '../mcp/server/registry';
import { listedToolNames, searchTools } from '../mcp/server/toolDiscovery';

const names = (query: string, limit?: number): string[] => searchTools(query, limit).map((d) => d.name);

it.each([
  ['how much did I use this month', 'get_account_status'],
  ['create an image for a blog', 'generate_image'],
  ['send me the report', 'send_gtm_status_report'],
  ['what is in my calendar', 'google_calendar_list_events'],
  ['get an analysis of my crm', 'analyze_crm_data'],
  ['show me my landing pages', 'list_landing_pages'],
  ['crm sequence', 'list_crm_sequences'],
])('%s: %s is among the first three', (query, tool) => {
  expect(names(query).slice(0, 3)).toContain(tool);
  expect(names(query).filter((n) => /^(freeze|delete)_/.test(n))).toEqual([]);
});

it('a short word is not the start of a longer one, but its plural counts', () => {
  // Only the descriptions have "use" and "up", not the "user" or "update" in a name.
  expect(names('use')).not.toContain('freeze_user_account');
  expect(names('up').filter((n) => n.includes('update')).length).toBeLessThan(3);
  expect(names('ad')).toContain('get_ads_thresholds');
  expect(names('schedules')).toContain('create_schedule_from_template');
});

it('a word that few tools have weighs more than one that many have', () => {
  expect(names('list image')[0]).toMatch(/image/);
});

it('every tool is first for its own name', () => {
  const listed = new Set(listedToolNames());
  const caller = { externalMcp: true, authMethod: 'api_key', apiKeyScopes: ['smartlead:read'] };
  const all = mcpToolRegistry.getToolDefinitions().map((d: any) => d.name).filter((n: string) => !listed.has(n));
  const findable = all.filter((n: string) => searchTools(n, 20, caller).some((d) => d.name === n));
  expect(findable.length).toBeGreaterThan(80);
  for (const n of findable) expect(searchTools(`call ${n} for me`, 1, caller)[0].name).toBe(n);
});

it('only filler finds nothing', () => {
  expect(names('what is it for')).toEqual([]);
});
