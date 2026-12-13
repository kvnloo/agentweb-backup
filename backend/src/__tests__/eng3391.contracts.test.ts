import { runMetaPagesTool } from '../mcp/metaToolkitPages';
import { resolveZomaImageUrl } from '../mcp/metaToolkitCreatives';

const pages = (readGraph: jest.Mock) => runMetaPagesTool('ads_get_ad_account_pages', 'u', '123', {}, {
  readGraph, readGrantedPages: jest.fn(),
});

it('reports more pages without exposing the signed next URL', async () => {
  const data = [{ id: '2', name: 'Shop' }];
  const result = await pages(jest.fn().mockResolvedValue({ data, paging: { next: 'private-url' } }));
  expect(result).toMatchObject({ pages: data, truncated: true });
  expect(JSON.stringify(result)).not.toContain('private-url');
});

it('distinguishes empty discovery from denied access', async () => {
  await expect(pages(jest.fn().mockResolvedValue({ data: [] }))).resolves.toMatchObject({ pages: [] });
  await expect(pages(jest.fn().mockRejectedValue(new Error('permission denied')))).rejects.toThrow(/Could not read from Meta: permission denied/);
});

it.each(['', 'http://example.org/image'])('refuses missing or insecure creative media: %s', async raw => {
  await expect(resolveZomaImageUrl('u', raw, 'image_url')).rejects.toThrow(/required|https/i);
});
