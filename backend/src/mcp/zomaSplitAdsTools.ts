/**
 * ENG-3193 — Zoma's catch-all Meta and Google ads tools, split so no advertised tool mixes reads
 * and writes. Claude's connector directory rejects an MCP tool that accepts both safe and unsafe
 * operations; X Ads was split the same way from the start (x_ads_read / x_ads_write, ENG-3142).
 *
 *   call_meta_marketing_api → meta_ads_read (LIST, GET, PREVIEW, SEARCH, GET_MATCH_QUALITY)
 *                             meta_ads_write (CREATE, UPDATE, COPY, creative uploads)
 *                             meta_ads_delete (ARCHIVE, DELETE)
 *   call_google_ads_api     → google_ads_read (LIST, SEARCH)
 *                             google_ads_write (CREATE, UPDATE, ADD, ADD_NEGATIVE, UPLOAD)
 *                             google_ads_remove (REMOVE)
 *   zoma_custom_audiences   → zoma_audiences_read (LIST, GET, LIST_AD_SETS)            (ENG-3218)
 *                             zoma_audiences_write (CREATE, UPDATE, ADD_USERS, REMOVE_USERS, EXCLUDE_CUSTOMERS)
 *                             zoma_audiences_delete (DELETE)
 *
 * The split is a name and action-set check in front of the existing dispatcher, nothing more:
 * the gateway resolves a split name to its legacy tool before routing, so every call still goes
 * through the same surface checks, preview → confirm guard, read-back and metering. An action
 * outside a split tool's set is refused before any account lookup or upstream call.
 *
 * The legacy names keep dispatching for existing clients but are no longer advertised. Emma's
 * own agent-mode registry is untouched: it still registers and calls the legacy names.
 */
import { MetaToolkitRefusal } from './metaToolkitErrors';

export const META_MARKETING_API_TOOL = 'call_meta_marketing_api';
export const GOOGLE_ADS_API_TOOL = 'call_google_ads_api';
export const CUSTOM_AUDIENCES_TOOL = 'zoma_custom_audiences';

export const META_ADS_READ_TOOL = 'meta_ads_read';
export const META_ADS_WRITE_TOOL = 'meta_ads_write';
export const META_ADS_DELETE_TOOL = 'meta_ads_delete';
export const GOOGLE_ADS_READ_TOOL = 'google_ads_read';
export const GOOGLE_ADS_WRITE_TOOL = 'google_ads_write';
export const GOOGLE_ADS_REMOVE_TOOL = 'google_ads_remove';
export const AUDIENCES_READ_TOOL = 'zoma_audiences_read';
export const AUDIENCES_WRITE_TOOL = 'zoma_audiences_write';
export const AUDIENCES_DELETE_TOOL = 'zoma_audiences_delete';

export type SplitAdsToolKind = 'read' | 'write' | 'delete';

export interface SplitAdsTool {
  name: string;
  legacy: typeof META_MARKETING_API_TOOL | typeof GOOGLE_ADS_API_TOOL | typeof CUSTOM_AUDIENCES_TOOL;
  kind: SplitAdsToolKind;
  actions: readonly string[];
  /**
   * The only input properties this tool advertises (and, for `params`, the only params keys), so a read
   * or delete tool does not show the write fields of the shared legacy schema. Advertised schema only:
   * what the gateway accepts at call time is unchanged. Unset: every legacy property is advertised.
   */
  props?: readonly string[];
  paramsProps?: readonly string[];
}

/** Meta ids every meta_ads_* tool takes at the top level. */
const META_TARGET_PROPS = ['entity_type', 'action', 'account_id', 'campaign_id', 'ad_set_id', 'ad_id'];

