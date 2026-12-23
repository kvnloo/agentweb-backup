/**
 * ENG-3334 (child of ENG-2912) — Zoma toolkit manifest / annotation / gateway parity.
 *
 * ENG-2747 covers the hint values. This file adds the two gaps:
 *  - every advertised tool carries a non-empty description and the four boolean hints (all manifests);
 *  - every tool in the Meta toolkit manifest reaches a handler in metaToolkitGateway.ts: either one of the
 *    gateway's own routing predicates (the same imports it branches on) or the v1 registry fall-through
 *    (assertMetaToolkitV1Call). A manifest entry matched by none would be refused at call time as
 *    "not part of the Meta Toolkit" — an orphan.
 * Offline: nothing here dispatches a call.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));

import { assertMetaToolkitV1Call, getMetaToolkitManifest } from '../mcp/metaToolkitManifest';
import { getGoogleToolkitManifest } from '../mcp/googleToolkitManifest';
import { getXAdsToolkitManifest } from '../mcp/xAdsToolkitManifest';
import { getLinkedInAdsToolkitManifest } from '../mcp/linkedInAdsToolkitManifest';
import { getYouTubeAdsToolkitManifest } from '../mcp/youtubeAdsToolkitManifest';
import { annotateToolkitTools, READ_ONLY_TOOLKIT_TOOLS } from '../mcp/toolkitToolAnnotations';
import { ZOMA_SPLIT_ADS_TOOLS } from '../mcp/zomaSplitAdsTools';
import { isSignalsRead } from '../mcp/metaToolkitSignals';
import { isExperimentRead } from '../mcp/metaToolkitExperiments';
import { isDiagnosticsRead } from '../mcp/metaToolkitDiagnostics';
import { isZomaTool } from '../mcp/zomaToolDefinitions';
import { isMetaHealthTool } from '../mcp/metaToolkitHealth';
import { isMetaCatalogTool } from '../mcp/metaToolkitCatalogs';
import { isMetaExperimentWriteTool } from '../mcp/metaToolkitExperimentWrites';
import { isMetaEventSourceTool } from '../mcp/metaToolkitEventSources';
import { isMetaCatalogFeedTool } from '../mcp/metaToolkitCatalogFeeds';
import { isMetaCatalogWriteTool } from '../mcp/metaToolkitCatalogWrites';
import { isMetaPagesTool } from '../mcp/metaToolkitPages';
import { isMetaBoostTool } from '../mcp/metaToolkitBoost';
import { isZomaAdsReportTool } from '../mcp/zomaAdsReport';
import { isZomaIndustryBenchmarkTool } from '../mcp/zomaIndustryBenchmark';
import { isZomaMeasurementReportTool } from '../mcp/zomaMeasurementReport';

type Tool = { name: string; description?: string; annotations?: Record<string, unknown> };

const metaManifest = (): Tool[] => getMetaToolkitManifest(undefined, { measurementReports: true }) as Tool[];
const allManifests = (): Tool[] => [
  ...metaManifest(),
  ...(getGoogleToolkitManifest() as Tool[]),
  ...(getXAdsToolkitManifest() as Tool[]),
  ...(getLinkedInAdsToolkitManifest(true) as Tool[]),
  ...(getYouTubeAdsToolkitManifest() as Tool[]),
];

/** Mirrors the branch order in runAuthenticatedMetaToolkitCall; the fall-through is executeMetaToolkitCall. */
function gatewayRoutes(name: string): boolean {
  const split = ZOMA_SPLIT_ADS_TOOLS.find((t) => t.name === name);
  const legacy = split ? split.legacy : name; // resolveSplitAdsToolCall's mapping
  if (name.startsWith('zoma_report_schedule')) return true; // isZomaReportScheduleTool (behind the reports flag)
  if (name === 'ads_get_errors' || name === 'ads_get_help_article') return true;
  const predicates = [
    isZomaTool, isZomaAdsReportTool, isZomaIndustryBenchmarkTool, isZomaMeasurementReportTool, isSignalsRead,
    isMetaHealthTool, isMetaCatalogTool, isMetaCatalogWriteTool, isMetaEventSourceTool, isMetaCatalogFeedTool,
    isMetaPagesTool, isMetaBoostTool, isMetaExperimentWriteTool, isExperimentRead, isDiagnosticsRead,
  ];
  if (predicates.some((p) => p(legacy) || p(name))) return true;
  try {
    assertMetaToolkitV1Call(legacy, { action: split ? split.actions[0] : 'LIST' });
    return true;
  } catch (e) {
    return !/is not part of the Meta Toolkit\./.test((e as Error).message);
  }
}

describe('ENG-3334 Zoma toolkit manifest parity', () => {
  it('every advertised tool has a non-empty description and four boolean hints', () => {
    const tools = annotateToolkitTools(allManifests()) as Tool[];
    expect(tools.length).toBeGreaterThan(20);
    for (const t of tools) {
      expect({ name: t.name, ok: typeof t.description === 'string' && t.description.trim().length > 0 }).toEqual({ name: t.name, ok: true });
      for (const k of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
        expect(typeof t.annotations?.[k]).toBe('boolean');
      }
    }
  });

  it('advertises each tool name once', () => {
    const names = allManifests().map((t) => t.name);
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
  });

  it('labels every read-only tool non-destructive and every write/delete tool not read-only', () => {
    for (const t of annotateToolkitTools(allManifests()) as Tool[]) {
      const a = t.annotations as Record<string, boolean>;
      if (READ_ONLY_TOOLKIT_TOOLS.has(t.name) && a.readOnlyHint) expect(a.destructiveHint).toBe(false);
      if (/_(write|delete|remove|create|update)$|^meta_ads_(write|delete)$/.test(t.name)) expect(a.readOnlyHint).toBe(false);
    }
  });

  it('every Meta manifest tool resolves to a gateway handler (no orphaned entries)', () => {
    const orphans = metaManifest().map((t) => t.name).filter((n) => !gatewayRoutes(n));
    expect(orphans).toEqual([]);
  });

  it('the orphan check itself rejects an unrouted name', () => {
    expect(gatewayRoutes('meta_not_a_real_tool')).toBe(false);
  });
});
