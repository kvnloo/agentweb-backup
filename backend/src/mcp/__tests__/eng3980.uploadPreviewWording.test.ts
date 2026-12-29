/**
 * ENG-3980: uploads run without a preview, so no text an agent reads may say that every change has one.
 */
import { getGoogleToolkitManifest } from '../googleToolkitManifest';
import { getLinkedInAdsToolkitManifest } from '../linkedInAdsToolkitManifest';
import { getMetaToolkitManifest } from '../metaToolkitManifest';
import { getXAdsToolkitManifest } from '../xAdsToolkitManifest';
import { getYouTubeAdsToolkitManifest } from '../youtubeAdsToolkitManifest';
import { zomaMcpInstructions } from '../../routes/metaToolkit';

const describedBy = (tools: Array<{ name: string; description?: string }>, name: string): string => {
  const tool = tools.find((t) => t.name === name);
  if (!tool?.description) throw new Error(`${name} is not advertised`);
  return tool.description;
};

const APPROVAL =
  'is two calls: first without confirm (returns a PREVIEW and preview_token, nothing changes), show the preview to the user, ' +
  'then after their explicit approval repeat the exact same call with confirm=true and the preview_token.';

describe('ENG-3980 texts about the preview name the uploads that have none', () => {
  it.each([[false], [true]])('setup text (databricks: %s)', (databricks) => {
    const text = zomaMcpInstructions(true, true, databricks);
    expect(text).toContain(
      'Every change to ads is a two-step preview → confirm, except uploads of images, videos and creatives, which run without a preview. ' +
        "Never confirm without the user's explicit approval.",
    );
  });

  it('meta_ads_write', () => {
    expect(describedBy(getMetaToolkitManifest(), 'meta_ads_write')).toContain(`Every write except creative uploads (AD_CREATIVE, below) ${APPROVAL}`);
  });

  it('google_ads_write', () => {
    expect(describedBy(getGoogleToolkitManifest(), 'google_ads_write')).toContain(`Every write except ASSET UPLOAD ${APPROVAL}`);
  });

  it('x_ads_write with media uploads', () => {
    expect(describedBy(getXAdsToolkitManifest(true), 'x_ads_write')).toContain(`Every write except MEDIA UPLOAD ${APPROVAL}`);
  });
});

describe('ENG-3980 the confirm argument does not promise a preview for an upload', () => {
  const RULE = 'Set true only after the user explicitly approved that preview, together with its preview_token.';
  it.each([
    ['meta_ads_write', () => getMetaToolkitManifest(), '(nothing changes); creative uploads (AD_CREATIVE) have none and run at once.'],
    ['google_ads_write', () => getGoogleToolkitManifest(), '(nothing changes); ASSET UPLOAD has none and runs at once.'],
    ['x_ads_write', () => getXAdsToolkitManifest(true), '(nothing changes); MEDIA UPLOAD has none and runs at once.'],
  ] as const)('%s', (name, manifest, exception) => {
    const tool = (manifest() as Array<{ name: string; inputSchema: any }>).find((t) => t.name === name);
    expect(tool?.inputSchema.properties.confirm.description).toContain(`Omit to get a PREVIEW ${exception} ${RULE}`);
  });

  it('x_ads_write without media uploads', () => {
    const tool = getXAdsToolkitManifest(false).find((t) => t.name === 'x_ads_write') as { inputSchema: any } | undefined;
    expect(tool?.inputSchema.properties.confirm.description).toBe(`Omit to get a PREVIEW (nothing changes). ${RULE}`);
  });
});

describe('ENG-3980 tools without an upload still say every write is previewed', () => {
  it.each([
    ['meta_ads_delete', () => getMetaToolkitManifest()],
    ['google_ads_remove', () => getGoogleToolkitManifest()],
    ['x_ads_write', () => getXAdsToolkitManifest(false)],
    ['linkedin_ads_write', () => getLinkedInAdsToolkitManifest(true)],
  ] as const)('%s', (name, manifest) => {
    expect(describedBy(manifest() as Array<{ name: string; description?: string }>, name)).toContain(`Every write ${APPROVAL}`);
  });

  it('youtube_ads_write', () => {
    expect(describedBy(getYouTubeAdsToolkitManifest(true), 'youtube_ads_write')).toContain('Every write is two calls: first without confirm');
  });
});
