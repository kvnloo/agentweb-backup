/**
 * ENG-2823 — Zoma Google Ads toolkit manifest (provider #2; Meta's is metaToolkitManifest.ts).
 *
 * A pure filter over emma/googleAdsTools, which holds the same handler objects Emma
 * registers, so the full Emma registry is never imported and no handler is re-implemented.
 *
 * Surface (enforced twice — narrowed in the advertised schema AND refused at call time):
 *   - call_google_ads_reporting_api: all modes (read-only tool).
 *   - call_google_ads_api reads: LIST of BUDGET, CAMPAIGN, AD_GROUP, KEYWORD, AD,
 *     BIDDING_STRATEGY, CONVERSION_ACTION; LOCATION SEARCH.
 *   - call_google_ads_api guarded writes (googleToolkitWrites.ts): BUDGET CREATE/UPDATE,
 *     CAMPAIGN CREATE (PMax with brand)/UPDATE status|name/REMOVE (ENG-3184), AD_GROUP CREATE/UPDATE status|name+cpc_bid (ENG-2959),
 *     CAMPAIGN_CONVERSION_GOAL UPDATE; ENG-2928: KEYWORD ADD/UPDATE status/REMOVE/ADD_NEGATIVE,
 *     AD CREATE (responsive search)/UPDATE status|RSA content (ENG-2979), ASSET_GROUP CREATE/UPDATE status.
 *   - call_google_ads_api direct (non-spending) write: ASSET UPLOAD — no preview token, but the
 *     same write gate, key scope, read-back and metering.
 * Everything else (other REMOVEs, display ads, campaign assets/criteria, conversions, client_id,
 * override_tracking_check) is refused.
 *
 * ENG-3193: call_google_ads_api is advertised as google_ads_read / google_ads_write /
 * google_ads_remove (zomaSplitAdsTools.ts); the gateway maps each to call_google_ads_api, so the
 * checks below are unchanged.
 */
import { googleAdsToolRegistry, GOOGLE_ADS_TOOL_NAMES } from '../emma/googleAdsTools';
import type { McpToolRegistry } from './server/registry';
import { MetaToolkitRefusal, unusedArgs } from './metaToolkitErrors';
import { withUseWhen } from './zomaUseWhen';
import {
  GOOGLE_ADS_API_TOOL, GOOGLE_ADS_READ_TOOL, GOOGLE_ADS_REMOVE_TOOL, GOOGLE_ADS_WRITE_TOOL, splitAdsToolDefinition,
} from './zomaSplitAdsTools';

export const GOOGLE_TOOLKIT_TOOL_NAMES = GOOGLE_ADS_TOOL_NAMES;
export type GoogleToolkitToolName = (typeof GOOGLE_TOOLKIT_TOOL_NAMES)[number];

export const GOOGLE_READ_ACTIONS: Record<string, readonly string[]> = {
  BUDGET: ['LIST'],
  CAMPAIGN: ['LIST'],
  AD_GROUP: ['LIST'],
  KEYWORD: ['LIST'],
  AD: ['LIST'],
  BIDDING_STRATEGY: ['LIST'],
  CONVERSION_ACTION: ['LIST'],
  CAMPAIGN_CONVERSION_GOAL: ['LIST'],
  LOCATION: ['SEARCH'],
};

/**
 * ENG-3730: what each read looks at (adsCrmApis.ts) besides the customer; the others answer for the whole account. Below a
 * campaign or ad group, the ids above it are true of every row, so they are taken too. `limit` and `fields` don't change which rows are meant.
 */
const GOOGLE_READ_ARGS: Record<string, readonly string[]> = {
  AD_GROUP: ['campaign_resource_name', 'campaign_id'],
  KEYWORD: ['ad_group_resource_name', 'campaign_resource_name', 'campaign_id'],
  AD: ['ad_group_resource_name', 'campaign_resource_name', 'campaign_id'],
  CAMPAIGN_CONVERSION_GOAL: ['campaign_id'],
  LOCATION: ['query', 'locale'],
};

