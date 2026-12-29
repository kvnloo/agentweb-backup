/**
 * ENG-2926 (catalog slice 3) — Zoma catalog create/update, product feeds, feed upload sessions
 * and feed rules for external agents.
 *
 *   meta_catalog_create             create a catalog in the account's business
 *   meta_catalog_update             rename a business-owned catalog
 *   meta_catalog_delete             delete a business-owned catalog
 *   meta_product_feed_create        create a scheduled https feed on a catalog
 *   meta_product_feed_update        rename / reschedule a feed
 *   meta_product_feed_delete        delete a feed
 *   meta_feed_upload_create         start a one-off upload session from an https URL
 *   meta_feed_upload_get            READ: one upload session (or the feed's recent sessions)
 *   meta_feed_rule_create           add a feed rule
 *   meta_feed_rule_get              READ: a feed's rules
 *   meta_feed_rule_delete           delete a feed rule (hidden and refused: Meta retired it, zomaUnavailableTools.ts)
 *
 * Listing feeds is the existing read-only meta_list_product_feeds (ENG-2918); it is not
 * duplicated here.
 *
 * Ownership: every catalog id must be in the account business's catalog set
 * (readBusinessCatalogs); writes to a catalog additionally require `owned` access. A feed id
 * must be on that catalog's product_feeds edge, and a rule id on that feed's rules edge, so a
 * caller cannot reach another business's feed by guessing an id. Feed URLs must be https and
 * may not embed credentials (user:pass@); a URL is never echoed back with its query string.
 * Every change is previewed first (metaCatalogGuard.ts): PREVIEW + single-use preview_token, then
 * confirm. Every write is read back from Meta; only CONFIRMED is success.
 */
import { getJwtSecret } from '../config/jwt';
import { MetaToolkitRefusal, requireMetaRows } from './metaToolkitErrors';
import { metaFailureReason, unansweredChangeReason } from '../utils/metaErrorDetail';
import { readAllPages } from './metaToolkitPaging';
import { readBusinessCatalogs } from './metaToolkitCatalogs';
import { CONFIRM_PROPS, guardedCatalogChange, noCatalogChange, PREVIEW_HEADER, shown, TWO_CALLS } from './metaCatalogGuard';
import { defaultConsumedTokenStore, type ConsumedTokens, type WriteVerification } from './zomaWriteGuard';
import { classifyCampaignChange, type CampaignChange, type CampaignChangeClassification } from '../services/campaignChangeRiskPolicy';

export const META_CATALOG_FEED_TOOL_NAMES = [
  'meta_catalog_create', 'meta_catalog_update', 'meta_catalog_delete',
  'meta_product_feed_create', 'meta_product_feed_update', 'meta_product_feed_delete',
  'meta_feed_upload_create', 'meta_feed_upload_get',
  'meta_feed_rule_create', 'meta_feed_rule_get', 'meta_feed_rule_delete',
] as const;
export type MetaCatalogFeedToolName = (typeof META_CATALOG_FEED_TOOL_NAMES)[number];

export function isMetaCatalogFeedTool(name: string): name is MetaCatalogFeedToolName {
  return (META_CATALOG_FEED_TOOL_NAMES as readonly string[]).includes(name);
}

type Kind = { entityType: 'CATALOG' | 'PRODUCT_FEED' | 'FEED_UPLOAD' | 'FEED_RULE'; action: 'CREATE' | 'UPDATE' | 'DELETE' };
/** Entity + action of the tools that change Meta state (write scope + write metering). */
export const CATALOG_FEED_WRITE_KIND: Partial<Record<MetaCatalogFeedToolName, Kind>> = {
  meta_catalog_create: { entityType: 'CATALOG', action: 'CREATE' },
  meta_catalog_update: { entityType: 'CATALOG', action: 'UPDATE' },
  meta_catalog_delete: { entityType: 'CATALOG', action: 'DELETE' },
  meta_product_feed_create: { entityType: 'PRODUCT_FEED', action: 'CREATE' },
  meta_product_feed_update: { entityType: 'PRODUCT_FEED', action: 'UPDATE' },
  meta_product_feed_delete: { entityType: 'PRODUCT_FEED', action: 'DELETE' },
  meta_feed_upload_create: { entityType: 'FEED_UPLOAD', action: 'CREATE' },
  meta_feed_rule_create: { entityType: 'FEED_RULE', action: 'CREATE' },
  meta_feed_rule_delete: { entityType: 'FEED_RULE', action: 'DELETE' },
};

export function isMetaCatalogFeedWrite(name: string): boolean {
  return isMetaCatalogFeedTool(name) && CATALOG_FEED_WRITE_KIND[name] !== undefined;
}

const FEED_FIELDS = 'id,name,schedule{url,interval,day_of_week,hour,timezone},product_count';
const UPLOAD_FIELDS = 'id,start_time,end_time,url,num_detected_items,num_invalid_items,num_persisted_items,error_count,warning_count';
const RULE_FIELDS = 'id,attribute,rule_type,params';
const INTERVALS = ['HOURLY', 'DAILY', 'WEEKLY'] as const;
const DAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'] as const;
const RULE_TYPES = ['mapping_rule', 'value_mapping_rule', 'letter_case_rule', 'fallback_rule', 'regex_replace_rule'] as const;
const VERTICALS = ['commerce', 'hotels', 'flights', 'destinations', 'home_listings', 'vehicles'] as const;

