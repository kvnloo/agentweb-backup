/**
 * ENG-2282 — Meta Toolkit v1 manifest for external agents (ENG-2268 child 2).
 *
 * Exposes ONLY the v1 Meta tools defined in docs/integrations/meta-toolkit-product.md §4
 * (ENG-2281) as MCP-compatible tool definitions. It is a pure filter over the Meta-only
 * registry in emma/metaTools, which holds the same handler objects Emma registers, so the
 * full Emma registry is never imported. It never re-implements a handler, so a call goes
 * through the same `registry.execute` → `agentModeService.callMetaMarketingApi` path that Emma uses,
 * and every ENG-2046-family write guard (approval deck, money normalization, anomaly
 * gate, rate shaper, tracking pre-flight) stays in the path. There is no bypass.
 *
 * The v1 exclusions are enforced twice. They are narrowed in the advertised schema, and
 * they are refused at call time. A caller that ignores the schema still cannot reach an
 * excluded action.
 */
import { SIGNAL_READ_DEFINITIONS } from './metaToolkitSignals';
import { metaToolRegistry } from '../emma/metaTools';
import type { McpToolRegistry } from './server/registry';
import { isZomaTool, zomaToolDefinitions } from './zomaToolDefinitions';
import { MetaToolkitRefusal, unusedArgs } from './metaToolkitErrors';
import { isMetaAccountScopeRefusal } from '../services/metaService';
import { GUARDED_WRITE_ACTIONS, GUARDED_WRITE_ENTITIES, LIFECYCLE_WRITE_ACTIONS } from './metaToolkitWriteSurface';
import { isMetaHealthTool, META_HEALTH_TOOL_DEFINITIONS } from './metaToolkitHealth';
import { isMetaCatalogTool, META_CATALOG_TOOL_DEFINITIONS } from './metaToolkitCatalogs';
import { isMetaCatalogFeedTool, META_CATALOG_FEED_TOOL_DEFINITIONS } from './metaToolkitCatalogFeeds';
import { isMetaEventSourceTool, META_EVENT_SOURCE_TOOL_DEFINITIONS } from './metaToolkitEventSources';
import { isMetaCatalogWriteTool, META_CATALOG_WRITE_TOOL_DEFINITIONS } from './metaToolkitCatalogWrites';
import { isMetaPagesTool, META_PAGES_TOOL_DEFINITIONS } from './metaToolkitPages';
import { AD_ACCOUNTS_TOOL_DEFINITION, AD_ACCOUNTS_TOOL_NAME } from './metaToolkitAdAccounts';
import { isMetaBoostTool, META_BOOST_TOOL_DEFINITIONS } from './metaToolkitBoost';
import { EXPERIMENT_READ_DEFINITIONS } from './metaToolkitExperiments';
import { isMetaExperimentWriteTool, META_EXPERIMENT_WRITE_TOOL_DEFINITIONS } from './metaToolkitExperimentWrites';
import { DIAGNOSTICS_READ_DEFINITIONS } from './metaToolkitDiagnostics';
import { HELP_ARTICLE_DEFINITION } from './metaToolkitHelp';
import { isZomaAdsReportTool, ZOMA_ADS_REPORT_DEFINITION } from './zomaAdsReport';
import { isZomaIndustryBenchmarkTool } from './zomaIndustryBenchmark';
import { measurementReportsEnabled, ZOMA_MEASUREMENT_REPORT_DEFINITION } from './zomaMeasurementReport';
import { ZOMA_REPORT_SCHEDULE_READ_DEFINITION, ZOMA_REPORT_SCHEDULE_WRITE_DEFINITION } from './zomaReportSchedule';
import { withUseWhen } from './zomaUseWhen';
import {
  AUDIENCES_DELETE_TOOL, AUDIENCES_READ_TOOL, AUDIENCES_WRITE_TOOL, CUSTOM_AUDIENCES_TOOL,
  META_ADS_DELETE_TOOL, META_ADS_READ_TOOL, META_ADS_WRITE_TOOL, META_MARKETING_API_TOOL, splitAdsToolDefinition,
} from './zomaSplitAdsTools';
import { assertCreativeListCursor, CREATIVE_LIST_AFTER_PROP } from './metaToolkitCreativeList';

export const CREATIVE_UPLOAD_ACTIONS = ['UPLOAD_IMAGE', 'UPLOAD_VIDEO', 'BULK_CREATE'] as const;