export const GOOGLE_GUARDED_WRITES: Record<string, readonly string[]> = {
  BUDGET: ['CREATE', 'UPDATE'],
  CAMPAIGN: ['CREATE', 'UPDATE', 'REMOVE'],
  AD_GROUP: ['CREATE', 'UPDATE'],
  CAMPAIGN_CONVERSION_GOAL: ['UPDATE'],
  KEYWORD: ['ADD', 'UPDATE', 'REMOVE', 'ADD_NEGATIVE'],
  AD: ['CREATE', 'UPDATE'],
  ASSET_GROUP: ['CREATE', 'UPDATE'],
};

/** ENG-2928: writes that cannot spend, so they skip the preview token (see googleToolkitWrites). */
export const GOOGLE_DIRECT_WRITES: Record<string, readonly string[]> = {
  ASSET: ['UPLOAD'],
};

export function isGoogleToolkitTool(name: string): name is GoogleToolkitToolName {
  return (GOOGLE_TOOLKIT_TOOL_NAMES as readonly string[]).includes(name);
}

/** ENG-3464: own-key lookup, so `constructor`/`__proto__` etc. find nothing instead of a built-in. */
function ownActions(table: Record<string, readonly string[]>, entity: string): readonly string[] {
  return Object.prototype.hasOwnProperty.call(table, entity) ? table[entity] : [];
}

export function isGoogleGuardedWrite(name: string, args: any): boolean {
  return name === 'call_google_ads_api'
    && ownActions(GOOGLE_GUARDED_WRITES, String(args?.entity_type)).includes(String(args?.action));
}

/** Any write (guarded or direct): needs the write key scope, the write gate, and is metered. */
export function isGoogleToolkitWrite(name: string, args: any): boolean {
  return isGoogleGuardedWrite(name, args) || (name === 'call_google_ads_api'
    && ownActions(GOOGLE_DIRECT_WRITES, String(args?.entity_type)).includes(String(args?.action)));
}

// Arguments an external caller may send to call_google_ads_api (schema is narrowed to these).
const API_ARGS = [
  'biddable', 'resource_name', 'campaign_id', 'customer_id', 'entity_type', 'action', 'name', 'type', 'budget_resource_name', 'explicitly_shared',
  'bidding_strategy', 'bidding_strategy_resource_name', 'bidding_strategy_target',
  'location_target_ids', 'campaign_resource_name', 'ad_group_resource_name', 'query', 'status', 'target_search_network', 'target_content_network',
  'brand_business_name', 'brand_logo_asset_resource_name', 'keywords', 'criterion_resource_name', 'ad_resource_name',
  'headlines', 'descriptions', 'final_url', 'long_headlines', 'square_image_assets', 'landscape_image_assets',
  'logo_assets', 'video_assets', 'asset_group_resource_name',
];

const GOOGLE_PREVIEW_CONFIRM =
  'Every write is two calls: first without confirm (returns a PREVIEW and preview_token, nothing changes), show the preview to the user, ' +
  'then after their explicit approval repeat the exact same call with confirm=true and the preview_token. ' +
  'A write is done only when the result says verification CONFIRMED.';

// ENG-3193: call_google_ads_api is advertised as three tools so none mixes reads and writes.
const GOOGLE_ADS_READ_DESCRIPTION =
  'Google Ads reads; nothing changes. LIST of BUDGET, CAMPAIGN, AD_GROUP (campaign_resource_name), KEYWORD/AD (ad_group_resource_name), ' +
  'BIDDING_STRATEGY, CONVERSION_ACTION, CAMPAIGN_CONVERSION_GOAL (campaign_id?); LOCATION SEARCH (query). ' +
  `To create or edit use ${GOOGLE_ADS_WRITE_TOOL}; to remove a keyword or campaign use ${GOOGLE_ADS_REMOVE_TOOL}. Performance reports: call_google_ads_reporting_api.`;

