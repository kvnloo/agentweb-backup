import { getMetaToolkitManifest } from './metaToolkitManifest';
import { getGoogleToolkitManifest } from './googleToolkitManifest';
import { getLinkedInAdsToolkitManifest } from './linkedInAdsToolkitManifest';
import { getXAdsToolkitManifest } from './xAdsToolkitManifest';
import { getYouTubeAdsToolkitManifest } from './youtubeAdsToolkitManifest';

/**
 * Every tool name Zoma can list, whichever flags are on: which tools a caller sees depends on their account and
 * client, and a call made while a flag was on is still a call to a real tool.
 */
export function zomaListedToolNames(): ReadonlySet<string> {
  const tools: { name: string }[] = [
    ...getMetaToolkitManifest(undefined, { measurementReports: true, xMedia: true }),
    ...getGoogleToolkitManifest(),
    ...getYouTubeAdsToolkitManifest(true),
    ...getXAdsToolkitManifest(true),
    ...getLinkedInAdsToolkitManifest(true),
  ];
  return new Set(tools.map((tool) => tool.name));
}