export const ZOMA_SPLIT_ADS_TOOLS: readonly SplitAdsTool[] = [
  // Reads use only these params: AD_CREATIVE GET/PREVIEW creative_id, PREVIEW ad_format, TARGETING SEARCH
  // q/type/location_types, DATASET GET_MATCH_QUALITY dataset_id (AgentModeService.validateMetaActionParams).
  {
    name: META_ADS_READ_TOOL, legacy: META_MARKETING_API_TOOL, kind: 'read', actions: ['LIST', 'GET', 'PREVIEW', 'SEARCH', 'GET_MATCH_QUALITY'],
    props: [...META_TARGET_PROPS, 'params'], paramsProps: ['creative_id', 'ad_format', 'q', 'type', 'location_types', 'dataset_id'],
  },
  { name: META_ADS_WRITE_TOOL, legacy: META_MARKETING_API_TOOL, kind: 'write', actions: ['CREATE', 'UPDATE', 'COPY', 'UPLOAD_IMAGE', 'UPLOAD_VIDEO', 'BULK_CREATE'] },
  // ARCHIVE / DELETE take no params at all (metaToolkitLifecycle.ts validateShape refuses any).
  {
    name: META_ADS_DELETE_TOOL, legacy: META_MARKETING_API_TOOL, kind: 'delete', actions: ['ARCHIVE', 'DELETE'],
    props: [...META_TARGET_PROPS, 'confirm', 'preview_token', 'confirm_recent_spend'],
  },
  // LIST reads campaign_resource_name (AD_GROUP), ad_group_resource_name (KEYWORD, AD) or campaign_id
  // (CAMPAIGN_CONVERSION_GOAL); LOCATION SEARCH reads query (adsCrmApis.ts).
  {
    name: GOOGLE_ADS_READ_TOOL, legacy: GOOGLE_ADS_API_TOOL, kind: 'read', actions: ['LIST', 'SEARCH'],
    props: ['customer_id', 'entity_type', 'action', 'campaign_resource_name', 'ad_group_resource_name', 'campaign_id', 'query'],
  },
  { name: GOOGLE_ADS_WRITE_TOOL, legacy: GOOGLE_ADS_API_TOOL, kind: 'write', actions: ['CREATE', 'UPDATE', 'ADD', 'ADD_NEGATIVE', 'UPLOAD'] },
  {
    name: GOOGLE_ADS_REMOVE_TOOL, legacy: GOOGLE_ADS_API_TOOL, kind: 'delete', actions: ['REMOVE'],
    props: ['customer_id', 'entity_type', 'action', 'criterion_resource_name', 'campaign_resource_name', 'confirm', 'preview_token'],
  },
  // ENG-3218: together exactly AUDIENCE_READ_ACTIONS + AUDIENCE_WRITE_ACTIONS (zomaToolDefinitions.ts).
  { name: AUDIENCES_READ_TOOL, legacy: CUSTOM_AUDIENCES_TOOL, kind: 'read', actions: ['LIST', 'GET', 'LIST_AD_SETS'], props: ['action', 'account_id', 'audience_id'] },
  { name: AUDIENCES_WRITE_TOOL, legacy: CUSTOM_AUDIENCES_TOOL, kind: 'write', actions: ['CREATE', 'UPDATE', 'ADD_USERS', 'REMOVE_USERS', 'EXCLUDE_CUSTOMERS'] },
  {
    name: AUDIENCES_DELETE_TOOL, legacy: CUSTOM_AUDIENCES_TOOL, kind: 'delete', actions: ['DELETE'],
    props: ['action', 'account_id', 'audience_id', 'confirm_in_use', 'confirm', 'preview_token'],
  },
];

const BY_NAME = new Map(ZOMA_SPLIT_ADS_TOOLS.map((t) => [t.name, t]));

export function splitAdsTool(name: string): SplitAdsTool | undefined {
  return BY_NAME.get(name);
}

/** Properties that only a write takes; a read tool neither advertises nor accepts them. */
const WRITE_ONLY_PROPS = ['confirm', 'preview_token', 'confirm_recent_spend', 'confirm_in_use'];
/** Properties that only a delete takes (ARCHIVE/DELETE spend check, audience in-use override). */
const DELETE_ONLY_PROPS = ['confirm_recent_spend', 'confirm_in_use'];

