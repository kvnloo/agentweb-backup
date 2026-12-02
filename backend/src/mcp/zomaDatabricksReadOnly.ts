/**
 * ENG-2747 / ENG-2781 decision 4 (Harsha, 2026-11-03, option B): Zoma is read-only on Databricks.
 * Writes are disabled for Databricks-origin tokens until server-enforced human approval exists,
 * because an agent running inside a Databricks workflow can confirm its own previews.
 *
 * How a Databricks caller is recognised: Databricks connects to Zoma over OAuth, registering a
 * client whose redirect URI is on the customer's workspace host (documented as
 * https://<workspace-hostname>/login/oauth/http.html). Any OAuth client with a redirect URI on a
 * Databricks host is treated as Databricks-origin. `aw_` keys and Zoma device tokens carry no
 * client, so the Databricks listing must offer OAuth only.
 *
 * What a Databricks caller may call (deny-by-default):
 *   - tools in READ_ONLY_TOOLKIT_TOOLS (verified reads),
 *   - zoma_status, zoma_usage, ads_get_errors, ads_get_help_article (onboarding / local reads),
 *     (including meta_ads_read and google_ads_read, ENG-3193),
 *   - the legacy call_meta_marketing_api (still callable, no longer listed) with a read action
 *     (LIST, GET, PREVIEW, SEARCH, GET_MATCH_QUALITY) and no confirm / preview_token.
 * Everything else, including tools added later, is refused and hidden from tools/list.
 * Some allowed reads are also left off tools/list while they cannot work (DATABRICKS_UNLISTED_TOOLS).
 */
import { READ_ONLY_TOOLKIT_TOOLS } from './toolkitToolAnnotations';

/** Hosts Databricks serves workspaces from (AWS, Azure, GCP). Matched as a dot-boundary suffix. */
const DATABRICKS_HOST_SUFFIXES = [
  'databricks.com', // AWS and GCP workspaces
  'azuredatabricks.net', // Azure
  'databricks.azure.cn', // Azure China
  'cloud.databricks.us', // AWS GovCloud
  'databricksapps.com', // Databricks Apps
];

const DATABRICKS_EXTRA_ALLOWED = new Set(['zoma_status', 'zoma_usage', 'ads_get_errors', 'ads_get_help_article']);

/** Same list as META_TOOLKIT_V1_ACTIONS in metaToolkitManifest.ts (kept local to avoid an import cycle). */
const MARKETING_API_READ_ACTIONS = new Set(['LIST', 'GET', 'PREVIEW', 'SEARCH', 'GET_MATCH_QUALITY']);

export function isDatabricksRedirectUri(uri: string): boolean {
  let host: string;
  try {
    host = new URL(uri).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return false;
  }
  return DATABRICKS_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
}

export function isDatabricksClient(redirectUris: readonly string[] | null | undefined): boolean {
  return Array.isArray(redirectUris) && redirectUris.some((u) => typeof u === 'string' && isDatabricksRedirectUri(u));
}

/** True when a Databricks-origin caller may make this call. */
export function isDatabricksAllowedCall(toolName: string, args: unknown): boolean {
  if (READ_ONLY_TOOLKIT_TOOLS.has(toolName) || DATABRICKS_EXTRA_ALLOWED.has(toolName)) return true;
  if (toolName === 'call_meta_marketing_api') {
    const a = (args ?? {}) as Record<string, unknown>;
    return MARKETING_API_READ_ACTIONS.has(String(a.action ?? '')) && a.confirm === undefined && a.preview_token === undefined;
  }
  return false;
}

export const DATABRICKS_READ_ONLY_MESSAGE =
  'Zoma on Databricks is read-only: this call can change your ad account, so it is not available from Databricks. ' +
  'Reads work here. To make changes, connect Zoma directly from Claude, ChatGPT, Codex or Cursor (https://api.agentweb.pro/api/meta-toolkit/skill.md).';

/**
 * ENG-3226: reads that fail for every customer today, so Databricks does not list them. Each was refused
 * by Meta through the Databricks gateway on 2026-12-02. Temporary: remove a name once it works with a
 * customer's token.
 *   - Catalog, feed, event-source and business-Page reads need Meta's business_management permission,
 *     which Zoma does not request (removed 2026-03-11; customers can grant it only once Meta gives the
 *     app Advanced Access). meta_event_source_get_health stays: it still reports whether the pixel fires.
 *   - ads_library_search is refused by Meta ("Application does not have permission for this action").
 * Listing only: the gate is unchanged, so a direct call still returns Meta's own reason.
 */
export const DATABRICKS_UNLISTED_TOOLS: ReadonlySet<string> = new Set([
  'meta_list_catalogs',
  'meta_list_products',
  'meta_list_product_sets',
  'meta_list_product_feeds',
  'meta_list_dpa_eligible_catalogs',
  'meta_get_catalog_diagnostics',
  'meta_get_dynamic_ads_health',
  'meta_get_catalog_data_sources',
  'meta_get_suggested_filter',
  'meta_event_source_get',
  'meta_event_source_get_catalogs',
  'meta_event_source_get_recommendations',
  'meta_feed_upload_get',
  'meta_feed_rule_get',
  'ads_get_pages_for_business',
  'ads_library_search',
]);

/**
 * The tools a Databricks-origin caller sees: allowed tools that can work today. Meta and Google reads are
 * their own read-only tools (meta_ads_read, google_ads_read — ENG-3193), so nothing needs narrowing here.
 */
export function databricksToolView<T extends { name: string }>(tools: T[]): T[] {
  return tools.filter(
    (tool) => (READ_ONLY_TOOLKIT_TOOLS.has(tool.name) || DATABRICKS_EXTRA_ALLOWED.has(tool.name)) && !DATABRICKS_UNLISTED_TOOLS.has(tool.name),
  );
}
