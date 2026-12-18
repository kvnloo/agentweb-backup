import { McpToolRegistry, mcpToolRegistry } from '../mcp/server/registry';
import { siteScanDeps } from '../mcp/server/siteScanAndLookupTools';
import { mcpFetch } from '../mcp/server/httpClient';

jest.mock('../mcp/server/httpClient', () => ({ mcpFetch: jest.fn() }));
const scan = mcpToolRegistry.getTool('scan_website_links')!;
const lookup = mcpToolRegistry.getTool('find_or_lookup_email')!;
const context = { userId: 'fixture' };

it('hides private tools and refuses external invocation', async () => {
  const registry = new McpToolRegistry();
  registry.register(scan);
  registry.register({ ...lookup, internal: true, internalOnly: true });
  expect(registry.getToolDefinitions().map(t => t.name)).toEqual([scan.name]);
  await expect(registry.execute(lookup.name, {}, { externalMcp: true })).rejects.toThrow(/external/);
});

it('rejects duplicate registration', () => {
  const registry = new McpToolRegistry();
  expect(() => registry.register({ ...scan, name: ' ' })).toThrow(/malformed/i);
  registry.register(scan);
  expect(() => registry.register({ ...scan })).toThrow(/duplicate/i);
});

it('returns only public lookup fields and cache metadata on a hit', async () => {
  jest.mocked(mcpFetch).mockResolvedValueOnce({
    found: true, fromCache: true, draft: { firstName: 'Ada', privateNotes: 'internal' },
  });
  const email = 'ada@example.org';
  const result = await lookup.execute({ email }, context);
  expect(JSON.parse(result.content[0].text)).toEqual({
    found: true, email, first_name: 'Ada', from_cache: true,
  });
});

it('does not expose a stale draft on a lookup miss', async () => {
  jest.mocked(mcpFetch).mockResolvedValueOnce({ found: false, draft: { first_name: 'Private' } });
  const result = await lookup.execute({ email: 'Ada@Example.org' }, context);
  expect(JSON.parse(result.content[0].text)).toEqual({ found: false, email: 'ada@example.org' });
});

it('rejects invalid inputs before dispatch and strips upstream details', async () => {
  jest.mocked(mcpFetch).mockClear();
  const crawl = jest.spyOn(siteScanDeps, 'crawl').mockRejectedValue(new Error('upstream secret'));
  jest.mocked(mcpFetch).mockRejectedValue(new Error('API error (503) secret'));
  await expect(scan.execute({ url: 'ftp://example.org' }, context)).rejects.toThrow(/http/i);
  await expect(lookup.execute({ email: 'x@' }, context)).rejects.toThrow(/email address/);
  expect(crawl).not.toHaveBeenCalled();
  expect(mcpFetch).not.toHaveBeenCalled();
  await expect(scan.execute({ url: 'https://example.org' }, context)).rejects.toThrow(/scanned\. Try again later\.$/);
  await expect(lookup.execute({ email: 'x@example.org' }, context)).rejects.toThrow(/HTTP 503\)\. Try again later\.$/);
});