/**
 * Resolve a split tool call to the legacy tool that executes it. Returns null for any other
 * name (dispatch unchanged). Throws MetaToolkitRefusal when the action is not this tool's.
 */
export function resolveSplitAdsToolCall(name: string, args: any): string | null {
  const tool = BY_NAME.get(name);
  if (!tool) return null;
  const action = String(args?.action ?? '');
  if (!tool.actions.includes(action)) {
    const owner = ZOMA_SPLIT_ADS_TOOLS.find((t) => t.legacy === tool.legacy && t.actions.includes(action));
    throw new MetaToolkitRefusal(
      `${name} action must be one of ${tool.actions.join(', ')}.${owner ? ` ${action} is done with ${owner.name}.` : ''}`,
    );
  }
  if (tool.kind === 'read') {
    // An explicit false/empty write-only arg is a no-op on a read, so it is accepted (Opslane run 2593).
    const sent = WRITE_ONLY_PROPS.filter((p) => args?.[p] !== undefined && args[p] !== false && args[p] !== null && args[p] !== '');
    if (sent.length) throw new MetaToolkitRefusal(`${name} is read-only and does not take ${sent.join(', ')}.`);
  }
  return tool.legacy;
}

/** Where a client may put the id a Meta read is about: its own argument, or Meta's name for it (our answers use that too). */
const META_READ_IDS: Array<[id: string, names: string[]]> = [
  ['campaign_id', ['campaign_id', 'campaign_ids']],
  ['ad_set_id', ['ad_set_id', 'adset_id', 'ad_set_ids', 'adset_ids']],
  ['ad_id', ['ad_id', 'ad_ids']],
];
/** The id a GET or PREVIEW of this entity is about, so a plain `id` can only mean this one. */
const META_OWN_ID: Record<string, string> = { CAMPAIGN: 'campaign_id', AD_SET: 'ad_set_id', AD: 'ad_id' };
/** The ids a LIST looks at (agentModeService.ts manageMetaAds*). An AD_CREATIVE LIST answers campaign_id with a warning. */
const META_LIST_IDS: Record<string, string[]> = {
  CAMPAIGN: ['campaign_id'], AD_SET: ['campaign_id', 'ad_set_id'], AD: ['campaign_id', 'ad_set_id'], AD_CREATIVE: ['campaign_id', 'ad_set_id'],
};
/** Filters a client may expect from a LIST, which has none (ENG-3729). `limit` and `fields` don't change which rows are meant. */
const META_LIST_NO_FILTERS = ['status', 'effective_status', 'configured_status', 'filtering'];

/** A read's params as an object. Some clients send it as JSON text, which the read ignored (ENG-3727). */
function metaReadParams(params: unknown): Record<string, any> {
  let value = params;
  if (typeof value === 'string' && value.trim()) {
    try { value = JSON.parse(value); } catch { value = []; }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new MetaToolkitRefusal('params must be an object, such as {"creative_id": "123"}, not text.');
  }
  return value && typeof value === 'object' ? value : {};
}

/**
 * ENG-3724, ENG-3727: the arguments of a Meta read with campaign_id, ad_set_id and ad_id where the read looks for them. An id
 * it doesn't look at was ignored, so the answer covered the whole account. So was a filter (ENG-3729). Any other tool or action is unchanged.
 */