const GOOGLE_ADS_WRITE_DESCRIPTION =
  'Google Ads changes. Guarded writes: BUDGET CREATE (name, amount, explicitly_shared?) / UPDATE (budget_resource_name, amount); ' +
  'CAMPAIGN CREATE (name, type SEARCH|PERFORMANCE_MAX, budget_resource_name, bidding_strategy | bidding_strategy_resource_name, location_target_ids?, target_search_network?, target_content_network?) / UPDATE (campaign_resource_name, status | name | target_search_network | target_content_network); ' +
  'Search campaigns are created on Google Search only: search partners (target_search_network) and the Display Network (target_content_network) are off unless set true; without location_target_ids a campaign can serve in every country. ' +
  'AD_GROUP CREATE (name, campaign_resource_name, type SEARCH_STANDARD, cpc_bid?) / UPDATE (ad_group_resource_name, status | name? cpc_bid?). ' +
  'CAMPAIGN/AD_GROUP UPDATE: status is sent alone; a rename, network change or ad-group max CPC change is its own preview showing current vs new (cpc_bid also in micros). ' +
  'CAMPAIGN_CONVERSION_GOAL UPDATE (resource_name from LIST, biddable boolean only): preview shows campaign, category, origin and current/new biddable. ' +
  `${GOOGLE_PREVIEW_CONFIRM} ` +
  'New campaigns and ad groups are always created PAUSED; enabling (status=ENABLED) is its own separate preview and approval. Check intended Search ad groups, keywords and ads or Performance Max asset groups separately. ENABLED is not proof of delivery; check impressions. ' +
  'Budgets are in MAJOR units of the account currency (amount: 50 = $50.00/day); the preview echoes the micros. ' +
  'A shared budget (explicitly_shared) caps every campaign attached to it; the preview names how many. ' +
  'KEYWORD ADD (ad_group_resource_name, keywords[{text, matchType BROAD|PHRASE|EXACT}]) / UPDATE (criterion_resource_name, status) / ' +
  'ADD_NEGATIVE (keywords, and exactly one of ad_group_resource_name or campaign_resource_name). ' +
  'AD CREATE responsive search ad (ad_group_resource_name, headlines 3-15 of <=30 chars, descriptions 2-4 of <=90 chars, final_url https) / UPDATE (ad_resource_name, and either status alone or any of headlines / descriptions / final_url for a responsive search ad; the preview shows current vs new). ' +
  'Performance Max end to end: ASSET UPLOAD the logo (asset_type LOGO) and images → BUDGET CREATE → CAMPAIGN CREATE type PERFORMANCE_MAX with brand_business_name (<=25 chars) + brand_logo_asset_resource_name → ' +
  'ASSET_GROUP CREATE (name, campaign_resource_name, final_url, headlines 3-15 <=30, long_headlines 1-5 <=90, descriptions 2-5 <=90 with one <=60, square_image_assets, landscape_image_assets, logo_assets?, video_assets?) → ' +
  'ASSET_GROUP UPDATE status=ENABLED and CAMPAIGN UPDATE status=ENABLED. ' +
  'ASSET UPLOAD (asset_type IMAGE|LOGO with data = https image URL or zoma_prepare_upload file_url; TEXT with data = the text; VIDEO with data = YouTube video id; name) cannot spend, so it runs without a preview but is still read back. ' +
  'Keywords, ads and asset groups are always created PAUSED; enabling each is its own preview and approval. ' +
  `Read resource names with ${GOOGLE_ADS_READ_TOOL}; remove a keyword or campaign with ${GOOGLE_ADS_REMOVE_TOOL}. ` +
  'Display campaigns and ads, campaign assets and other conversion writes are not available.';

const GOOGLE_ADS_REMOVE_DESCRIPTION =
  'Google Ads removal: KEYWORD REMOVE (criterion_resource_name from KEYWORD LIST) permanently removes the keyword from its ad group. ' +
  'CAMPAIGN REMOVE (campaign_resource_name from CAMPAIGN LIST) permanently removes the campaign: a removed campaign cannot be enabled again, and its history stays in reporting. ' +
  `To stop a keyword or campaign without removing it, use ${GOOGLE_ADS_WRITE_TOOL} KEYWORD UPDATE or CAMPAIGN UPDATE status=PAUSED. ${GOOGLE_PREVIEW_CONFIRM} ` +
  'Removing other entities is not available.';