const ACCOUNT_PROP = { account_id: { type: 'string', description: 'Optional Meta ad account id; defaults to the only connected account.' } };
const CATALOG_PROP = { catalog_id: { type: 'string', description: 'Numeric product catalog id (from meta_list_catalogs).' } };
const FEED_PROP = { feed_id: { type: 'string', description: 'Numeric product feed id (from meta_list_product_feeds).' } };
const SCHEDULE_PROPS = {
  url: { type: 'string', description: 'https URL Meta fetches the feed file from. No embedded user:password.' },
  interval: { type: 'string', enum: [...INTERVALS], description: 'How often Meta fetches the URL.' },
  hour: { type: 'integer', minimum: 0, maximum: 23, description: 'Hour of day (UTC). Required for DAILY and WEEKLY.' },
  day_of_week: { type: 'string', enum: [...DAYS], description: 'Day of the fetch (UTC). Required for WEEKLY, not used otherwise.' },
};
const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false });

export const META_CATALOG_FEED_TOOL_DEFINITIONS = [
  { name: 'meta_catalog_create', description: 'Create a product catalog in this ad account\'s Meta Business portfolio. ' + TWO_CALLS, inputSchema: obj({ ...ACCOUNT_PROP, name: { type: 'string', description: 'Catalog name.' }, vertical: { type: 'string', enum: [...VERTICALS], description: 'What the catalog sells: commerce (products), hotels, flights, destinations, home_listings or vehicles. Omit for Meta\'s default.' }, ...CONFIRM_PROPS }, ['name']) },
  { name: 'meta_catalog_update', description: 'Rename a catalog owned by this ad account\'s business. ' + TWO_CALLS, inputSchema: obj({ ...ACCOUNT_PROP, ...CATALOG_PROP, name: { type: 'string', description: 'New catalog name.' }, ...CONFIRM_PROPS }, ['catalog_id', 'name']) },
  {
    name: 'meta_catalog_delete',
    description: 'Delete a product catalog owned by this ad account\'s business, with its products, product sets and feeds. Two calls: PREVIEW + preview_token, then confirm=true with the token. Refused while ACTIVE campaigns or ad sets of this account advertise from it, unless confirm_in_use=true; Meta also blocks deleting a catalog with live product sets in any ad account of the business, and confirm_in_use lifts that block too. Verified by read-back.',
    inputSchema: obj({
      ...ACCOUNT_PROP, ...CATALOG_PROP, ...CONFIRM_PROPS,
      confirm_in_use: { type: 'boolean', description: 'Delete even though ads may be using this catalog: ACTIVE campaigns or ad sets of this account, and any ads in other ad accounts of this business (Zoma cannot check those; Meta\'s own block is lifted). They stop delivering. Only after the user explicitly accepted that.' },
    }, ['catalog_id']),
  },
  { name: 'meta_product_feed_create', description: 'Create a product feed on an owned catalog, optionally fetched on a schedule from an https URL. List feeds with meta_list_product_feeds. ' + TWO_CALLS, inputSchema: obj({ ...ACCOUNT_PROP, ...CATALOG_PROP, name: { type: 'string', description: 'Feed name.' }, ...SCHEDULE_PROPS, ...CONFIRM_PROPS }, ['catalog_id', 'name']) },
  { name: 'meta_product_feed_update', description: 'Rename or reschedule a product feed of an owned catalog. ' + TWO_CALLS, inputSchema: obj({ ...ACCOUNT_PROP, ...CATALOG_PROP, ...FEED_PROP, name: { type: 'string', description: 'New feed name. Omit to keep the current one.' }, ...SCHEDULE_PROPS, ...CONFIRM_PROPS }, ['catalog_id', 'feed_id']) },
  { name: 'meta_product_feed_delete', description: 'Delete a product feed (its products stop updating from it). Two calls: PREVIEW + preview_token, then confirm=true with the token. Verified by read-back.', inputSchema: obj({ ...ACCOUNT_PROP, ...CATALOG_PROP, ...FEED_PROP, ...CONFIRM_PROPS }, ['catalog_id', 'feed_id']) },
  { name: 'meta_feed_upload_create', description: 'Start a one-off upload session: Meta fetches the given https URL into the feed now. Check progress with meta_feed_upload_get. ' + TWO_CALLS, inputSchema: obj({ ...ACCOUNT_PROP, ...CATALOG_PROP, ...FEED_PROP, url: SCHEDULE_PROPS.url, update_only: { type: 'boolean', description: 'Only update existing items; do not create or delete.' }, ...CONFIRM_PROPS }, ['catalog_id', 'feed_id', 'url']) },
  { name: 'meta_feed_upload_get', description: 'Read-only. One upload session of a feed (upload_id), or the feed\'s recent sessions with item/error counts.', inputSchema: obj({ ...ACCOUNT_PROP, ...CATALOG_PROP, ...FEED_PROP, upload_id: { type: 'string', description: 'One upload session to read. Omit to list the feed\'s recent sessions and their IDs.' } }, ['catalog_id', 'feed_id']) },
  { name: 'meta_feed_rule_create', description: 'Add a rule that transforms a feed attribute on ingest (e.g. map a column, set a fallback). A rule cannot be removed later without deleting the whole feed. ' + TWO_CALLS, inputSchema: obj({ ...ACCOUNT_PROP, ...CATALOG_PROP, ...FEED_PROP, attribute: { type: 'string', description: 'Feed column / attribute the rule applies to, e.g. brand (letters, digits, _ . -).' }, rule_type: { type: 'string', enum: [...RULE_TYPES], description: 'mapping_rule, value_mapping_rule, letter_case_rule, fallback_rule or regex_replace_rule.' }, params: { type: 'object', additionalProperties: { type: 'string' }, description: 'Rule settings as string key/value pairs, sent to Meta as the rule\'s params; the keys depend on rule_type.' }, ...CONFIRM_PROPS }, ['catalog_id', 'feed_id', 'attribute', 'rule_type', 'params']) },
  { name: 'meta_feed_rule_get', description: 'Read-only. List a feed\'s rules.', inputSchema: obj({ ...ACCOUNT_PROP, ...CATALOG_PROP, ...FEED_PROP }, ['catalog_id', 'feed_id']) },
  { name: 'meta_feed_rule_delete', description: 'Delete a feed rule. Two calls: PREVIEW + preview_token, then confirm=true with the token. Verified by read-back.', inputSchema: obj({ ...ACCOUNT_PROP, ...CATALOG_PROP, ...FEED_PROP, rule_id: { type: 'string', description: 'Feed rule ID, from meta_feed_rule_get.' }, ...CONFIRM_PROPS }, ['catalog_id', 'feed_id', 'rule_id']) },
];

