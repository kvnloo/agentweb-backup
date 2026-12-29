/**
 * ENG-2747 — MCP tool annotations (readOnlyHint / destructiveHint / idempotentHint / openWorldHint)
 * for every tool the Zoma toolkit advertises (Meta tools, Zoma onboarding tools, Google Ads tools).
 *
 * Why: marketplaces and MCP gateways (Databricks Unity Gateway, ChatGPT apps, the Claude directory)
 * use these hints to decide which calls need human approval. Before this, `tools/list` and
 * `GET /api/meta-toolkit/tools` returned only name, description and schema.
 *
 * Rule: a hint must never understate what a call can do. So the table is deny-by-default:
 *
 *   - A tool is read-only ONLY if its name is in READ_ONLY_TOOLKIT_TOOLS below.
 *   - Every other tool, including any tool added later that nobody has classified, is labelled
 *     a destructive write (readOnlyHint false, destructiveHint true). Nothing throws and nothing
 *     is dropped: forgetting to classify a new tool makes clients prompt more, never less.
 *   - A few non-read tools that are not destructive are listed in EXPLICIT_ANNOTATIONS.
 *
 * TO MARK A NEW READ TOOL read-only: add its name to READ_ONLY_TOOLKIT_TOOLS, after checking its
 * handler issues no write to Meta/Google or to our own state beyond usage metering.
 *
 * Tools that carry both reads and writes behind one name (the unlisted zoma_custom_audiences alias) stay on the
 * conservative default, so a client that honours the hint gates every call to them, reads included.
 * ENG-3193 split call_meta_marketing_api and call_google_ads_api into read / write / delete tools
 * (zomaSplitAdsTools.ts); only the read tools are listed below, the write and delete ones stay on
 * the destructive default.
 *
 * Inline `annotations` on a tool definition are ignored on purpose: this table is the one place
 * that decides, so a new tool cannot declare itself read-only by accident.
 */

export interface ToolkitToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

const READ_ONLY: ToolkitToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

const CONSERVATIVE_DEFAULT: ToolkitToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

/**
 * Tools verified read-only on 2026-11-12 (origin/main 5436fc962): the handler only issues reads.
 * Every tool in it leaves the ad account unchanged. EXPLICIT_ANNOTATIONS can still refine a member's hints.
 * (It was also the Databricks read-only allowlist until Databricks stage 2 opened every tool.)
 * Judgment calls:
 *  - call_meta_ads_insights_api creates Meta's transient async report run to fetch rows; it
 *    changes no ad, budget or status. Its hints say readOnlyHint false
 *    (EXPLICIT_ANNOTATIONS) because it starts a job on Meta.
 *  - call_google_ads_reporting_api is documented read-only in googleToolkitManifest.ts.
 */
export const READ_ONLY_TOOLKIT_TOOLS: ReadonlySet<string> = new Set([
  // Meta: campaigns and reporting
  'list_meta_ads_campaigns',
  // ENG-3193: meta_ads_read accepts only LIST/GET/PREVIEW/SEARCH/GET_MATCH_QUALITY (refused otherwise, zomaSplitAdsTools.ts).
  'meta_ads_read',
  // ENG-3218: zoma_audiences_read accepts only LIST/GET/LIST_AD_SETS (refused otherwise, zomaSplitAdsTools.ts).
  'zoma_audiences_read',
  'get_meta_ads_metrics',
  'call_meta_ads_insights_api',
  // Meta: datasets, pixels, conversions
  'ads_get_datasets',
  'ads_get_dataset_details',
  'ads_get_dataset_stats',
  'ads_pixel_event_read',
  'ads_get_customconversions',
  // Meta: experiments, activity, diagnostics
  'ads_experiment_list_tests',
  'ads_experiment_abtest_get_test',
  'ads_experiment_lift_get_test',
  'ads_experiment_check_eligibility',
  'ads_account_get_activity_logs',
  'meta_account_health',
  'meta_learning_phase',
  'meta_optimization_event_check',
  'ads_get_opportunity_score',
  // Meta: creative asset libraries (ENG-3032)
  'ads_get_ad_images',
  'ads_get_ad_videos',
  // Meta: catalogs, feeds, event sources (read tools only)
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
  'meta_event_source_get_health',
  'meta_event_source_get_recommendations',
  'meta_feed_upload_get',
  'meta_feed_rule_get',
  // Meta: pages, Instagram, Ad Library
  'ads_get_ad_account_pages',
  'ads_get_pages_for_business',
  'ads_get_user_pages',
  'ads_get_ig_accounts',
  'ads_get_ig_media',
  'ads_library_search',
  // Zoma reporting (ENG-3134): one Meta insights read
  'zoma_ads_report',
  // Zoma industry benchmark (ENG-3156): insights + ad creatives reads, static benchmark table
  'zoma_industry_benchmark',
  // Google Ads
  'call_google_ads_reporting_api',
  // ENG-3193: google_ads_read accepts only LIST and LOCATION SEARCH (refused otherwise, zomaSplitAdsTools.ts).
  'google_ads_read',
  // X Ads (ENG-3142): x_ads_read only issues GETs (lists + synchronous stats). x_ads_write stays on the default.
  'x_ads_read',
  // LinkedIn Ads: linkedin_ads_read only issues GETs (lists, targeting lookups, audience counts, adAnalytics). linkedin_ads_write stays on the default.
  'linkedin_ads_read',
  // YouTube Ads: youtube_ads_read only runs fixed GAQL reads (lists, reports, delivery diagnosis). youtube_ads_write stays on the default
  // (writes that can make ads live are open-world, like google_ads_write).
  'youtube_ads_read',
]);