/** Parameter descriptions written for the Zoma surface (the shared Emma ones name actions and tools Zoma does not offer). */
const ZOMA_PARAM_DESCRIPTIONS: Record<string, string> = {
  customer_id: 'Google Ads customer id (numeric, no dashes), from zoma_status.',
  campaign_resource_name: 'customers/<id>/campaigns/<id>, from CAMPAIGN LIST. Required for CAMPAIGN UPDATE / REMOVE, AD_GROUP LIST / CREATE and ASSET_GROUP CREATE; for KEYWORD ADD_NEGATIVE as the alternative to ad_group_resource_name.',
  ad_group_resource_name: 'customers/<id>/adGroups/<id>, from AD_GROUP LIST. Required for AD_GROUP UPDATE, KEYWORD LIST / ADD and AD LIST / CREATE; for KEYWORD ADD_NEGATIVE as the alternative to campaign_resource_name.',
  ad_resource_name: 'customers/<id>/adGroupAds/<adGroupId>~<adId>, from AD LIST. Required for AD UPDATE.',
  budget_resource_name: 'customers/<id>/campaignBudgets/<id>, from BUDGET LIST or BUDGET CREATE. Required for CAMPAIGN CREATE and BUDGET UPDATE.',
  criterion_resource_name: 'customers/<id>/adGroupCriteria/<adGroupId>~<id>, from KEYWORD LIST. Required for KEYWORD UPDATE and KEYWORD REMOVE.',
  asset_group_resource_name: 'customers/<id>/assetGroups/<id>, from ASSET_GROUP CREATE. Required for ASSET_GROUP UPDATE.',
  name: 'Writes only. BUDGET, CAMPAIGN, AD_GROUP or ASSET_GROUP CREATE and ASSET UPLOAD: the name. CAMPAIGN or AD_GROUP UPDATE: the new name (at most 255 characters).',
  location_target_ids: 'CAMPAIGN CREATE: Google location ids from LOCATION SEARCH. Omit only to serve in every country.',
  target_search_network: 'SEARCH CAMPAIGN CREATE / UPDATE: also show ads on Google search partner sites. Off unless true.',
  target_content_network: 'SEARCH CAMPAIGN CREATE / UPDATE: Display Network expansion (ads can also show on websites and apps, spending the same budget). Off unless true.',
};

function narrowApiDefinition(definition: any): any {
  const def = JSON.parse(JSON.stringify(definition));
  const props = def.inputSchema.properties;
  const kept: Record<string, any> = {};
  for (const key of API_ARGS) if (props[key]) kept[key] = props[key];
  const entities = [...new Set([...Object.keys(GOOGLE_READ_ACTIONS), ...Object.keys(GOOGLE_GUARDED_WRITES), ...Object.keys(GOOGLE_DIRECT_WRITES)])];
  kept.entity_type = { ...props.entity_type, enum: entities, description: 'The Google Ads object the action works on. The enum lists the ones this tool accepts.' };
  kept.action = { type: 'string', enum: ['LIST', 'SEARCH', 'CREATE', 'UPDATE', 'ADD', 'ADD_NEGATIVE', 'REMOVE', 'UPLOAD'], description: 'See the description for which entity supports which action.' };
  kept.status = { type: 'string', enum: ['ENABLED', 'PAUSED'], description: 'CAMPAIGN/AD_GROUP/KEYWORD/AD/ASSET_GROUP UPDATE only (alone, nothing else changes in the same call). Creates are always PAUSED.' };
  kept.keywords = { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, matchType: { type: 'string', enum: ['BROAD', 'PHRASE', 'EXACT'] } }, required: ['text', 'matchType'] }, description: 'KEYWORD ADD / ADD_NEGATIVE: 1-100 keywords (text <=80 chars, <=10 words).' };
  kept.type = { type: 'string', description: 'CAMPAIGN CREATE: SEARCH|PERFORMANCE_MAX. AD_GROUP CREATE: SEARCH_STANDARD. AD CREATE: RESPONSIVE_SEARCH_AD (default).' };
  kept.asset_type = { type: 'string', enum: ['IMAGE', 'LOGO', 'TEXT', 'VIDEO'], description: 'ASSET UPLOAD: IMAGE (marketing image), LOGO (square logo), TEXT, or VIDEO (YouTube).' };
  kept.data = { type: 'string', description: 'ASSET UPLOAD: IMAGE/LOGO → public https image URL or the file_url from zoma_prepare_upload; TEXT → the text (<=90 chars); VIDEO → the YouTube video id.' };
  kept.amount = { type: 'number', description: 'BUDGET CREATE/UPDATE: daily budget in MAJOR units of the account currency (50 = $50.00). Converted to micros; the preview echoes both.' };
  kept.cpc_bid = { type: 'number', description: 'AD_GROUP CREATE/UPDATE: max CPC bid in MAJOR units of the account currency (converted to micros).' };
  kept.cpc_bid_ceiling = { type: 'number', description: 'CAMPAIGN CREATE (TARGET_SPEND / TARGET_IMPRESSION_SHARE only): max CPC ceiling in MAJOR units of the account currency.' };
  kept.biddable = { type: 'boolean', description: 'CAMPAIGN_CONVERSION_GOAL UPDATE only: whether the goal drives campaign bidding.' };
  kept.resource_name = { type: 'string', description: 'CAMPAIGN_CONVERSION_GOAL UPDATE: customers/<customer_id>/campaignConversionGoals/<campaignId>~<CATEGORY>~<ORIGIN> from LIST.' };
  kept.campaign_id = { type: 'string', description: 'CAMPAIGN_CONVERSION_GOAL LIST only: optional numeric campaign filter.' };
  for (const [key, description] of Object.entries(ZOMA_PARAM_DESCRIPTIONS)) {
    kept[key] = { ...(props[key] ?? {}), type: kept[key]?.type ?? props[key]?.type ?? (key.startsWith('target_') ? 'boolean' : 'string'), description };
  }
  kept.location_target_ids = { type: 'array', items: { type: 'number' }, description: ZOMA_PARAM_DESCRIPTIONS.location_target_ids };
  kept.confirm = { type: 'boolean', description: 'Writes only. Omit to get a PREVIEW (nothing changes). Set true only after the user explicitly approved that preview, together with its preview_token.' };
  kept.preview_token = { type: 'string', description: 'Writes only. The preview_token returned by the preview the user approved. Single use, 15 minutes; the call must repeat the previewed arguments exactly.' };
  def.inputSchema = { ...def.inputSchema, properties: kept, required: ['customer_id', 'entity_type', 'action'] };
  return def;
}