const READ_PATH_RE = /^(act_\d+(\/(campaigns|adsets))?|\d+(\/(owned_product_catalogs|client_product_catalogs|product_feeds|product_sets|uploads|rules))?)$/;
/** Ad sets / campaigns scanned for in-use checks; more than this and the check cannot prove "unused". */
const IN_USE_SCAN_LIMIT = '500';
const WRITE_PATH_RE = { POST: /^\d+(\/(owned_product_catalogs|product_feeds|uploads|rules))?$/, DELETE: /^\d+$/ };

export interface MetaCatalogFeedDeps {
  readGraph: (userId: string, accountId: string, path: string, params: Record<string, string>) => Promise<any>;
  writeGraph: (userId: string, accountId: string, method: 'POST' | 'DELETE', path: string, params: Record<string, string>) => Promise<any>;
  secret: () => string;
  now: () => number;
  consumedTokens: ConsumedTokens;
  tokenOutcomes: Map<string, { exp: number; outcome: any }>;
  /** ENG-3270: shadow-only risk telemetry on delete PREVIEW. Never affects the response. */
  shadowClassify?: (change: CampaignChange, classification: CampaignChangeClassification) => void | Promise<void>;
}

const DELETE_FIELD: Partial<Record<MetaCatalogFeedToolName, 'catalog' | 'product_feed' | 'feed_rule'>> = {
  meta_catalog_delete: 'catalog', meta_product_feed_delete: 'product_feed', meta_feed_rule_delete: 'feed_rule',
};

/**
 * ENG-3270 (child of ENG-1970): map a catalog / product feed / feed rule delete to a risk-policy
 * change. Deletes are irreversible. Shadow/telemetry only; returns null for non-delete tools.
 */
export function metaCatalogFeedDeleteToCampaignChange(
  name: MetaCatalogFeedToolName, userId: string, accountId: string, input: Record<string, unknown>,
): CampaignChange | null {
  const field = DELETE_FIELD[name];
  if (!field) return null;
  const id = String(field === 'catalog' ? input.catalogId : field === 'product_feed' ? input.feedId : input.ruleId);
  const accountNum = String(accountId).replace(/^act_/, '');
  return {
    orgId: userId, provider: 'meta_ads', objectId: `${accountNum}:${field}:${id}`,
    kind: 'delete', field, value: input, reversible: false,
  };
}

function defaultMetaCatalogFeedShadowClassify(change: CampaignChange, c: CampaignChangeClassification): void {
  console.info(JSON.stringify({
    event: 'campaign_change_risk_shadow', provider: change.provider, kind: change.kind,
    objectId: change.objectId, risk: c.risk, decision: c.decision, reasons: c.reasons,
  }));
}

const ams = async () => (await import('../services/agentModeService')).agentModeService;

const defaultDeps: MetaCatalogFeedDeps = {
  readGraph: async (userId, accountId, path, params) => (await ams()).readToolkitMetaCatalogGraph(userId, accountId, path, params),
  writeGraph: async (userId, accountId, method, path, params) => (await ams()).writeToolkitMetaCatalogGraph(userId, accountId, method, path, params),
  secret: () => getJwtSecret(),
  now: () => Date.now(),
  consumedTokens: defaultConsumedTokenStore,
  tokenOutcomes: new Map(),
};

const metaMessage = (error: any) => String(error?.metaError?.message || error?.message || 'Meta request failed');
const numericId = (v: unknown) => /^\d+$/.test(String(v ?? ''));
const list = (res: any): any[] => requireMetaRows(res, 'Could not read from Meta: Meta request failed. Nothing was changed.');

