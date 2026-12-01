/**
 * ENG-2840 (W2-11a): the MCP tool `create_html_template` (htmlTemplateTool.ts). What it sends to its route, what is refused before
 * anything is called, the wait, the fixed-field answer, error handling and the per-caller guard. No network: the self-call is a double;
 * the route has its own tests (src/__tests__/emmaHtmlTemplateRoutes.test.ts).
 */
jest.mock('../httpClient', () => ({ mcpFetch: jest.fn() }));

import { mcpFetch } from '../httpClient';
import { mcpToolRegistry } from '../registry';
import { HTML_TEMPLATE_GUARD, HTML_TEMPLATE_TIMEOUT_MS } from '../htmlTemplateTool';

const mockFetch = mcpFetch as jest.Mock;
const ctxFor = (userId: string) => ({ userId, sessionId: 'sess-1', apiKeyId: 'key-1', externalMcp: true, authMethod: 'api_key' });
const call = (args: unknown, userId = 'user-1') => (mcpToolRegistry.getTool('create_html_template') as any).execute(args, ctxFor(userId));
const parse = (r: any) => JSON.parse(r.content[0].text);
const VALID = { template_name: 'Welcome email', html: '<table><tr><td>Hello</td></tr></table>' };
const ROUTE_OK = {
  success: true, template_id: 'tpl-1', template_name: 'Welcome email', type: ['email'], subject: null, variables: ['first_name'], arrayVariables: [], extra: 'never leaves',
};

beforeEach(() => {
  mockFetch.mockReset();
  HTML_TEMPLATE_GUARD.reset();
});

it('is registered for user accounts, not read-only, and says it never replaces a template, fetches no link and is capped', () => {
  const tool = mcpToolRegistry.getTool('create_html_template') as any;
  expect(tool.requiresUserAccount).toBe(true);
  expect(tool.readOnly).toBeUndefined();
  expect(tool.definition.description).toMatch(/never replaces a template/);
  expect(tool.definition.description).toMatch(/links are not fetched/);
  expect(tool.definition.description).toMatch(/at most 25 templates and about 300 KB/);
  expect(tool.definition.description).toMatch(/20 an hour/);
  expect(tool.definition.description).toMatch(/Any other argument is refused by name/);
  expect(tool.definition.inputSchema.properties).not.toHaveProperty('template_id');
  expect(tool.definition.inputSchema.properties).not.toHaveProperty('html_source');
  expect(HTML_TEMPLATE_GUARD.processMax).toBe(4);
  expect(HTML_TEMPLATE_TIMEOUT_MS).toBeLessThan(600_000);
});

it('sends the checked arguments to its route as the caller, with its wait, and answers fixed fields', async () => {
  mockFetch.mockResolvedValue(ROUTE_OK);
  const args = { ...VALID, subject: 'Hi {{first_name}}', types: ['email', 'landing_page'] };
  const r = await call(args);
  expect(mockFetch).toHaveBeenCalledWith(expect.objectContaining({
    method: 'POST', path: '/api/emma/new-html-template', body: args, timeoutMs: HTML_TEMPLATE_TIMEOUT_MS,
  }));
  expect(mockFetch.mock.calls[0][0].context).toMatchObject({ userId: 'user-1' });
  expect(parse(r)).toStrictEqual({ template_id: 'tpl-1', template_name: 'Welcome email', type: ['email'], subject: null, variables: ['first_name'], arrayVariables: [] });
});

it.each([
  [{ ...VALID, userId: 'victim' }, /is not an input/],
  [{ ...VALID, template_id: 'tpl-9' }, /is not an input/],
  [{ ...VALID, html_source: 'https://example.com/x.html' }, /is not an input/],
  [{ ...VALID, session_id: 's' }, /is not an input/],
  [undefined, /template_name is required/],
  [{ template_name: 'x' }, /html is required/],
  [{ ...VALID, html: 'https://169.254.169.254/latest/meta-data/' }, /links are not fetched/],
  [{ ...VALID, html: `<p>${'x'.repeat(90_000)}</p>` }, /at most 90000/],
  [{ ...VALID, types: ['newsletter'] }, /types must be/],
  [{ ...VALID, template_name: `a${String.fromCharCode(0x202e)}b` }, /control or invisible/],
])('refuses %j before calling anything', async (args, message) => {
  await expect(call(args)).rejects.toThrow(message);
  await expect(call(args)).rejects.toThrow(/Nothing was changed/);
  expect(mockFetch).not.toHaveBeenCalled();
});

it('passes a 4xx through (a name in use, a full library), and gives a 5xx or no answer a fixed text', async () => {
  mockFetch.mockRejectedValueOnce(new Error('API error (409): A template named "Welcome email" already exists.'));
  await expect(call(VALID)).rejects.toThrow('API error (409): A template named "Welcome email" already exists.');
  mockFetch.mockRejectedValueOnce(new Error('API error (500): Bedrock sk-123'));
  const failed = call(VALID);
  await expect(failed).rejects.toThrow(/HTTP 500\)\. The template may or may not have been saved: check list_html_templates/);
  await expect(failed).rejects.not.toThrow(/sk-123/);
  mockFetch.mockRejectedValueOnce(new Error('The operation was aborted'));
  await expect(call(VALID)).rejects.toThrow(/did not answer in time\. The template may or may not have been saved/);
});

it('turns a refusal answer into an error with only the route\'s short message', async () => {
  mockFetch.mockResolvedValue({ success: false, message: 'Templates are managed by your org admin', error: 'raw' });
  await expect(call(VALID)).rejects.toThrow('create_html_template: Templates are managed by your org admin.');
});

it('allows one call at a time per caller', async () => {
  let release: (v: unknown) => void = () => undefined;
  mockFetch.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
  const first = call(VALID, 'user-9');
  await expect(call(VALID, 'user-9')).rejects.toThrow(/another call of yours to this tool is still running/);
  release(ROUTE_OK);
  await first;
});