export function withMetaReadIds<T extends Record<string, any> | undefined>(legacyTool: string, args: T): T {
  if (legacyTool !== META_MARKETING_API_TOOL || !args || !BY_NAME.get(META_ADS_READ_TOOL)?.actions.includes(String(args.action ?? ''))) return args;
  const params = metaReadParams(args.params);
  const entity = String(args.entity_type ?? '');
  const ownId = args.action === 'GET' || args.action === 'PREVIEW' ? META_OWN_ID[entity] : undefined;
  const sentIds = (id: string, names: string[]): string[] => {
    const sent = names.flatMap((n) => [args[n], params[n]]).flat().filter((v) => v !== undefined && v !== null && v !== '' && v !== false);
    if (!sent.every((v) => typeof v === 'string' || typeof v === 'number')) throw new MetaToolkitRefusal(`${id} must be one id, as text.`);
    return [...new Set(sent.map((v) => String(v).trim()))];
  };
  const found: Record<string, string> = {};
  for (const [id, names] of META_READ_IDS) {
    const ids = sentIds(id, id === ownId ? [...names, 'id'] : names);
    if (ids.length > 1) throw new MetaToolkitRefusal(`A Meta read takes one ${id}, and this call has ${ids.length} different ones. Make one call for each.`);
    if (ids.length) [found[id]] = ids;
  }
  const listIds = args.action === 'LIST' && Object.prototype.hasOwnProperty.call(META_LIST_IDS, entity) ? META_LIST_IDS[entity] : undefined;
  const filter = listIds && META_LIST_NO_FILTERS.find((name) => [args[name], params[name]].flat().some((v) => v !== undefined && v !== null && v !== '' && v !== false));
  if (filter) throw new MetaToolkitRefusal(`${entity} LIST doesn't filter by ${filter}. Send it without ${filter} and pick from the answer.`);
  // Without an id it looks at, the list is the whole account's.
  if (listIds && !listIds.some((id) => id in found)) {
    const [unused] = Object.keys(found);
    if (unused) {
      const owner = Object.keys(META_OWN_ID).find((e) => META_OWN_ID[e] === unused);
      throw new MetaToolkitRefusal(`${entity} LIST can't be narrowed by ${unused}. To read that one, use entity_type ${owner} with action GET.`);
    }
    const bare = (id: unknown) => String(id ?? '').replace(/^act_/, '');
    if (sentIds('id', ['id']).some((id) => bare(id) !== bare(args.account_id))) {
      throw new MetaToolkitRefusal(`${entity} LIST can't tell what id is. Send it as ${listIds.join(' or ')}.`);
    }
  }
  return { ...args, ...(typeof args.params === 'string' ? { params } : {}), ...found };
}

/**
 * One advertised definition for a split tool, derived from the legacy tool's narrowed definition:
 * the action enum is the tool's own set, `entities` (when given) narrows entity_type, and a read
 * tool drops the write-only properties. `confirm_recent_spend` and `confirm_in_use` are delete only.
 * A tool with `props` / `paramsProps` advertises only those properties (and params keys).
 */
export function splitAdsToolDefinition(base: any, name: string, description: string, entities?: readonly string[]): any {
  const tool = BY_NAME.get(name);
  if (!tool || tool.legacy !== base?.name) throw new Error(`Split ads tool ${name} does not derive from ${base?.name}`);
  const def = JSON.parse(JSON.stringify(base));
  const props = def.inputSchema.properties;
  props.action = { ...props.action, enum: [...tool.actions] };
  if (entities && props.entity_type) props.entity_type = { ...props.entity_type, enum: [...entities] };
  if (tool.kind === 'read') for (const p of WRITE_ONLY_PROPS) delete props[p];
  if (tool.kind === 'write') for (const p of DELETE_ONLY_PROPS) delete props[p];
  if (tool.props) {
    for (const k of Object.keys(props)) if (!tool.props.includes(k)) delete props[k];
    if (Array.isArray(def.inputSchema.required)) def.inputSchema.required = def.inputSchema.required.filter((k: string) => k in props);
  }
  const paramProps = props.params?.properties;
  if (tool.paramsProps && paramProps) {
    for (const k of Object.keys(paramProps)) if (!tool.paramsProps.includes(k)) delete paramProps[k];
  }
  def.name = name;
  def.description = description;
  return def;
}
