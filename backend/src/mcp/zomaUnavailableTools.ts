/**
 * ENG-3226: Zoma tools that cannot work for any customer today, on any client (Claude, ChatGPT, Codex,
 * Cursor, Databricks). They are left off every tools/list and refused before any Meta call or metering.
 * Temporary: remove a name once it works with a customer's token.
 *
 *   - Product catalogs, feeds, product sets, catalog event sources and business Pages: every one of
 *     these first reads the ad account's Business portfolio (readBusinessCatalogs, or the business's
 *     owned_pages), which Meta allows only with the business_management permission. Zoma's Meta
 *     connection does not request it (meta.marketingScopes; removed 2026-03-11), and AgentWeb has not
 *     applied for it in Meta App Review, so no customer can grant it. Product writes would also need
 *     catalog_management, likewise not requested.
 *   - ads_library_search: Meta refuses the app itself ("Application does not have permission for this
 *     action", code 10, subcode 2332004). Cause not confirmed; it needs a check by an admin of the Meta app.
 *
 * meta_event_source_get_health stays: it reports whether the pixel fires and says when catalogs could not
 * be read. Prod usage events (Jul 10 – Dec 3 2026) hold no successful call of any tool below.
 */

const CATALOG_TOOLS = [
  // reads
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
  // writes
  'meta_catalog_create',
  'meta_catalog_update',
  'meta_product_create',
  'meta_update_product',
  'meta_delete_product',
  'meta_product_set_create',
  'meta_product_set_update',
  'meta_product_set_delete',
  'meta_product_feed_create',
  'meta_product_feed_update',
  'meta_product_feed_delete',
  'meta_feed_upload_create',
  'meta_feed_rule_create',
  'meta_feed_rule_delete',
  'meta_event_source_connect',
  'meta_event_source_disconnect',
] as const;

const AD_LIBRARY_TOOLS = ['ads_library_search'] as const;

export const ZOMA_UNAVAILABLE_TOOLS: ReadonlySet<string> = new Set<string>([...CATALOG_TOOLS, ...AD_LIBRARY_TOOLS]);

const CATALOG_SET: ReadonlySet<string> = new Set<string>(CATALOG_TOOLS);

const CATALOG_UNAVAILABLE =
  'Product catalogs, product feeds and business Pages are not available in Zoma yet: Meta has not given Zoma ' +
  'the permission they need. Nothing was read or changed. Campaigns, ad sets, ads, audiences, pixels and reports work as usual.';
const AD_LIBRARY_UNAVAILABLE = 'Meta Ad Library search (competitor ads) is not available in Zoma yet. Nothing was searched.';

/** The refusal for a call to an unavailable tool (null when the tool is available). */
export function zomaUnavailableToolMessage(toolName: string): string | null {
  if (CATALOG_SET.has(toolName)) return CATALOG_UNAVAILABLE;
  if ((AD_LIBRARY_TOOLS as readonly string[]).includes(toolName)) return AD_LIBRARY_UNAVAILABLE;
  return null;
}

/**
 * True only for the exact refusal above, so the next step can tell the agent not to retry (zomaNextStep.ts).
 * Exact match, not a substring: other errors echo the caller's own text (field names, params).
 */
export function isZomaUnavailableRefusal(message: string): boolean {
  return message === CATALOG_UNAVAILABLE || message === AD_LIBRARY_UNAVAILABLE;
}

/** A tools/list without the unavailable tools. */
export function withoutUnavailableTools<T extends { name: string }>(tools: T[]): T[] {
  return tools.filter((tool) => !ZOMA_UNAVAILABLE_TOOLS.has(tool.name));
}