/**
 * openWorldHint false: tools confined to the user's own connected ad accounts (and the platform's own
 * bounded catalogs, such as Meta targeting search or Google location search). OpenAI: "A tool confined
 * to a bounded private account, workspace, or catalog may use false, even when externally hosted."
 * Everything else keeps openWorldHint true, including tools that fetch a caller-supplied public URL
 * (meta_ads_write and google_ads_write creative/asset uploads), Ad Library search (public ads),
 * zoma_status (Stripe and connect links), and any tool nobody has classified. Writes that can make ads
 * live (x_ads_write, linkedin_ads_write, like meta_ads_write) also stay true: OpenAI's review guide puts
 * "write tools that post to public platforms ... publish content" in the open world.
 */
export const CLOSED_WORLD_TOOLKIT_TOOLS: ReadonlySet<string> = new Set([
  // Meta reads on the connected ad account
  'list_meta_ads_campaigns',
  'get_meta_ads_metrics',
  'meta_ads_read',
  'zoma_audiences_read',
  'ads_get_datasets',
  'ads_get_dataset_details',
  'ads_get_dataset_stats',
  'ads_pixel_event_read',
  'ads_get_customconversions',
  'ads_experiment_list_tests',
  'ads_experiment_abtest_get_test',
  'ads_experiment_lift_get_test',
  'ads_experiment_check_eligibility',
  'ads_account_get_activity_logs',
  'meta_account_health',
  'meta_learning_phase',
  'ads_get_opportunity_score',
  'ads_get_ad_images',
  'ads_get_ad_videos',
  'meta_event_source_get_health',
  'ads_get_ad_account_pages',
  'ads_get_user_pages',
  'ads_get_ig_accounts',
  'ads_get_ig_media',
  'zoma_ads_report',
  'zoma_industry_benchmark',
  // Meta writes on the connected ad account (no caller-supplied URL is fetched)
  'meta_ads_delete',
  'zoma_audiences_write',
  'zoma_audiences_delete',
  'ads_experiment_abtest_create_test',
  'ads_experiment_abtest_update_test',
  'ads_experiment_lift_create_test',
  'ads_boost_ig_post',
  // Google, X, LinkedIn on the connected ad account
  'google_ads_read',
  'google_ads_remove',
  'call_google_ads_reporting_api',
  'x_ads_read',
  'linkedin_ads_read',
  'youtube_ads_read',
]);

/** Tools that are not read-only but whose effect is narrower than the conservative default. */
const EXPLICIT_ANNOTATIONS: Readonly<Record<string, ToolkitToolAnnotations>> = Object.freeze({
  // Starts an async insights report run on Meta (POST /<node>/insights → report_run_id, adsApis.ts),
  // then polls it. OpenAI: starting a stateful job is not read-only. It changes no ad, budget or status.
  call_meta_ads_insights_api: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  // Explains an error code from a static table; makes no Meta call.
  ads_get_help_article: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  ads_get_errors: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // Reads this user's own usage record; talks to no outside service.
  zoma_support_ticket: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  zoma_usage: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // Mints a Stripe setup link when payment is missing (can create a Stripe customer and Checkout session).
  zoma_status: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  // Mints a one-time presigned upload URL under the caller's own prefix.
  zoma_prepare_upload: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  // ENG-3155: reads Meta insights and CRM data; its only write is the hosted copy of the report itself
  // (an S3 upload), which is persisting an artifact, so not read-only. The hosted link is public.
  zoma_measurement_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  // ENG-3155: changes only Zoma's own report-email schedule, never the ads.
  zoma_report_schedule: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // ENG-3219: GET only (refused otherwise, assertReportScheduleToolCall); reads Zoma's own schedule table.
  zoma_report_schedule_read: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  zoma_report_schedule_write: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
});

