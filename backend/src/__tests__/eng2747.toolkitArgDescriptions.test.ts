/**
 * ENG-2747: the Zoma tool list is public (docs, skill.md, anonymous tools/list), and MCP directories
 * such as mcptry score a server on the share of tools whose arguments are ALL described. Every
 * top-level argument of every advertised toolkit tool, on every platform, must carry a description.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));

import '../emma/tools';
import { getMetaToolkitManifest } from '../mcp/metaToolkitManifest';
import { getGoogleToolkitManifest } from '../mcp/googleToolkitManifest';
import { getXAdsToolkitManifest } from '../mcp/xAdsToolkitManifest';
import { getLinkedInAdsToolkitManifest } from '../mcp/linkedInAdsToolkitManifest';

function undescribedArgs(tools: any[]): string[] {
  return tools.flatMap((t) => Object.entries(t.inputSchema?.properties ?? {})
    .filter(([, p]: [string, any]) => typeof p?.description !== 'string' || p.description.trim().length < 10)
    .map(([k]) => `${t.name}.${k}`));
}

describe('ENG-2747 every advertised toolkit argument is described', () => {
  it('Meta (with measurement reports)', () => {
    const tools = getMetaToolkitManifest(undefined, { measurementReports: true });
    expect(tools.length).toBeGreaterThan(50);
    expect(undescribedArgs(tools)).toEqual([]);
  });

  it('Google Ads', () => {
    const tools = getGoogleToolkitManifest();
    expect(tools.length).toBeGreaterThan(0);
    expect(undescribedArgs(tools)).toEqual([]);
  });

  it('X Ads', () => {
    const tools = getXAdsToolkitManifest();
    expect(tools.length).toBeGreaterThan(0);
    expect(undescribedArgs(tools)).toEqual([]);
  });

  it('LinkedIn Ads (reads and writes)', () => {
    const tools = getLinkedInAdsToolkitManifest(true);
    expect(tools.length).toBeGreaterThan(0);
    expect(undescribedArgs(tools)).toEqual([]);
  });
});
