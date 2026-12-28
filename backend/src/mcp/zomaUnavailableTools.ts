/**
 * ENG-3226: Zoma tools a caller cannot use today. They are left off tools/list and refused before any Meta call or
 * metering.
 *
 *   - Product catalogs, feeds, product sets, catalog event sources and business Pages: every one of
 *     these first reads the ad account's Business portfolio (readBusinessCatalogs, or the business's
 *     owned_pages), which Meta allows only with the business_management permission; product and catalog
 *     writes also need catalog_management. Meta App Review granted both on 2026-12-25. zomaCatalogAccess.ts
 *     decides who gets them: everyone, except callers from an app directory still reviewing Zoma, and only
 *     admins and flagged users while ZOMA_META_CATALOGS=off.
 *   - ads_library_search: Meta refuses it unless the person calling has a role on the Meta app
 *     ("App role required", code 10, subcode 2332004), and the Ad Library API only covers political/issue ads
 *     and ads delivered to the UK/EU. No customer can use it, so it is always unavailable.
 *   - meta_feed_rule_delete: Meta refuses DELETE /{rule id} for every caller ("Accesssing Deprecated Platform API
 *     Endpoint - GraphProductFeedRuleDelete", code 100), although its docs and API spec still list it. Seen in
 *     production on two feeds on 2026-12-25. Never listed; where catalogs are on, its refusal says how a rule can
 *     still be removed.
 *
 * meta_event_source_get_health stays: it reports whether the pixel fires and says when catalogs could not
 * be read.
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
  'meta_catalog_delete',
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
/** A catalog tool Meta has retired: refused even where catalogs are on. */
const FEED_RULE_DELETE = 'meta_feed_rule_delete';

/** Every tool that is unavailable unless catalogs are on for the caller (ad library and feed rule delete: even then). */
export const ZOMA_UNAVAILABLE_TOOLS: ReadonlySet<string> = new Set<string>([...CATALOG_TOOLS, ...AD_LIBRARY_TOOLS]);

const CATALOG_SET: ReadonlySet<string> = new Set<string>(CATALOG_TOOLS);

/** A tool that is available only where zomaCatalogAccess turns catalogs on. */
export function isCatalogGatedTool(toolName: string): boolean {
  return CATALOG_SET.has(toolName);
}

const CATALOG_UNAVAILABLE =
  'Product catalogs, product feeds and business Pages are not available in this app yet. ' +
  'Nothing was read or changed. Campaigns, ad sets, ads, audiences, pixels and reports work as usual.';
const AD_LIBRARY_UNAVAILABLE = 'Meta Ad Library search (competitor ads) is not available in Zoma yet. Nothing was searched.';
const FEED_RULE_DELETE_UNAVAILABLE =
  'Meta no longer lets apps delete a feed rule, so Zoma cannot remove one. Nothing was changed. ' +
  'Deleting the whole feed (meta_product_feed_delete) removes its rules too; the feed can then be created again without them.';

/**
 * The refusal for a call to an unavailable tool (null when the tool is available). `catalogsEnabled` is
 * metaCatalogsOfferedTo for the caller; without it the catalog tools are unavailable.
 */
export function zomaUnavailableToolMessage(toolName: string, catalogsEnabled = false): string | null {
  if (CATALOG_SET.has(toolName) && !catalogsEnabled) return CATALOG_UNAVAILABLE;
  if (toolName === FEED_RULE_DELETE) return FEED_RULE_DELETE_UNAVAILABLE;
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

/** True only for the exact refusal of meta_feed_rule_delete (zomaNextStep.ts). */
export function isFeedRuleDeleteRefusal(message: string): boolean {
  return message === FEED_RULE_DELETE_UNAVAILABLE;
}

/** A tools/list without the unavailable tools (the catalog tools stay when catalogs are on for the caller). */
export function withoutUnavailableTools<T extends { name: string }>(tools: T[], catalogsEnabled = false): T[] {
  return tools.filter((tool) => zomaUnavailableToolMessage(tool.name, catalogsEnabled) === null);
}