/**
 * Human-readable tool titles (MCP 2025-06-18 Tool.title, also sent as annotations.title). The Claude
 * directory requires a title on every tool; ChatGPT shows it as the tool's name. At most 40 characters,
 * Title Case, and never naming Claude, Anthropic, ChatGPT or MCP.
 *
 * Every tool the toolkit can advertise needs an entry, including the ones zomaUnavailableTools.ts hides
 * today (they get their title back with them). The ENG-2747 annotation test fails on a missing entry.
 */
export const TOOLKIT_TOOL_TITLES: Readonly<Record<string, string>> = Object.freeze({
  // Meta: campaigns, reporting, changes
  list_meta_ads_campaigns: 'List Meta Ad Campaigns',
  get_meta_ads_metrics: 'Get Meta Campaign Metrics',
  call_meta_ads_insights_api: 'Run a Meta Ads Insights Report',
  meta_ads_read: 'Read Meta Ads',
  meta_ads_write: 'Change Meta Ads',
  meta_ads_delete: 'Archive or Delete Meta Ads',
  // Meta: datasets, pixels, conversions
  ads_get_datasets: 'List Meta Pixels and Datasets',
  ads_get_dataset_details: 'Get Meta Pixel Details',
  ads_get_dataset_stats: 'Get Meta Pixel Event Stats',
  ads_pixel_event_read: 'Read Meta Pixel Event Rules',
  ads_get_customconversions: 'List Meta Custom Conversions',
  // Meta: experiments, activity, diagnostics
  ads_experiment_list_tests: 'List Meta Ad Experiments',
  ads_experiment_abtest_get_test: 'Get a Meta A/B Test',
  ads_experiment_lift_get_test: 'Get a Meta Lift Study',
  ads_experiment_check_eligibility: 'Check Meta Experiment Eligibility',
  ads_experiment_abtest_create_test: 'Create a Meta A/B Test',
  ads_experiment_abtest_update_test: 'Update a Meta A/B Test',
  ads_experiment_lift_create_test: 'Create a Meta Lift Study',
  ads_get_help_article: 'Get a Meta Ads Help Article',
  ads_account_get_activity_logs: 'Get Meta Ad Account Activity',
  ads_get_errors: 'Explain a Meta Ads Error',
  meta_account_health: 'Check Meta Ad Account Health',
  meta_learning_phase: 'Check Meta Learning Phase',
  meta_optimization_event_check: 'Check Ad Set Optimization Events',
  ads_get_opportunity_score: 'Get Meta Opportunity Score',
  ads_get_ad_images: 'List Meta Ad Images',
  ads_get_ad_videos: 'List Meta Ad Videos',
  // Meta: catalogs, feeds, event sources (hidden today, zomaUnavailableTools.ts)
  meta_list_catalogs: 'List Meta Product Catalogs',
  meta_list_products: 'List Meta Catalog Products',
  meta_list_product_sets: 'List Meta Product Sets',
  meta_list_product_feeds: 'List Meta Product Feeds',
  meta_list_dpa_eligible_catalogs: 'List Catalogs Ready for Dynamic Ads',
  meta_get_catalog_diagnostics: 'Get Meta Catalog Diagnostics',
  meta_get_dynamic_ads_health: 'Check Meta Dynamic Ads Health',
  meta_get_catalog_data_sources: 'Get Meta Catalog Data Sources',
  meta_get_suggested_filter: 'Suggest a Product Set Filter',
  meta_event_source_get: 'List Pixels Connected to a Catalog',
  meta_event_source_get_catalogs: 'List Catalogs Connected to a Pixel',
  meta_event_source_get_health: 'Check Meta Pixel Health',
  meta_event_source_get_recommendations: 'Get Catalog Pixel Recommendations',
  meta_event_source_connect: 'Connect a Pixel to a Catalog',
  meta_event_source_disconnect: 'Disconnect a Pixel from a Catalog',
  meta_feed_upload_get: 'Get Meta Feed Upload Status',
  meta_feed_rule_get: 'List Meta Feed Rules',
  meta_catalog_create: 'Create a Meta Catalog',
  meta_catalog_update: 'Rename a Meta Catalog',
  meta_catalog_delete: 'Delete a Meta Catalog',
  meta_product_create: 'Add a Meta Catalog Product',
  meta_update_product: 'Update a Meta Catalog Product',
  meta_delete_product: 'Delete a Meta Catalog Product',
  meta_product_set_create: 'Create a Meta Product Set',
  meta_product_set_update: 'Update a Meta Product Set',
  meta_product_set_delete: 'Delete a Meta Product Set',
  meta_product_feed_create: 'Create a Meta Product Feed',
  meta_product_feed_update: 'Update a Meta Product Feed',
  meta_product_feed_delete: 'Delete a Meta Product Feed',
  meta_feed_upload_create: 'Refresh a Meta Product Feed',
  meta_feed_rule_create: 'Create a Meta Feed Rule',
  meta_feed_rule_delete: 'Delete a Meta Feed Rule',
  // Meta: pages, Instagram, Ad Library, boosting
  ads_get_ad_account_pages: 'List Ad Account Facebook Pages',
  ads_get_pages_for_business: 'List Business Facebook Pages',
  ads_get_user_pages: 'List Your Facebook Pages',
  ads_get_ig_accounts: 'List Instagram Accounts',
  ads_get_ig_media: 'List Instagram Posts',
  ads_library_search: 'Search the Meta Ad Library',
  ads_boost_ig_post: 'Boost an Instagram Post',
  // Zoma account, uploads, audiences, reports
  zoma_status: 'Zoma Setup Status',
  zoma_support_ticket: 'File a Zoma Support Ticket',
  zoma_usage: 'Zoma Usage',
  zoma_prepare_upload: 'Prepare a File Upload',
  zoma_audiences_read: 'Read Meta Audiences',
  zoma_audiences_write: 'Change Meta Audiences',
  zoma_audiences_delete: 'Delete a Meta Audience',
  zoma_ads_report: 'Meta Ads Performance Report',
  zoma_industry_benchmark: 'Compare to Industry Benchmarks',
  zoma_measurement_report: 'Meta Ads Measurement Report',
  zoma_report_schedule_read: 'Read Report Email Schedule',
  zoma_report_schedule_write: 'Change Report Email Schedule',
  // Google Ads
  google_ads_read: 'Read Google Ads',
  google_ads_write: 'Change Google Ads',
  google_ads_remove: 'Remove Google Ads Keywords',
  call_google_ads_reporting_api: 'Google Ads Performance Report',
  // X Ads, LinkedIn Ads
  x_ads_read: 'Read X Ads',
  x_ads_write: 'Change X Ads',
  linkedin_ads_read: 'Read LinkedIn Ads',
  linkedin_ads_write: 'Change LinkedIn Ads',
  // YouTube Ads
  youtube_ads_read: 'Read YouTube Ads',
  youtube_ads_write: 'Change YouTube Ads',
});

