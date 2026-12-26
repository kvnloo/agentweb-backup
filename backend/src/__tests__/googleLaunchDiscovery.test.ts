import { getGoogleToolkitManifest } from '../mcp/googleToolkitManifest';

test('launch guidance preserves separate approvals and distinguishes delivery', () => {
  const text = getGoogleToolkitManifest().find(tool => tool.name === 'google_ads_write')?.description ?? '';
  expect(text).toMatch(/launch/i);
  expect(text).toContain('separate preview and approval');
  expect(text).toContain('not proof of delivery');
});