function assertOnlyKeys(args: any, allowed: string[]) {
  const extra = Object.keys(args).filter((k) => args[k] !== undefined && !allowed.includes(k));
  if (extra.length) throw new MetaToolkitRefusal(`Not allowed: ${extra.join(', ')}. Allowed: ${allowed.join(', ')}.`);
}

function requireName(raw: unknown, what: string): string {
  const name = String(raw ?? '').trim();
  if (!name || name.length > 200) throw new MetaToolkitRefusal(`${what} name must be 1-200 characters.`);
  return name;
}

/** https only, no embedded credentials. Returns the URL plus a redacted form safe to echo/log. */
export function validateFeedUrl(raw: unknown): { url: string; display: string } {
  let parsed: URL;
  try {
    parsed = new URL(String(raw ?? ''));
  } catch {
    throw new MetaToolkitRefusal('url must be a valid https URL.');
  }
  if (parsed.protocol !== 'https:') throw new MetaToolkitRefusal('url must use https.');
  if (parsed.username || parsed.password) throw new MetaToolkitRefusal('url must not embed a username or password. Host the feed at a URL without credentials.');
  return { url: parsed.toString(), display: `${parsed.origin}${parsed.pathname}${parsed.search ? '?…' : ''}` };
}

function scheduleParam(args: any): string | undefined {
  if (args.url === undefined && args.interval === undefined && args.hour === undefined && args.day_of_week === undefined) return undefined;
  if (args.url === undefined || args.interval === undefined) throw new MetaToolkitRefusal('A schedule needs both url and interval.');
  const { url } = validateFeedUrl(args.url);
  if (!(INTERVALS as readonly string[]).includes(String(args.interval))) throw new MetaToolkitRefusal(`interval must be one of ${INTERVALS.join(', ')}.`);
  const interval = String(args.interval);
  const schedule: Record<string, unknown> = { url, interval };
  // Meta requires these (ENG-3752); asked for here, so the user doesn't approve a schedule that Meta then refuses.
  if (interval !== 'HOURLY' && args.hour === undefined) throw new MetaToolkitRefusal(`A ${interval} schedule needs hour (0-23, UTC).`);
  if ((interval === 'WEEKLY') !== (args.day_of_week !== undefined)) {
    throw new MetaToolkitRefusal(interval === 'WEEKLY' ? `A WEEKLY schedule needs day_of_week: ${DAYS.join(', ')}.` : 'day_of_week applies only to a WEEKLY schedule.');
  }
  if (interval === 'WEEKLY') {
    if (!(DAYS as readonly string[]).includes(String(args.day_of_week))) throw new MetaToolkitRefusal(`day_of_week must be one of ${DAYS.join(', ')}.`);
    schedule.day_of_week = String(args.day_of_week);
  }
  if (args.hour !== undefined) {
    const hour = Number(args.hour);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new MetaToolkitRefusal('hour must be an integer 0-23.');
    schedule.hour = hour;
    schedule.timezone = 'UTC'; // Meta's default is America/Los_Angeles (ENG-3752)
  }
  return JSON.stringify(schedule);
}

/** A schedule as the preview shows it. The feed URL never carries its query string: it can hold a token. */
function scheduleText(schedule: any): string {
  let where = 'an unreadable URL';
  try {
    where = validateFeedUrl(schedule?.url).display;
  } catch {
    /* an old feed can have an http or credentialed URL, which is not echoed */
  }
  const day = schedule?.day_of_week ? ` on ${shown(schedule.day_of_week)}` : '';
  const hour = schedule?.hour === undefined ? '' : ` at ${shown(schedule.hour)}:00${schedule.timezone ? ` ${shown(schedule.timezone)}` : ''}`;
  return `${where} ${String(schedule?.interval ?? '').toLowerCase()}${day}${hour}`;
}

/** ENG-3752: whether Meta stored the schedule that was sent. Throws when a sent setting can't be read, which is UNCONFIRMED. */
function scheduleStored(sent: string | undefined, feed: any): boolean {
  if (!sent) return true;
  const plain = (v: unknown) => (v === 'Etc/UTC' ? 'UTC' : String(v));
  const pairs = Object.entries(JSON.parse(sent)).map(([key, value]) => ({ got: feed?.schedule?.[key], value, key }));
  if (pairs.some(({ got, value, key }) => got !== undefined && got !== null && (key === 'url' ? got !== value : plain(got).toUpperCase() !== plain(value).toUpperCase()))) return false;
  if (pairs.some(({ got }) => got === undefined || got === null)) throw new Error('Meta did not return the whole schedule.');
  return true;
}

