import { runMetaPagesTool } from '../mcp/metaToolkitPages';
import { defaultDeps, executeMetaToolkitCreative, resolveZomaImageUrl } from '../mcp/metaToolkitCreatives';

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

it('uses the provider message instead of exposing the signed request on page failure', async () => {
  const error = Object.assign(new Error('private-url'), { metaError: { message: 'Rate limited' } });
  const request = pages(jest.fn().mockRejectedValue(error));
  await expect(request).rejects.toThrow(/Rate limited/);
  await expect(request).rejects.not.toThrow(/private-url/);
});

function upload(reply: object) {
  return executeMetaToolkitCreative('u', {
    action: 'UPLOAD_IMAGE', account_id: '123',
    params: { image_url: 'https://fixture.s3.amazonaws.com/users/u/zoma-uploads/1/a.png' },
  }, {
    ...defaultDeps, assertReady: jest.fn(), bucket: () => 'fixture',
    listAccounts: jest.fn().mockResolvedValue([{ platform: 'meta', account_id: '123',
      config: { account_type: 'ad_account', access_token: 'fixture', ad_account_id: '123', granted_scopes: ['ads_management'] } }]),
    headObject: jest.fn().mockResolvedValue({ contentLength: 20 }),
    presignGet: () => 'private-url', uploadImage: jest.fn().mockResolvedValue(reply),
  });
}

it('returns the reusable image hash without provider internals', async () => {
  const result = await upload({ success: true, image_hash: 'abc', debug: 'private-url' });
  expect(result).toMatchObject({ verification: 'CONFIRMED', image_hash: 'abc', meta_image_url: null });
  expect(JSON.stringify(result)).not.toContain('private-url');
});

it.each([400, 429, 503])('preserves Meta error details for HTTP %i without confirming upload', async status => {
  const meta_error = { status };
  await expect(upload({ success: false, error: 'upload refused', meta_error })).resolves.toEqual({
    success: false, status: 'FAILED', failed_step: 'UPLOAD IMAGE', message: 'upload refused', meta_error,
  });
});