const PREVIEW_CONFIRM =
  'Every write is two calls: first without confirm (returns a PREVIEW and preview_token, nothing changes), show the preview to the user, ' +
  'then after their explicit approval repeat the exact same call with confirm=true and the preview_token. ' +
  'A write is done only when the result says verification CONFIRMED.';

// ENG-3193: call_meta_marketing_api is advertised as three tools so none mixes reads and writes.
const META_ADS_READ_DESCRIPTION =
  'Meta (Facebook / Instagram) Marketing API reads; nothing changes. LIST, GET, PREVIEW (AD: the rendered ad preview), SEARCH and GET_MATCH_QUALITY, ' +
  'with entity_type selecting what is read. Use PAGE LIST for page_id. ' +
  `To create, edit, copy or upload use ${META_ADS_WRITE_TOOL}; to archive or delete use ${META_ADS_DELETE_TOOL}. ` +
  'For custom audiences, lookalikes, customer lists and excluding existing customers use zoma_audiences_read / zoma_audiences_write / zoma_audiences_delete.';

const META_ADS_WRITE_DESCRIPTION =
  'Meta (Facebook / Instagram) Marketing API changes. Guarded writes (CAMPAIGN, AD_SET, AD only): CREATE, and UPDATE of status (ACTIVE/PAUSED), budget, name (CAMPAIGN, AD_SET, AD), CAMPAIGN bid_strategy/spend_cap, AD_SET bid_amount/bid_strategy/targeting/start_time/end_time, AD creative_id (swap), ' +
  'and COPY (params.deep_copy for CAMPAIGN/AD_SET, params.campaign_id = destination campaign for an AD_SET copy, params.adset_id = destination ad set for an AD copy; copies are created PAUSED). ' +
  `${PREVIEW_CONFIRM} ` +
  'New campaigns, ad sets and ads are always created PAUSED; activating (status=ACTIVE) is its own separate preview and approval. ' +
  'Budgets are in MAJOR units of the ad account currency (e.g. 50 = $50.00); the preview echoes the converted amount. ' +
  'CREATIVES (no preview needed, they cannot spend until an ad uses them): AD_CREATIVE UPLOAD_IMAGE (params.image_url) → image_hash; ' +
  'AD_CREATIVE UPLOAD_VIDEO (params.video_url: any public https URL of the video FILE, e.g. a UGC .mp4 link, max 1 GB) → video_id + thumbnail_url, waits for Meta processing (re-check with params.video_id); ' +
  'AD_CREATIVE CREATE (name, page_id, body, title, link_url, call_to_action_type + image_hash | image_url | video_id [Meta thumbnail used if none given]) → creative_id; ' +
  'or carousel_cards (2-10 cards, each with its own image_hash/image_url/video_id and link_url) or placement_assets, with no top-level image; ' +
  'or MULTI-VARIANT (Advantage+): headlines[] / bodies[] / descriptions[] (up to 5 each) + image_hashes[] / video_ids[] (up to 10 each) + link_url → one creative Meta optimizes; ' +
  'AD_CREATIVE BULK_CREATE (params.items: up to 10 creatives, each with its media and optional overrides; other params are shared; items may use video_url) → per-item results, partial success reported; ' +
  'then AD CREATE with params.creative_id (guarded preview, created PAUSED). For a file on the user\'s computer call zoma_prepare_upload first. ' +
  `Read ids with ${META_ADS_READ_TOOL} (PAGE LIST for page_id). To archive or delete use ${META_ADS_DELETE_TOOL}.`;

const META_ADS_DELETE_DESCRIPTION =
  'Meta (Facebook / Instagram) campaign, ad set and ad removal: ARCHIVE (keeps history) or DELETE of a CAMPAIGN, AD_SET or AD. Neither can be undone: delivery stops for good. ' +
  'Refused when the entity spent in the last 24 hours unless confirm_recent_spend=true after the user explicitly accepts it; prefer pausing first ' +
  `(${META_ADS_WRITE_TOOL} UPDATE status=PAUSED). ${PREVIEW_CONFIRM}`;

export const META_TOOLKIT_V1_TOOL_NAMES = [
  'list_meta_ads_campaigns',
  'get_meta_ads_metrics',
  'call_meta_ads_insights_api',
  'call_meta_marketing_api',
] as const;