/** Run one ENG-2926 tool. `accountId` is the resolved, ownership-checked ad account. */
export async function runMetaCatalogFeedTool(
  name: MetaCatalogFeedToolName, userId: string, accountId: string, rawArgs: any, deps: MetaCatalogFeedDeps = defaultDeps,
) {
  const { confirm, preview_token: previewToken, confirm_in_use: confirmInUse, ...args } = rawArgs ?? {};
  const read = async (path: string, params: Record<string, string>) => {
    if (!READ_PATH_RE.test(path)) throw new MetaToolkitRefusal('Unsupported catalog feed read.');
    try {
      return await deps.readGraph(userId, accountId, path, params);
    } catch (error: any) {
      throw new MetaToolkitRefusal(`Could not read from Meta: ${metaMessage(error)}. Nothing was changed.`, metaFailureReason(error));
    }
  };

  const { businessId, catalogs } = await readBusinessCatalogs(read, accountId);
  if (!businessId) throw new MetaToolkitRefusal('This ad account is not in a Meta Business portfolio, so it has no product catalogs.');

  const ownedCatalog = (raw: unknown, forWrite: boolean): string => {
    const id = String(raw ?? '');
    if (!numericId(id)) throw new MetaToolkitRefusal('catalog_id must be a numeric Meta catalog id (see meta_list_catalogs).');
    const c = catalogs.get(id);
    if (!c) throw new MetaToolkitRefusal(`Catalog ${id} is not available to this ad account's business. Nothing was changed.`);
    if (forWrite && c.access !== 'owned') throw new MetaToolkitRefusal(`Catalog ${id} is shared with this business, not owned by it; only its owner can change it. Nothing was changed.`);
    return id;
  };
  const feedsOf = async (catalogId: string) => list(await readAllPages(read, `${catalogId}/product_feeds`, { fields: FEED_FIELDS, limit: '100' }));
  const ownedFeed = async (catalogId: string, raw: unknown) => {
    const id = String(raw ?? '');
    if (!numericId(id)) throw new MetaToolkitRefusal('feed_id must be a numeric Meta product feed id.');
    const feed = (await feedsOf(catalogId)).find((f) => String(f?.id) === id);
    if (!feed) throw new MetaToolkitRefusal(`Feed ${id} is not a feed of catalog ${catalogId}. Nothing was changed.`);
    return { id, feed };
  };
  const rulesOf = async (feedId: string) => list(await readAllPages(read, `${feedId}/rules`, { fields: RULE_FIELDS, limit: '100' }));

  /** Execute one write and verify it by read-back; never throws for a Meta outcome. */
  const write = async (
    what: string, method: 'POST' | 'DELETE', path: string, params: Record<string, string>,
    verify: (response: any) => Promise<{ ok: boolean; id?: string }>, extra: Record<string, unknown> = {},
  ) => {
    if (!WRITE_PATH_RE[method].test(path)) throw new MetaToolkitRefusal('Unsupported catalog feed write.');
    let response: any;
    try {
      response = await deps.writeGraph(userId, accountId, method, path, params);
    } catch (error: any) {
      const unknown = error?.outcomeUnknown === true || (error?.outcomeUnknown === undefined && !error?.metaError);
      return unknown
        ? { success: false, verification: 'UNCONFIRMED' as WriteVerification, ...extra, message: `UNCONFIRMED: the ${what} failed without a definite answer from Meta (${metaMessage(error)}). Check it before retrying.`, ...unansweredChangeReason(error) }
        : { status: 'FAILED', success: false, ...extra, message: `Meta refused the ${what}: ${metaMessage(error)}.`, ...metaFailureReason(error) };
    }
    let verification: WriteVerification;
    let id = (extra.id as string | undefined) ?? (response?.id ? String(response.id) : undefined);
    try {
      const v = await verify(response);
      if (v.id) id = v.id;
      verification = v.ok ? 'CONFIRMED' : 'MISMATCH';
    } catch {
      verification = 'UNCONFIRMED';
    }
    return {
      success: verification === 'CONFIRMED', verification, ...extra, id,
      message: verification === 'CONFIRMED'
        ? `${what} confirmed by read-back.`
        : verification === 'MISMATCH'
          ? `Meta accepted the ${what}, but the read-back does not show it. Check it before doing anything else.`
          : `UNCONFIRMED: Meta accepted the ${what}, but the read-back failed. Do not report this as done; check it first.`,
    };
  };

  const catalogLabel = (id: string) => `catalog ${id} ("${catalogs.get(id)?.name ?? ''}")`;
  /** Preview → confirm for this tool's change. */
  const guarded = (fingerprint: Record<string, unknown>, preview: string, run: () => Promise<any>) => guardedCatalogChange({
    deps, userId, accountId, tool: name, confirm, previewToken, fingerprint, preview,
    // Shadow mode (ENG-3270, deletes only): no standing authorization is passed; classification is telemetry only.
    onPreview: () => {
      const change = metaCatalogFeedDeleteToCampaignChange(name, userId, accountId, fingerprint);
      if (!change) return;
      const pending = (deps.shadowClassify ?? defaultMetaCatalogFeedShadowClassify)(change, classifyCampaignChange(change, null));
      if (pending) pending.catch(() => undefined);
    },
  }, run);
  if ((confirm !== undefined || previewToken !== undefined) && !isMetaCatalogFeedWrite(name)) {
    throw new MetaToolkitRefusal(`${name} takes no confirm / preview_token.`);
  }
  if (confirmInUse !== undefined) {
    if (name !== 'meta_catalog_delete') throw new MetaToolkitRefusal('confirm_in_use applies only to meta_catalog_delete.');
    if (typeof confirmInUse !== 'boolean') throw new MetaToolkitRefusal('confirm_in_use must be true or false.');
  }

  switch (name) {
    case 'meta_catalog_create': {
      assertOnlyKeys(args, ['account_id', 'name', 'vertical']);
      const catalogName = requireName(args.name, 'Catalog');
      const params: Record<string, string> = { name: catalogName };
      if (args.vertical !== undefined) {
        if (!(VERTICALS as readonly string[]).includes(String(args.vertical))) throw new MetaToolkitRefusal(`vertical must be one of ${VERTICALS.join(', ')}.`);
        params.vertical = String(args.vertical);
      }
      const preview = [
        PREVIEW_HEADER,
        `Create catalog "${catalogName}"${params.vertical ? ` (${params.vertical})` : ''} in Meta business ${businessId}.`,
      ].join('\n');
      return guarded({ businessId, params }, preview, () => write('catalog create', 'POST', `${businessId}/owned_product_catalogs`, params, async (res) => {
        const id = String(res?.id ?? '');
        const after = await readBusinessCatalogs(read, accountId);
        return { ok: numericId(id) && after.catalogs.get(id)?.name === catalogName, id };
      }, { name: catalogName }));
    }

    case 'meta_catalog_update': {
      assertOnlyKeys(args, ['account_id', 'catalog_id', 'name']);
      const catalogId = ownedCatalog(args.catalog_id, true);
      const catalogName = requireName(args.name, 'Catalog');
      const before = catalogs.get(catalogId)?.name ?? null;
      if (before === catalogName) return noCatalogChange('catalog', { id: catalogId });
      const preview = [PREVIEW_HEADER, `Rename catalog ${catalogId} from "${before ?? ''}" to "${catalogName}".`].join('\n');
      return guarded({ catalogId, name: catalogName, before }, preview, () => write('catalog update', 'POST', catalogId, { name: catalogName }, async () => {
        const after = await readBusinessCatalogs(read, accountId);
        return { ok: after.catalogs.get(catalogId)?.name === catalogName };
      }, { id: catalogId }));
    }

    case 'meta_catalog_delete': {
      assertOnlyKeys(args, ['account_id', 'catalog_id']);
      const catalogId = ownedCatalog(args.catalog_id, true);
      const catalog = catalogs.get(catalogId);
      const act = `act_${String(accountId).replace(/^act_/, '')}`;
      const isActive = (o: any) => o?.status === 'ACTIVE' || o?.effective_status === 'ACTIVE';
      // In use = an ACTIVE campaign of this account promoting the catalog, or an ACTIVE ad set promoting
      // one of its product sets. Other ad accounts of the business are covered by Meta's own guard, which
      // blocks deleting a catalog with live product sets unless allow_delete_catalog_with_live_product_set.
      const [feeds, sets, campaigns, adsets] = await Promise.all([
        feedsOf(catalogId),
        // ENG-3932: every page, because Meta can name a next page that is empty; that is not "more than 100 product sets".
        readAllPages(read, `${catalogId}/product_sets`, { fields: 'id,name', limit: '100' }),
        read(`${act}/campaigns`, { fields: 'id,name,status,effective_status,promoted_object', limit: IN_USE_SCAN_LIMIT }),
        read(`${act}/adsets`, { fields: 'id,name,status,effective_status,promoted_object', limit: IN_USE_SCAN_LIMIT }),
      ]);
      const setIds = new Set(list(sets).map((p) => String(p?.id)));
      const users = [
        ...list(campaigns).filter((c) => isActive(c) && String(c?.promoted_object?.product_catalog_id ?? '') === catalogId),
        ...list(adsets).filter((a) => isActive(a) && setIds.has(String(a?.promoted_object?.product_set_id ?? ''))),
      ];
      const scanIncomplete = Boolean(campaigns?.paging?.next || adsets?.paging?.next || sets?.paging?.next);
      // ENG-3816: the users found are not all of them, and the delete can't be undone.
      const mayBeMore = scanIncomplete ? ' Not every campaign, ad set and product set was checked, so more can use it.' : '';
      if ((users.length || scanIncomplete) && confirmInUse !== true) {
        throw new MetaToolkitRefusal(users.length
          ? `Catalog ${catalogId} is used by ${users.length} ACTIVE campaign(s) / ad set(s) of this account (${users.map((u) => `${u.name || u.id} [${u.id}]`).join(', ')}); deleting it stops their delivery.${mayBeMore} Nothing was changed. Pause them first, or repeat with confirm_in_use=true after the user explicitly accepts that.`
          : `This account has more than ${IN_USE_SCAN_LIMIT} campaigns or ad sets, or the catalog has more than 100 product sets, so Zoma could not prove catalog ${catalogId} is unused. Nothing was changed. Repeat with confirm_in_use=true only after the user explicitly accepts that ACTIVE ads may stop delivering.`);
      }
      const preview = [
        PREVIEW_HEADER,
        `Delete catalog ${catalogId} ("${catalog?.name ?? ''}", ${catalog?.product_count ?? 'unknown'} products, ${sets?.paging?.next ? 'at least ' : ''}${setIds.size} product set(s), ${feeds.length} feed(s)) from this business. This cannot be undone.`,
        ...(confirmInUse === true ? [`confirm_in_use: ${users.length ? `${users.length} ACTIVE campaign(s) / ad set(s) of this account advertise from it and will stop delivering.${mayBeMore}` : 'Zoma could not prove the catalog is unused.'} Meta's own block on deleting a catalog with live product sets is lifted too, so ads in OTHER ad accounts of this business that use this catalog (Zoma did not check those) will also stop delivering.`] : []),
      ].join('\n');
      const params: Record<string, string> = confirmInUse === true ? { allow_delete_catalog_with_live_product_set: 'true' } : {};
      return guarded({ catalogId, confirmInUse: confirmInUse === true, users: users.map((u) => String(u.id)).sort(), scanIncomplete: scanIncomplete || undefined }, preview, () => write('catalog delete', 'DELETE', catalogId, params, async () => {
        const after = await readBusinessCatalogs(read, accountId);
        return { ok: !after.catalogs.has(catalogId) };
      }, { id: catalogId }));
    }

    case 'meta_product_feed_create': {
      assertOnlyKeys(args, ['account_id', 'catalog_id', 'name', 'url', 'interval', 'hour', 'day_of_week']);
      const catalogId = ownedCatalog(args.catalog_id, true);
      const feedName = requireName(args.name, 'Feed');
      const schedule = scheduleParam(args);
      const params: Record<string, string> = { name: feedName, ...(schedule ? { schedule } : {}) };
      const preview = [
        PREVIEW_HEADER,
        `Create feed "${feedName}" on ${catalogLabel(catalogId)}.`,
        schedule ? `Meta fetches ${scheduleText(JSON.parse(schedule))}, and adds, changes or removes products to match the file.` : 'No schedule: products arrive only when a file is uploaded.',
      ].join('\n');
      return guarded({ catalogId, params }, preview, () => write('product feed create', 'POST', `${catalogId}/product_feeds`, params, async (res) => {
        const id = String(res?.id ?? '');
        const feed = (await feedsOf(catalogId)).find((f) => String(f?.id) === id);
        return { ok: !!feed && feed.name === feedName && scheduleStored(schedule, feed), id };
      }, { catalog_id: catalogId }));
    }

    case 'meta_product_feed_update': {
      assertOnlyKeys(args, ['account_id', 'catalog_id', 'feed_id', 'name', 'url', 'interval', 'hour', 'day_of_week']);
      const catalogId = ownedCatalog(args.catalog_id, true);
      const { id: feedId, feed: current } = await ownedFeed(catalogId, args.feed_id);
      const params: Record<string, string> = {};
      if (args.name !== undefined) params.name = requireName(args.name, 'Feed');
      const schedule = scheduleParam(args);
      if (schedule) params.schedule = schedule;
      if (!Object.keys(params).length) throw new MetaToolkitRefusal('Nothing to update: pass name and/or url + interval.');
      if (!schedule && params.name === current?.name) return noCatalogChange('product feed', { id: feedId, catalog_id: catalogId });
      const now = current?.schedule;
      const before = { name: current?.name ?? null, schedule: now ? { url: now.url, interval: now.interval, day_of_week: now.day_of_week, hour: now.hour, timezone: now.timezone } : null };
      const preview = [
        PREVIEW_HEADER,
        `Change feed ${feedId} ("${before.name ?? ''}") on ${catalogLabel(catalogId)}.`,
        ...(params.name !== undefined && params.name !== before.name ? [`name: ${shown(before.name)} → ${params.name}`] : []),
        ...(schedule ? [`schedule: ${before.schedule ? scheduleText(before.schedule) : 'none'} → ${scheduleText(JSON.parse(schedule))}`] : []),
      ].join('\n');
      return guarded({ catalogId, feedId, params, before }, preview, () => write('product feed update', 'POST', feedId, params, async () => {
        const feed = (await feedsOf(catalogId)).find((f) => String(f?.id) === feedId);
        const nameOk = params.name === undefined || feed?.name === params.name;
        return { ok: !!feed && nameOk && scheduleStored(schedule, feed) };
      }, { id: feedId, catalog_id: catalogId }));
    }

    case 'meta_product_feed_delete': {
      assertOnlyKeys(args, ['account_id', 'catalog_id', 'feed_id']);
      const catalogId = ownedCatalog(args.catalog_id, true);
      const { id: feedId, feed } = await ownedFeed(catalogId, args.feed_id);
      const preview = [
        PREVIEW_HEADER,
        `Delete feed ${feedId} ("${feed?.name ?? ''}", ${feed?.product_count ?? 'unknown'} products) from catalog ${catalogId}. Its products stop updating from this feed.`,
      ].join('\n');
      return guarded({ catalogId, feedId }, preview, () => write('product feed delete', 'DELETE', feedId, {}, async () => ({
        ok: !(await feedsOf(catalogId)).some((f) => String(f?.id) === feedId),
      }), { id: feedId, catalog_id: catalogId }));
    }

    case 'meta_feed_upload_create': {
      assertOnlyKeys(args, ['account_id', 'catalog_id', 'feed_id', 'url', 'update_only']);
      const catalogId = ownedCatalog(args.catalog_id, true);
      const { id: feedId, feed } = await ownedFeed(catalogId, args.feed_id);
      const { url, display } = validateFeedUrl(args.url);
      const params: Record<string, string> = { url, ...(args.update_only === true ? { update_only: 'true' } : {}) };
      const preview = [
        PREVIEW_HEADER,
        `Meta fetches ${display} into feed ${feedId} ("${feed?.name ?? ''}", ${feed?.product_count ?? 'unknown'} products) on ${catalogLabel(catalogId)} now.`,
        args.update_only === true ? 'Only products already in the feed are changed; none are added or deleted.' : 'This can add, change and delete products of this feed to match the file.',
      ].join('\n');
      return guarded({ catalogId, feedId, params }, preview, () => write('feed upload', 'POST', `${feedId}/uploads`, params, async (res) => {
        const id = String(res?.id ?? '');
        const uploads = list(await read(`${feedId}/uploads`, { fields: 'id', limit: '25' }));
        return { ok: numericId(id) && uploads.some((u) => String(u?.id) === id), id };
      }, { feed_id: feedId, url: display }));
    }

    case 'meta_feed_upload_get': {
      assertOnlyKeys(args, ['account_id', 'catalog_id', 'feed_id', 'upload_id']);
      const catalogId = ownedCatalog(args.catalog_id, false);
      const { id: feedId } = await ownedFeed(catalogId, args.feed_id);
      const redact = (u: any) => ({ ...u, url: u?.url ? (() => { try { return validateFeedUrl(u.url).display; } catch { return undefined; } })() : undefined });
      const uploads = list(await read(`${feedId}/uploads`, { fields: UPLOAD_FIELDS, limit: '25' })).map(redact);
      if (args.upload_id === undefined) return { account_id: accountId, catalog_id: catalogId, feed_id: feedId, uploads };
      const uploadId = String(args.upload_id);
      const upload = uploads.find((u) => String(u?.id) === uploadId);
      if (!upload) throw new MetaToolkitRefusal(`Upload ${uploadId} is not a recent upload session of feed ${feedId}.`);
      return { account_id: accountId, catalog_id: catalogId, feed_id: feedId, upload };
    }

    case 'meta_feed_rule_create': {
      assertOnlyKeys(args, ['account_id', 'catalog_id', 'feed_id', 'attribute', 'rule_type', 'params']);
      const catalogId = ownedCatalog(args.catalog_id, true);
      const { id: feedId } = await ownedFeed(catalogId, args.feed_id);
      const attribute = String(args.attribute ?? '').trim();
      if (!/^[A-Za-z0-9_.\-]{1,100}$/.test(attribute)) throw new MetaToolkitRefusal('attribute must be a feed column / attribute name.');
      if (!(RULE_TYPES as readonly string[]).includes(String(args.rule_type))) throw new MetaToolkitRefusal(`rule_type must be one of ${RULE_TYPES.join(', ')}.`);
      const ruleParams = args.params;
      if (!ruleParams || typeof ruleParams !== 'object' || Array.isArray(ruleParams) || !Object.values(ruleParams).every((v) => typeof v === 'string')) {
        throw new MetaToolkitRefusal('params must be an object of string values.');
      }
      const params = { attribute, rule_type: String(args.rule_type), params: JSON.stringify(ruleParams) };
      const preview = [
        PREVIEW_HEADER,
        `Add a ${params.rule_type} on attribute "${attribute}" to feed ${feedId} on ${catalogLabel(catalogId)}.`,
        `Settings: ${shown(params.params)}`,
        'It changes product data on the feed\'s next uploads.',
        'It cannot be removed later: Meta no longer lets apps delete a feed rule. Only deleting the whole feed removes it.',
      ].join('\n');
      return guarded({ catalogId, feedId, params }, preview, () => write('feed rule create', 'POST', `${feedId}/rules`, params, async (res) => {
        const id = String(res?.id ?? '');
        return { ok: numericId(id) && (await rulesOf(feedId)).some((r) => String(r?.id) === id), id };
      }, { feed_id: feedId }));
    }

    case 'meta_feed_rule_get': {
      assertOnlyKeys(args, ['account_id', 'catalog_id', 'feed_id']);
      const catalogId = ownedCatalog(args.catalog_id, false);
      const { id: feedId } = await ownedFeed(catalogId, args.feed_id);
      return { account_id: accountId, catalog_id: catalogId, feed_id: feedId, rules: await rulesOf(feedId) };
    }

    case 'meta_feed_rule_delete': {
      assertOnlyKeys(args, ['account_id', 'catalog_id', 'feed_id', 'rule_id']);
      const catalogId = ownedCatalog(args.catalog_id, true);
      const { id: feedId } = await ownedFeed(catalogId, args.feed_id);
      const ruleId = String(args.rule_id ?? '');
      if (!numericId(ruleId)) throw new MetaToolkitRefusal('rule_id must be a numeric Meta feed rule id.');
      const rule = (await rulesOf(feedId)).find((r) => String(r?.id) === ruleId);
      if (!rule) throw new MetaToolkitRefusal(`Rule ${ruleId} is not a rule of feed ${feedId}. Nothing was changed.`);
      const preview = [
        PREVIEW_HEADER,
        `Delete ${rule?.rule_type ?? 'rule'} ${ruleId} on attribute "${rule?.attribute ?? ''}" from feed ${feedId}. Future ingests no longer apply it.`,
      ].join('\n');
      return guarded({ catalogId, feedId, ruleId }, preview, () => write('feed rule delete', 'DELETE', ruleId, {}, async () => ({
        ok: !(await rulesOf(feedId)).some((r) => String(r?.id) === ruleId),
      }), { id: ruleId, feed_id: feedId }));
    }
  }
}