/** Entities the write tool advertises: every guarded or direct write except a REMOVE-only one. */
const WRITE_ENTITIES = [...new Set([...Object.keys(GOOGLE_GUARDED_WRITES), ...Object.keys(GOOGLE_DIRECT_WRITES)])];
const REMOVE_ENTITIES = Object.keys(GOOGLE_GUARDED_WRITES).filter((e) => GOOGLE_GUARDED_WRITES[e].includes('REMOVE'));

function narrowDefinition(definition: any): any[] {
  if (definition.name === GOOGLE_ADS_API_TOOL) {
    // ENG-3193: advertised as read / write / remove tools; the legacy name still dispatches but is not listed.
    const base = narrowApiDefinition(definition);
    return [
      splitAdsToolDefinition(base, GOOGLE_ADS_READ_TOOL, GOOGLE_ADS_READ_DESCRIPTION, Object.keys(GOOGLE_READ_ACTIONS)),
      splitAdsToolDefinition(base, GOOGLE_ADS_WRITE_TOOL, GOOGLE_ADS_WRITE_DESCRIPTION, WRITE_ENTITIES),
      splitAdsToolDefinition(base, GOOGLE_ADS_REMOVE_TOOL, GOOGLE_ADS_REMOVE_DESCRIPTION, REMOVE_ENTITIES),
    ];
  }
  const def = JSON.parse(JSON.stringify(definition));
  delete def.inputSchema?.properties?.client_id;
  if (def.inputSchema?.properties?.customer_id) {
    def.inputSchema.properties.customer_id = { ...def.inputSchema.properties.customer_id, description: ZOMA_PARAM_DESCRIPTIONS.customer_id };
  }
  return [def];
}

/** Google toolkit tool definitions. Fails loudly when a tool is missing from the registry. */
export function getGoogleToolkitManifest(registry: McpToolRegistry = googleAdsToolRegistry) {
  return withUseWhen(GOOGLE_TOOLKIT_TOOL_NAMES.map((name) => {
    const tool = registry.getTool(name);
    if (!tool) throw new Error(`Google Ads toolkit manifest: tool ${name} is not registered`);
    return narrowDefinition(tool.definition);
  }).flat());
}

