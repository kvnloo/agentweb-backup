/**
 * ENG-2747: the Zoma tool list is public (docs, skill.md, anonymous tools/list), and MCP directories
 * such as mcptry score a server on the share of tools whose arguments are ALL described. Every
 * top-level argument of every tool the route advertises, with every platform switched on, must
 * carry a description. The list is built by the route itself, so a newly added platform is covered.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../mcp/metaToolkitGateway', () => ({
  authenticateMetaToolkitCaller: jest.fn(),
  handleMetaToolkitCall: jest.fn(),
  MetaToolkitAuthError: class extends Error {},
}));

import '../emma/tools';
import { toolkitManifest } from '../routes/metaToolkit';

const ALL_PLATFORMS = { ZOMA_GOOGLE_ENABLED: 'true', ZOMA_X_ADS_ENABLED: 'true', ZOMA_LINKEDIN_ADS_ENABLED: 'true' };

function undescribedArgs(tools: any[]): string[] {
  return tools.flatMap((t) => Object.entries(t.inputSchema?.properties ?? {})
    .filter(([, p]: [string, any]) => typeof p?.description !== 'string' || p.description.trim().length < 10)
    .map(([k]) => `${t.name}.${k}`));
}

describe('ENG-2747 every advertised toolkit argument is described', () => {
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => {
    for (const [k, v] of Object.entries(ALL_PLATFORMS)) { saved[k] = process.env[k]; process.env[k] = v; }
  });
  afterAll(() => {
    for (const k of Object.keys(ALL_PLATFORMS)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  it('covers Meta (with measurement reports), Google, X and LinkedIn writes', () => {
    const names = toolkitManifest(true).map((t: any) => t.name);
    for (const n of ['meta_ads_read', 'zoma_audiences_write', 'zoma_report_schedule_write', 'google_ads_write', 'x_ads_write', 'linkedin_ads_write']) {
      expect(names).toContain(n);
    }
  });

  it('every top-level argument of every tool has a description', () => {
    expect(undescribedArgs(toolkitManifest(true))).toEqual([]);
  });
});