export type MetaToolkitToolName = (typeof META_TOOLKIT_V1_TOOL_NAMES)[number];

/** ENG-2268 D2: external v1 is reads-only, regardless of plan or granted Meta scopes. */
export const META_TOOLKIT_V1_ACTIONS = ['LIST', 'GET', 'PREVIEW', 'SEARCH', 'GET_MATCH_QUALITY'] as const;

const READ_ACTIONS = new Set<string>(META_TOOLKIT_V1_ACTIONS);

/**
 * ENG-3652: the read actions each entity_type has in AgentModeService. TARGETING and PAGE are left out: their handlers
 * ignore the action, so any read action works there.
 */
const ENTITY_READ_ACTIONS = new Map<string, readonly string[]>([
  ['CAMPAIGN', ['LIST', 'GET']],
  ['AD_SET', ['LIST', 'GET']],
  ['AD_CREATIVE', ['LIST', 'GET', 'PREVIEW']],
  ['AD', ['LIST', 'GET', 'PREVIEW']],
  ['CUSTOM_AUDIENCE', ['LIST']],
  ['DATASET', ['LIST', 'GET_MATCH_QUALITY']],
]);

export { MetaToolkitRefusal };

function isV1Tool(name: string): name is MetaToolkitToolName {
  return (META_TOOLKIT_V1_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * Emma's shared descriptions name tools and fallbacks that only exist in Emma. The Zoma copy says what
 * Zoma offers instead (or drops the sentence); Emma's own definitions are unchanged.
 */
const ZOMA_DESCRIPTION_FIXES: ReadonlyArray<[RegExp, string]> = [
  // Zoma always runs against a connected ad account (the gateway refuses without one).
  [/\s*Works even without a Meta connected account \(falls back to legacy adAccount config\)\./g, ''],
  [/\s*\(works even without a connected Meta account\)/g, ''],
  // Zoma returns the insights rows inline; Emma's S3 offload and its reader tools are not on this surface.
  [/\s*\(If the result set is very large it may be offloaded to an S3 key readable with read_tool_response\/search_tool_response\.\)/g, ''],
  // Zoma lists the connected ad accounts in zoma_status.
  [/list_connected_accounts\(platform='meta'\)/g, 'zoma_status'],
  [/\blist_connected_accounts\b/g, 'zoma_status'],
  [/from list_meta_pages or PAGE LIST/g, 'from PAGE LIST'],
];

function applyZomaDescriptionFixes(node: any): void {
  if (!node || typeof node !== 'object') return;
  if (typeof node.description === 'string') {
    for (const [pattern, replacement] of ZOMA_DESCRIPTION_FIXES) node.description = node.description.replace(pattern, replacement);
  }
  for (const prop of Object.values(node.properties ?? {})) applyZomaDescriptionFixes(prop);
  if (node.items) applyZomaDescriptionFixes(node.items);
}

function narrowDefinition(definition: any): any {
  const def = JSON.parse(JSON.stringify(definition));
  applyZomaDescriptionFixes(def);
  applyZomaDescriptionFixes(def.inputSchema);
  // ENG-2747: client_id is removed below, so no shared Emma text may advertise it either, at the
  // tool or the parameter level (the toolkit list is public: docs, skill.md, anonymous tools/list).
  const stripClientId = (holder: any) => {
    if (holder && typeof holder.description === 'string') {
      holder.description = holder.description.replace(/\s*[^.]*\bclient_id\b[^.]*\./g, '');
    }
  };
  stripClientId(def);
  const props = def?.inputSchema?.properties;
  if (props) {
    // client_id is admin-only cross-client access: internal only (§4).
    delete props.client_id;
    for (const prop of Object.values(props)) stripClientId(prop);
    if (def.name === META_MARKETING_API_TOOL) {
      if (props.action?.enum) {
        props.action.enum = [...META_TOOLKIT_V1_ACTIONS, ...GUARDED_WRITE_ACTIONS, ...LIFECYCLE_WRITE_ACTIONS, ...CREATIVE_UPLOAD_ACTIONS];
      }
      props.confirm = {
        type: 'boolean',
        description: 'Writes only. Omit to get a PREVIEW (nothing changes). Set true only after the user explicitly approved that preview, together with its preview_token.',
      };
      props.preview_token = {
        type: 'string',
        description: 'Writes only. The preview_token returned by the preview the user approved. Single use, 15 minutes; the call must repeat the previewed arguments exactly.',
      };
      props.confirm_recent_spend = {
        type: 'boolean',
        description: 'ARCHIVE/DELETE only. Set true only when the user explicitly accepts stopping an entity that spent in the last 24 hours (or whose spend could not be checked). Part of the previewed arguments.',
      };
      // The waiver replay is not wired through the deck flow (§4).
      if (props.params?.properties) delete props.params.properties.override_tracking_check;
      // CREATE_PAUSED_BUNDLE is not on this surface, so its child props only advertised a one-call
      // campaign + ad set + ads create that CAMPAIGN CREATE then refused. The nested campaign
      // shape is accepted (flattenNestedCampaignCreate); the rest is one entity per call.
      const pp = props.params?.properties;
      if (pp) {
        // Emma's inert params.confirm says writes run only through her approval-deck UI; on Zoma
        // the top-level confirm + preview_token above is the approval, so the nested one contradicts it.
        delete pp.confirm;
        delete pp.ad_set;
        delete pp.ads;
        delete pp.requested_ad_count;
        if (pp.campaign) {
          pp.campaign = {
            type: 'object',
            description: 'CAMPAIGN CREATE only: the campaign fields (name, objective, special_ad_categories, ...) may be nested here instead of directly in params. Creates the campaign only; create the ad set and ads with their own calls.',
          };
        }
      }
    }
  }
  if (Array.isArray(def?.inputSchema?.required)) {
    def.inputSchema.required = def.inputSchema.required.filter((k: string) => k !== 'client_id');
  }
  return def;
}

/** ENG-3218: the zoma_custom_audiences definition as three single-purpose tools (zomaSplitAdsTools.ts). */
function splitAudienceDefinitions(base: any): any[] {
  // The read and delete tools advertise only their own properties (ZOMA_SPLIT_ADS_TOOLS props).
  return [
    splitAdsToolDefinition(base, AUDIENCES_READ_TOOL,
      'Read Meta custom audiences on the connected ad account. LIST; GET (audience_id); LIST_AD_SETS (audience_id → ad sets that include or exclude it). Read-only.'),
    splitAdsToolDefinition(base, AUDIENCES_WRITE_TOOL,
      'Create and change Meta custom audiences. Two calls: omit confirm to get a PREVIEW, then confirm=true + preview_token after the user approves it. ' +
      'CREATE (params.name + source: customer_list | website {pixel_id, retention_days ≤180, url_contains?, event_name?} | engagement {source_type page|ig_business, source_id, event?, retention_days ≤365} | lookalike {origin_audience_id, country, ratio_percent 1-10}); ' +
      'UPDATE (audience_id; params.name / description / rule); ADD_USERS / REMOVE_USERS (audience_id; params.emails / params.phones as plain text — Zoma normalizes and SHA-256 hashes them, raw values are never stored); ' +
      'EXCLUDE_CUSTOMERS (ad_set_ids + params.emails/phones or audience_id: creates or reuses a customer list and adds it to excluded_custom_audiences on those ad sets; the preview shows the targeting diff). ' +
      "A write is done only when verification is CONFIRMED. If the result is TERMS_NOT_ACCEPTED, relay terms_url so the user accepts Meta's Custom Audience Terms, then retry. To delete an audience use zoma_audiences_delete."),
    splitAdsToolDefinition(base, AUDIENCES_DELETE_TOOL,
      'Delete a Meta custom audience (audience_id). Two calls: omit confirm to get a PREVIEW, then confirm=true + preview_token after the user approves it. ' +
      'Refused while an active ad set uses the audience unless confirm_in_use=true, set only after the user explicitly agreed. Done only when verification is CONFIRMED.'),
  ];
}

/**
 * Return ONLY the v1 Meta Toolkit tool definitions (name, description, inputSchema).
 * Fails loudly when a v1 tool is missing from the registry. A silently shorter
 * manifest would read as a product change.
 */
/**
 * `opts.measurementReports`: whether this caller sees the ENG-3155 report tools (resolve per user with
 * measurementReportsEnabledForUserId); default: the global flag only.
 */
export function getMetaToolkitManifest(registry: McpToolRegistry = metaToolRegistry, opts: { measurementReports?: boolean; xMedia?: boolean } = {}) {
  const metaTools = META_TOOLKIT_V1_TOOL_NAMES.map((name) => {
    const tool = registry.getTool(name);
    if (!tool) throw new Error(`Meta Toolkit manifest: tool ${name} is not registered`);
    const def = narrowDefinition(tool.definition);
    if (name !== META_MARKETING_API_TOOL) return [def];
    // ENG-3193: advertised as read / write / delete tools; the legacy name still dispatches but is not listed.
    const read = splitAdsToolDefinition(def, META_ADS_READ_TOOL, META_ADS_READ_DESCRIPTION);
    // ENG-3756: paging is Zoma's own, so it is not in the definition shared with Emma.
    read.inputSchema.properties.after = { ...CREATIVE_LIST_AFTER_PROP };
    return [
      read,
      splitAdsToolDefinition(def, META_ADS_WRITE_TOOL, META_ADS_WRITE_DESCRIPTION, [...GUARDED_WRITE_ENTITIES, 'AD_CREATIVE']),
      splitAdsToolDefinition(def, META_ADS_DELETE_TOOL, META_ADS_DELETE_DESCRIPTION, GUARDED_WRITE_ENTITIES),
    ];
  }).flat();
  // ENG-2303: toolkit-local Zoma onboarding tools (handled by the gateway, not the registry).
  // ENG-2916: read-only account health + learning-phase tools (handled by the gateway).
  // Every description leads with a plain-language "Use when the user …" sentence (zomaUseWhen.ts).
  return withUseWhen([
    ...metaTools,
    ...SIGNAL_READ_DEFINITIONS.map((d) => JSON.parse(JSON.stringify(d))),
    ...EXPERIMENT_READ_DEFINITIONS.map((d) => JSON.parse(JSON.stringify(d))),
    // ENG-2980: experiment eligibility + A/B / lift writes (writes are preview → confirm).
    ...META_EXPERIMENT_WRITE_TOOL_DEFINITIONS.map((d) => JSON.parse(JSON.stringify(d))),
    JSON.parse(JSON.stringify(HELP_ARTICLE_DEFINITION)),
    ...DIAGNOSTICS_READ_DEFINITIONS.map((d) => JSON.parse(JSON.stringify(d))),
    ...META_HEALTH_TOOL_DEFINITIONS.map((d) => JSON.parse(JSON.stringify(d))),
    ...META_CATALOG_TOOL_DEFINITIONS.map((d) => JSON.parse(JSON.stringify(d))),
    // ENG-2925: product + product-set writes (deletes are preview → confirm) and the filter helper.
    ...META_CATALOG_WRITE_TOOL_DEFINITIONS.map((d) => JSON.parse(JSON.stringify(d))),
    // ENG-2927: catalog event sources (connect/disconnect are preview → confirm).
    ...META_EVENT_SOURCE_TOOL_DEFINITIONS.map((d) => JSON.parse(JSON.stringify(d))),
    // ENG-2926: catalog create/update, feeds, upload sessions, feed rules (deletes are preview → confirm).
    ...META_CATALOG_FEED_TOOL_DEFINITIONS.map((d) => JSON.parse(JSON.stringify(d))),
    ...META_PAGES_TOOL_DEFINITIONS.map((d) => JSON.parse(JSON.stringify(d))),
    // ENG-3040: read-only list of the connected ad accounts (handled by the gateway, before account resolution).
    JSON.parse(JSON.stringify(AD_ACCOUNTS_TOOL_DEFINITION)),
    // ENG-3033: boost an Instagram post (preview → confirm; campaign, ad set and ad created PAUSED).
    ...META_BOOST_TOOL_DEFINITIONS.map((d) => JSON.parse(JSON.stringify(d))),
    // ENG-3218: zoma_custom_audiences is advertised as read / write / delete tools; the legacy name still dispatches.
    ...zomaToolDefinitions(undefined, opts.xMedia).flatMap((d) => (d.name === CUSTOM_AUDIENCES_TOOL ? splitAudienceDefinitions(d) : [JSON.parse(JSON.stringify(d))])),
    // ENG-3134: the one reporting tool (spend, impressions, clicks, CTR, CPC, conversions, ROAS).
    JSON.parse(JSON.stringify(ZOMA_ADS_REPORT_DEFINITION)),
    // ENG-3155: the proactive measurement report and its schedule (dark until the flag or the caller's allowlist entry).
    ...((opts.measurementReports ?? measurementReportsEnabled())
      // ENG-3219: the schedule is advertised as read / write halves; the legacy zoma_report_schedule still dispatches.
      ? [ZOMA_MEASUREMENT_REPORT_DEFINITION, ZOMA_REPORT_SCHEDULE_READ_DEFINITION, ZOMA_REPORT_SCHEDULE_WRITE_DEFINITION].map((d) => JSON.parse(JSON.stringify(d)))
      : []),
  ]);
}

/** Throws MetaToolkitRefusal when the call is outside the v1 surface. */
export function assertMetaToolkitV1Call(name: string, args: any): void {
  if (isZomaTool(name) || isZomaAdsReportTool(name) || isZomaIndustryBenchmarkTool(name) || isMetaHealthTool(name) || isMetaCatalogTool(name) || isMetaCatalogWriteTool(name) || isMetaEventSourceTool(name) || isMetaCatalogFeedTool(name) || isMetaPagesTool(name) || isMetaBoostTool(name) || isMetaExperimentWriteTool(name) || name === AD_ACCOUNTS_TOOL_NAME) return;
  if (!isV1Tool(name)) {
    throw new MetaToolkitRefusal(`Tool ${name} is not part of the Meta Toolkit.`);
  }
  if (args && args.client_id !== undefined) {
    throw new MetaToolkitRefusal('client_id is not available to external Meta Toolkit callers.');
  }
  if (name !== 'call_meta_marketing_api') {
    // ENG-3730: `since` or `campaign_id` was ignored, so the answer covered other days or the whole account.
    const unused = unusedArgs(args, ['limit', ...Object.keys(metaToolRegistry.getTool(name)?.definition.inputSchema.properties ?? {})]);
    if (unused.length) throw new MetaToolkitRefusal(`${name} does not take ${unused.join(', ')}.`);
    const bareId = (id: unknown) => String(id ?? '').trim().replace(/^act_/, '');
    if (args?.object_type === 'account' && args.object_id && bareId(args.object_id) !== bareId(args.account_id)) {
      throw new MetaToolkitRefusal('object_type account reports on the whole account. For one campaign, ad set or ad, send its object_type with object_id.');
    }
    return;
  }

  const entity = String(args?.entity_type ?? '');
  const action = String(args?.action ?? '');
  const entityReads = ENTITY_READ_ACTIONS.get(entity);
  if (entityReads && READ_ACTIONS.has(action) && !entityReads.includes(action)) {
    throw new MetaToolkitRefusal(`${entity} read action must be one of ${entityReads.join(', ')}.`);
  }
  if (args?.params && args.params.override_tracking_check !== undefined) {
    throw new MetaToolkitRefusal('override_tracking_check is not available to external Meta Toolkit callers.');
  }
  if (READ_ACTIONS.has(action)) {
    // ENG-3650: the shared handler throws a plain error for an unknown entity_type, which reads as a Zoma outage (500).
    const entities: string[] = metaToolRegistry.getTool(name)?.definition.inputSchema.properties.entity_type.enum ?? [];
    if (!entities.includes(args.entity_type)) throw new MetaToolkitRefusal(`entity_type must be one of ${entities.join(', ')}.`);
    assertCreativeListCursor(args);
    return;
  }
  throw new MetaToolkitRefusal(`${entity} ${action} is not part of the Meta Toolkit v1 surface.`);
}

/**
 * Execute a Meta Toolkit call on behalf of an external agent. The call goes through the
 * shared registry dispatcher, flagged `externalMcp`, so the registry's own refusals
 * (internalOnly, anonymous, publish consent) and the handler's write guards all apply.
 * Authentication and metering are ENG-2283. This function assumes a resolved userId.
 */
export async function executeMetaToolkitCall(
  name: string,
  args: any,
  context: { userId: string; sessionId?: string; [k: string]: unknown },
  registry: McpToolRegistry = metaToolRegistry,
) {
  if (!context?.userId) throw new MetaToolkitRefusal('Meta Toolkit calls require an authenticated user.');
  assertMetaToolkitV1Call(name, args);
  try {
    return await registry.execute(name, args, { ...context, externalMcp: true });
  } catch (error) {
    // ENG-3654: an object from another ad account is the caller's to fix, and the message says how; it never names the owner.
    if (isMetaAccountScopeRefusal(error)) throw new MetaToolkitRefusal((error as Error).message);
    throw error;
  }
}