/** Throws MetaToolkitRefusal (the toolkit's tool-level refusal) when outside the surface. */
export function assertGoogleToolkitCall(name: string, args: any): void {
  if (!isGoogleToolkitTool(name)) throw new MetaToolkitRefusal(`Tool ${name} is not part of the Google Ads toolkit.`);
  if (args?.client_id !== undefined) throw new MetaToolkitRefusal('client_id is not available to external Google Ads toolkit callers.');
  if (args?.override_tracking_check !== undefined || args?.tracking_override_token !== undefined) {
    throw new MetaToolkitRefusal('override_tracking_check is not available to external Google Ads toolkit callers.');
  }
  if (name === 'call_google_ads_reporting_api') {
    // ENG-3723: `since` or `campaign_id` was ignored, so the answer covered other days or every campaign. Empty values change nothing.
    const unknown = unusedArgs(args, Object.keys(googleAdsToolRegistry.getTool(name)?.definition.inputSchema.properties ?? {}));
    if (unknown.length) throw new MetaToolkitRefusal(`${name} does not take ${unknown.join(', ')}.`);
    return;
  }
  const entity = String(args?.entity_type ?? '');
  const action = String(args?.action ?? '');
  if (ownActions(GOOGLE_READ_ACTIONS, entity).includes(action)) {
    const [unused] = unusedArgs(args, ['customer_id', 'entity_type', 'action', 'limit', 'fields', ...ownActions(GOOGLE_READ_ARGS, entity)]);
    if (unused) throw new MetaToolkitRefusal(`${entity} ${action} can't be narrowed by ${unused}. Send it without ${unused} and pick from the answer.`);
    return;
  }
  if (isGoogleToolkitWrite(name, args)) return;
  throw new MetaToolkitRefusal(`${entity} ${action} is not part of the Google Ads toolkit surface.`);
}

/** ENG-3821: the campaign or ad group a list is about, and where its rows are in the answer. */
const GOOGLE_LIST_PARENTS: Record<string, { rows: string; from: 'campaign' | 'ad_group'; noun: string; name: (args: any) => unknown }> = {
  AD_GROUP: { rows: 'adGroups', from: 'campaign', noun: 'Campaign', name: (a) => a.campaign_resource_name },
  KEYWORD: { rows: 'keywords', from: 'ad_group', noun: 'Ad group', name: (a) => a.ad_group_resource_name },
  AD: { rows: 'ads', from: 'ad_group', noun: 'Ad group', name: (a) => a.ad_group_resource_name },
  CAMPAIGN_CONVERSION_GOAL: { rows: 'conversionGoals', from: 'campaign', noun: 'Campaign', name: (a) => a.campaign_id && `customers/${a.customer_id}/campaigns/${a.campaign_id}` },
};

/**
 * ENG-3821: Google gives the same empty list for a campaign or ad group that isn't in the account as for an empty one, so an
 * empty list asks which it is. Refuses when it isn't there; returns the failed answer when Google couldn't say.
 */
async function failedParentCheck(args: any, result: any, read: (query: string) => Promise<any>): Promise<any> {
  const parent = Object.prototype.hasOwnProperty.call(GOOGLE_LIST_PARENTS, String(args?.entity_type)) ? GOOGLE_LIST_PARENTS[String(args.entity_type)] : undefined;
  if (!parent || result?.success !== true || !Array.isArray(result[parent.rows]) || result[parent.rows].length) return undefined;
  const name = parent.name(args);
  if (typeof name !== 'string' || !/^customers\/\d+\/(campaigns|adGroups)\/\d+$/.test(name)) return undefined;
  const found = await read(`SELECT ${parent.from}.resource_name FROM ${parent.from} WHERE ${parent.from}.resource_name = '${name}'`);
  if (found?.success !== true) return found;
  if (!found.results?.length) throw new MetaToolkitRefusal(`${parent.noun} ${name} was not found in this Google Ads account.`);
  return undefined;
}