/** The table's title for a tool, or undefined when it has none (own keys only). */
export function getToolkitToolTitle(name: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(TOOLKIT_TOOL_TITLES, name) ? TOOLKIT_TOOL_TITLES[name] : undefined;
}

/** A title is never missing from tools/list: an unlisted tool gets one derived from its name (the test still fails). */
function titleFor(name: string): string {
  return getToolkitToolTitle(name) ?? name.split('_').filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
}

/** Annotations for one tool name. Always returns a fresh object; never throws. */
export function getToolkitToolAnnotations(name: string): ToolkitToolAnnotations {
  if (Object.prototype.hasOwnProperty.call(EXPLICIT_ANNOTATIONS, name)) return { ...EXPLICIT_ANNOTATIONS[name] };
  const base = READ_ONLY_TOOLKIT_TOOLS.has(name) ? READ_ONLY : CONSERVATIVE_DEFAULT;
  return { ...base, openWorldHint: !CLOSED_WORLD_TOOLKIT_TOOLS.has(name) };
}

/**
 * Attach the title and annotations to every advertised tool definition (returns new objects). The title
 * goes both on the tool (MCP 2025-06-18 Tool.title) and in annotations.title (older clients read it there).
 */
export function annotateToolkitTools<T extends { name: string }>(
  defs: T[],
): Array<T & { title: string; annotations: ToolkitToolAnnotations & { title: string } }> {
  return defs.map((def) => {
    const title = titleFor(def.name);
    return { ...def, title, annotations: { title, ...getToolkitToolAnnotations(def.name) } };
  });
}