/** Execute a toolkit READ through the shared registry, flagged externalMcp. */
export async function executeGoogleToolkitRead(
  name: string,
  args: any,
  context: { userId: string; sessionId?: string },
  registry: McpToolRegistry = googleAdsToolRegistry,
) {
  if (!context?.userId) throw new MetaToolkitRefusal('Google Ads toolkit calls require an authenticated user.');
  assertGoogleToolkitCall(name, args);
  if (isGoogleToolkitWrite(name, args)) throw new MetaToolkitRefusal('Writes go through the guarded write path.');
  const run = (tool: string, toolArgs: any) => registry.execute(tool, toolArgs, { ...context, externalMcp: true });
  const result = await run(name, args);
  const failed = name === GOOGLE_ADS_API_TOOL
    ? await failedParentCheck(args, result, (query) => run('call_google_ads_reporting_api', { customer_id: args.customer_id, mode: 'raw', query }))
    : undefined;
  return failed ?? shapeGoogleToolkitRead(name, args, result);
}

const servingFields = (state: string) => ({ serving_state: state, serving: state === 'DELIVERING', ready: state === 'READY' || state === 'DELIVERING' });

/**
 * ENG-3750: the serving check covers Search only, and one running Performance Max campaign made the answer for the whole
 * account a failure. When that is the only thing missing, this gives the state of the campaigns that were checked and names
 * the others. Undefined when nothing was checked, or when a campaign is unverified for any other reason.
 */
function servingOfCheckedCampaigns(report: any) {
  const campaigns: any[] = Array.isArray(report.campaigns) ? report.campaigns : [];
  const checked = campaigns.filter((c) => c?.state && c.state !== 'UNVERIFIED');
  const unchecked = campaigns.filter((c) => !checked.includes(c));
  // The reason getServingChainStatus gives a campaign that isn't Search; any other one means a read or its data was incomplete.
  const onlyUnsupported = unchecked.every((c) => c?.blockers?.[0]?.reason === 'Unsupported campaign type: Search only');
  if (report.failure || !checked.length || !onlyUnsupported) return undefined;
  const others = unchecked.map((c) => ({ campaign_id: c.campaignId, type: c.campaign?.advertisingChannelType }));
  const state = ['DELIVERING', 'READY'].find((s) => checked.some((c) => c.state === s)) ?? checked[0].state;
  return {
    ...servingFields(state), not_checked: others,
    message: `serving_state covers ${checked.length} of ${campaigns.length} campaigns. Not checked, so their status is unknown: `
      + `${others.map((c) => `${c.campaign_id} (${c.type})`).join(', ')}. This check covers running Search campaigns only.`,
  };
}

/**
 * Zoma-facing shape of a few reads:
 *  - serving_chain: a paused or blocked campaign is an answer, not a failure (the shared
 *    handler reports success:false and repeats the whole report in `error`);
 *  - CONVERSION_ACTION LIST: tag snippets (several KB of HTML per action) are dropped; the
 *    conversion id/label stay.
 */
export function shapeGoogleToolkitRead(name: string, args: any, result: any): any {
  if (name === 'call_google_ads_reporting_api' && args?.mode === 'serving_chain' && result?.report) {
    const { error: _repeated, ...rest } = result;
    const state = String(result.report.state ?? 'UNVERIFIED');
    if (state === 'UNVERIFIED') {
      const partial = servingOfCheckedCampaigns(result.report);
      if (partial) return { ...rest, errorCode: undefined, success: true, ...partial };
      // A failed read (auth, API error, unknown campaign id) is a failure, said in one line.
      const reasons = (Array.isArray(result.report.blockers) ? result.report.blockers : [])
        .filter((b: any) => b?.state === 'UNVERIFIED').map((b: any) => String(b.reason)).slice(0, 5);
      // ENG-3637: the failed-call record reads Google's own code and status from the top level, as for the other modes.
      const { failure, ...report } = result.report;
      return { ...rest, report, ...failure && { errorCode: failure.errorCode ?? rest.errorCode, code: failure.code }, success: false, serving_state: state, error: `Serving status could not be verified: ${reasons.join('; ') || 'no campaigns returned'}.` };
    }
    return { ...rest, success: true, ...servingFields(state) };
  }
  if (name === 'call_google_ads_api' && args?.entity_type === 'CONVERSION_ACTION' && Array.isArray(result?.conversionActions)) {
    return { ...result, conversionActions: result.conversionActions.map(({ tagSnippets: _tags, ...a }: any) => a) };
  }
  return result;
}
