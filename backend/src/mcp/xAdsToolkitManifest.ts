/**
 * ENG-3142 — Zoma X (Twitter) Ads toolkit: manifest + reads (provider #3; Google's is
 * googleToolkitManifest.ts). Dark until ZOMA_X_ADS_ENABLED=true.
 *
 * Two tools, split so MCP annotations are honest (toolkitToolAnnotations.ts):
 *   - x_ads_read  (read-only): LIST_ACCOUNTS, LIST_FUNDING_INSTRUMENTS, LIST_CAMPAIGNS,
 *     LIST_LINE_ITEMS, LIST_PROMOTED_TWEETS, GET_STATS (synchronous stats, chunked into
 *     <=7-day windows — X's sync limit — and merged).
 *   - x_ads_write (guarded, xAdsToolkitWrites.ts): CAMPAIGN CREATE/UPDATE/PAUSE/ACTIVATE,
 *     LINE_ITEM CREATE/UPDATE/PAUSE/ACTIVATE, PROMOTED_TWEET CREATE, and (ENG-3231) MEDIA UPLOAD
 *     (image/video → account media library, cannot spend) + AD_POST CREATE (promoted-only post
 *     from uploaded media, guarded preview; spends nothing until promoted on an ACTIVE line item).
 * Everything else is refused before any account or X call.
 */
import { MetaToolkitRefusal, unusedArgs } from './metaToolkitErrors';
import { validDate } from './zomaAdsReport';
import { xAdsMediaEnabled } from './zomaToolDefinitions';
import { X_ADS_PROVIDER } from './zomaProviders';
import { withUseWhen } from './zomaUseWhen';
import { xAdsListPages, xAdsRequest, xAdsRows, type XFetch } from '../services/xAdsClient';
import type { OAuth1Credentials } from '../utils/oauth1';

export const X_ADS_READ_TOOL = 'x_ads_read';
export const X_ADS_WRITE_TOOL = 'x_ads_write';
export const X_ADS_TOOL_NAMES = [X_ADS_READ_TOOL, X_ADS_WRITE_TOOL] as const;
export type XAdsToolName = (typeof X_ADS_TOOL_NAMES)[number];

export const X_ADS_READ_ACTIONS = [
  'LIST_ACCOUNTS', 'LIST_FUNDING_INSTRUMENTS', 'LIST_CAMPAIGNS', 'LIST_LINE_ITEMS', 'LIST_PROMOTED_TWEETS', 'GET_STATS',
] as const;

/** ENG-3732: what each read uses besides the account. `granularity`, `metric_groups` and `limit` don't change which rows are meant, so they never cause a refusal. */
const X_ADS_READ_ARGS: Record<string, readonly string[]> = {
  LIST_CAMPAIGNS: ['campaign_ids'],
  LIST_LINE_ITEMS: ['campaign_ids', 'line_item_ids'],
  LIST_PROMOTED_TWEETS: ['line_item_ids'],
  GET_STATS: ['entity', 'entity_ids', 'start_date', 'end_date'],
};

export const X_ADS_WRITES: Record<string, readonly string[]> = {
  CAMPAIGN: ['CREATE', 'UPDATE', 'PAUSE', 'ACTIVATE'],
  LINE_ITEM: ['CREATE', 'UPDATE', 'PAUSE', 'ACTIVATE'],
  PROMOTED_TWEET: ['CREATE'],
  MEDIA: ['UPLOAD'],
  AD_POST: ['CREATE'],
};

/** ENG-3231: the writes behind ZOMA_X_ADS_MEDIA_ENABLED (ads from the user's own creative). */
const X_ADS_MEDIA_ENTITIES = ['MEDIA', 'AD_POST'];
/** The write surface right now: MEDIA and AD_POST only while the media flag is on. */
export function xAdsWriteSurface(media: boolean = xAdsMediaEnabled()): Record<string, readonly string[]> {
  return media ? X_ADS_WRITES : Object.fromEntries(Object.entries(X_ADS_WRITES).filter(([e]) => !X_ADS_MEDIA_ENTITIES.includes(e)));
}

export const X_ADS_MEDIA_TYPES = ['IMAGE', 'VIDEO'] as const;

export const X_ADS_LINE_ITEM_OBJECTIVES = [
  'ENGAGEMENTS', 'WEBSITE_CLICKS', 'REACH', 'FOLLOWERS', 'VIDEO_VIEWS', 'APP_INSTALLS', 'APP_ENGAGEMENTS', 'PREROLL_VIEWS',
] as const;

export const X_ADS_STATS_ENTITIES = ['ACCOUNT', 'FUNDING_INSTRUMENT', 'CAMPAIGN', 'LINE_ITEM', 'PROMOTED_TWEET'] as const;
export const X_ADS_METRIC_GROUPS = ['ENGAGEMENT', 'BILLING', 'VIDEO', 'MEDIA', 'WEB_CONVERSION', 'MOBILE_CONVERSION', 'LIFE_TIME_VALUE_MOBILE_CONVERSION'] as const;

/**
 * X's synchronous stats endpoint accepts at most 604800s (7 days) per request, measured in
 * the account's timezone. A 7-calendar-day window that crosses a DST fall-back is 7d+1h
 * and X rejects it, so windows are 6 days.
 */
export const X_ADS_SYNC_STATS_MAX_DAYS = 6;
/** Longest range one GET_STATS call will chunk (bounds the number of X requests). */
export const X_ADS_STATS_MAX_RANGE_DAYS = 90;
/** X accepts at most 20 entity_ids per stats request. */
export const X_ADS_STATS_MAX_IDS = 20;
/**
 * ENG-3482: X scopes a stats request to one placement, and its numbers match Ads Manager only when all
 * three are read and added together (X analytics FAQ). GET_STATS reads each one for every window: at the
 * 90-day cap that is 15 windows x 3 placements = 45 requests whatever the id count (ids share a request),
 * inside X's 250 synchronous stats requests per user per 15 minutes.
 */
export const X_ADS_STATS_PLACEMENTS = ['ALL_ON_TWITTER', 'SPOTLIGHT', 'TREND'] as const;

export function isXAdsToolkitTool(name: string): name is XAdsToolName {
  return (X_ADS_TOOL_NAMES as readonly string[]).includes(name);
}

export function isXAdsToolkitWrite(name: string): boolean {
  return name === X_ADS_WRITE_TOOL;
}

/** Throws MetaToolkitRefusal (the toolkit's tool-level refusal) when outside the surface. */
export function assertXAdsToolkitCall(name: string, args: any, media: boolean = xAdsMediaEnabled()): void {
  if (!isXAdsToolkitTool(name)) throw new MetaToolkitRefusal(`Tool ${name} is not part of the X Ads toolkit.`);
  if (name === X_ADS_READ_TOOL) {
    if (!(X_ADS_READ_ACTIONS as readonly string[]).includes(String(args?.action))) {
      throw new MetaToolkitRefusal(`x_ads_read action must be one of ${X_ADS_READ_ACTIONS.join(', ')}.`);
    }
    // A filter the action doesn't use was ignored, so the answer covered the whole account.
    const unused = unusedArgs(args, ['action', 'account_id', 'granularity', 'metric_groups', 'limit', ...(X_ADS_READ_ARGS[String(args.action)] ?? [])]);
    if (unused.length) throw new MetaToolkitRefusal(`${args.action} does not accept: ${unused.slice(0, 5).join(', ')}.`);
    return;
  }
  const entity = String(args?.entity_type ?? '');
  const action = String(args?.action ?? '');
  // Own keys only: an inherited key ("constructor", "__proto__") is not an entity and must be refused, not crash.
  const actionsOf = (surface: Record<string, readonly string[]>): readonly string[] => (Object.prototype.hasOwnProperty.call(surface, entity) ? surface[entity] : []);
  if (!actionsOf(xAdsWriteSurface(media)).includes(action)) {
    throw new MetaToolkitRefusal(actionsOf(X_ADS_WRITES).includes(action)
      ? `${entity} ${action} is not enabled for X Ads yet.`
      : `${entity} ${action} is not part of the X Ads toolkit surface.`);
  }
}

const ACCOUNT_ID = { type: 'string', description: 'X Ads account id; needed only when more than one is connected.' };

/** inputSchema properties that only MEDIA UPLOAD / AD_POST CREATE take. */
const X_ADS_MEDIA_PROPERTIES = ['media_type', 'media_url', 'media_key', 'as_user_id', 'text', 'media_keys', 'website_url', 'headline'];

export function getXAdsToolkitManifest(media: boolean = xAdsMediaEnabled()) {
  const surface = xAdsWriteSurface(media);
  const tools = withUseWhen([
    {
      name: X_ADS_READ_TOOL,
      description:
        'X (Twitter) Ads reads on the connected X Ads account. LIST_ACCOUNTS (the connected ad accounts this X login can manage); ' +
        'LIST_FUNDING_INSTRUMENTS; LIST_CAMPAIGNS (campaign_ids?); LIST_LINE_ITEMS (campaign_ids? | line_item_ids?); ' +
        'LIST_PROMOTED_TWEETS (line_item_ids?); GET_STATS (entity, entity_ids 1-20, start_date, end_date as YYYY-MM-DD in the account time zone, ' +
        'granularity DAY|TOTAL, metric_groups default ENGAGEMENT+BILLING). Ranges longer than 7 days are fetched in 7-day windows and merged (max 90 days). ' +
        'Money fields ending in _local_micro are micros of the account currency (1,000,000 = 1.00).',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: [...X_ADS_READ_ACTIONS], description: 'What to read. The tool description lists the inputs each action takes.' },
          account_id: ACCOUNT_ID,
          campaign_ids: { type: 'array', items: { type: 'string' }, description: 'LIST_CAMPAIGNS / LIST_LINE_ITEMS filter.' },
          line_item_ids: { type: 'array', items: { type: 'string' }, description: 'LIST_LINE_ITEMS / LIST_PROMOTED_TWEETS filter.' },
          entity: { type: 'string', enum: [...X_ADS_STATS_ENTITIES], description: 'GET_STATS: entity type of entity_ids.' },
          entity_ids: { type: 'array', items: { type: 'string' }, description: 'GET_STATS: 1-20 ids (ACCOUNT: the account id).' },
          start_date: { type: 'string', description: 'GET_STATS: YYYY-MM-DD (inclusive).' },
          end_date: { type: 'string', description: 'GET_STATS: YYYY-MM-DD (exclusive).' },
          granularity: { type: 'string', enum: ['DAY', 'TOTAL'], description: 'GET_STATS: default DAY.' },
          metric_groups: { type: 'array', items: { type: 'string', enum: [...X_ADS_METRIC_GROUPS] }, description: 'GET_STATS: default ["ENGAGEMENT","BILLING"].' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    {
      name: X_ADS_WRITE_TOOL,
      description:
        'X (Twitter) Ads guarded writes. Every write is two calls: first without confirm (returns a PREVIEW and preview_token, nothing changes), ' +
        'show the preview to the user, then after their explicit approval repeat the exact same call with confirm=true and the preview_token. ' +
        'Budgets live on LINE ITEMS: X no longer accepts campaign budgets, so campaigns are created with budget_optimization=LINE_ITEM and no budget. ' +
        'CAMPAIGN CREATE (name, funding_instrument_id — the X ad account needs a payment method added at ads.x.com Billing, start_time?, end_time?; no budget) / ' +
        'UPDATE (campaign_id, name?; daily_budget?/total_budget? only for a legacy campaign that already has a campaign budget); ' +
        'LINE_ITEM CREATE (campaign_id, name, objective, daily_budget, total_budget?, bid_amount? — omit for automatic bidding, placements? default ALL_ON_TWITTER, ' +
        'targeting? {locations: X location targeting_values, keywords: broad keywords, follower_lookalike_user_ids: X user ids}) / UPDATE (line_item_id, name? bid_amount? daily_budget? total_budget?); ' +
        `PROMOTED_TWEET CREATE (line_item_id, tweet_ids 1-50${media ? ': existing posts or the post_id from AD_POST CREATE' : ' of existing posts'}); PAUSE / ACTIVATE (CAMPAIGN campaign_id | LINE_ITEM line_item_id). ` +
        (media
          ? 'Ads from your own creative: MEDIA UPLOAD (media_type IMAGE|VIDEO, media_url = public https file URL or zoma_prepare_upload file_url, name? up to 100 characters, ' +
            'as_user_id? = the promotable X user who will post it, default the account\'s full promotable user) uploads it to X and adds it to the ' +
            'account media library, returning media_key; it cannot spend, so it runs without a preview but is read back (a video still processing returns status PROCESSING: ' +
            'call again with media_type and media_key, without media_url, to re-check). Then AD_POST CREATE (text, media_keys 1-4 images or 1 video, as_user_id?, website_url? + headline? for a website card with one media: ' +
            'a card image must be JPG, PNG or BMP, at most 3 MB and at least 800 px wide) ' +
            'creates a promoted-only (nullcast) post via the usual preview and approval, and returns post_id for PROMOTED_TWEET CREATE. '
          : '') +
        'Budgets and bids are MAJOR units of the account currency (daily_budget: 50 = 50.00/day); the preview echoes the micros. ' +
        'New campaigns and line items are always created PAUSED; activating is its own ACTIVATE preview and approval ' +
        '(activating a campaign can spend up to the sum of its line items\' daily budgets). ' +
        'A write is done only when the result says verification CONFIRMED.',
      inputSchema: {
        type: 'object',
        properties: {
          entity_type: {
            type: 'string',
            enum: Object.keys(surface),
            description: media
              ? 'What the write changes: CAMPAIGN, LINE_ITEM (an ad group), PROMOTED_TWEET, MEDIA (upload an image or video) or AD_POST (a promoted-only post).'
              : 'What the write changes: CAMPAIGN, LINE_ITEM (an ad group) or PROMOTED_TWEET.',
          },
          action: {
            type: 'string',
            enum: [...new Set(Object.values(surface).flat())],
            description: media
              ? 'CREATE, UPDATE, PAUSE or ACTIVATE (turn on). PROMOTED_TWEET and AD_POST support CREATE only; MEDIA supports UPLOAD only.'
              : 'CREATE, UPDATE, PAUSE or ACTIVATE (turn on). PROMOTED_TWEET supports CREATE only.',
          },
          account_id: ACCOUNT_ID,
          campaign_id: { type: 'string', description: 'X campaign ID: the campaign to UPDATE, PAUSE or ACTIVATE, or the parent campaign for LINE_ITEM CREATE.' },
          line_item_id: { type: 'string', description: 'X line item ID: the line item to UPDATE, PAUSE or ACTIVATE, or the parent line item for PROMOTED_TWEET CREATE.' },
          funding_instrument_id: { type: 'string', description: 'CAMPAIGN CREATE: an ACTIVE one from LIST_FUNDING_INSTRUMENTS (none → add a payment method at ads.x.com Billing).' },
          name: { type: 'string', description: `Campaign or line item name, 1 to 255 characters. Required on CREATE; on UPDATE, the new name.${media ? ' MEDIA UPLOAD: optional media library name, 1 to 100 characters.' : ''}` },
          media_type: { type: 'string', enum: [...X_ADS_MEDIA_TYPES], description: 'MEDIA UPLOAD: IMAGE (jpg, png or webp up to 5 MB; gif up to 15 MB) or VIDEO (mp4 or mov, up to 512 MB).' },
          media_url: { type: 'string', description: 'MEDIA UPLOAD: public https URL of the image or video file, or the file_url from zoma_prepare_upload for a file on the user\'s computer.' },
          media_key: { type: 'string', description: 'MEDIA UPLOAD: instead of media_url, the media_key of an upload that was still PROCESSING, to re-check it (send media_type with it).' },
          as_user_id: { type: 'string', description: 'MEDIA UPLOAD / AD_POST CREATE: optional numeric id of a FULL promotable user of this X Ads account to own the media / post as. Default: the account\'s full promotable user.' },
          text: { type: 'string', description: 'AD_POST CREATE: the post text, 1 to 280 characters.' },
          media_keys: { type: 'array', items: { type: 'string' }, description: 'AD_POST CREATE: media_key values from MEDIA UPLOAD: 1-4 images, or 1 video (exactly 1 with a website card).' },
          website_url: { type: 'string', description: 'AD_POST CREATE: optional https landing page; makes the post a website card (needs headline and exactly one media_key).' },
          headline: { type: 'string', description: 'AD_POST CREATE: website card headline, 1 to 70 characters (with website_url only).' },
          daily_budget: { type: 'number', description: 'LINE_ITEM CREATE (required) / UPDATE: daily budget in MAJOR currency units. Not accepted on CAMPAIGN CREATE; on CAMPAIGN UPDATE only for a legacy campaign with its own budget.' },
          total_budget: { type: 'number', description: 'LINE_ITEM CREATE / UPDATE: optional lifetime budget in MAJOR currency units. Not accepted on CAMPAIGN CREATE.' },
          start_time: { type: 'string', description: 'CAMPAIGN / LINE_ITEM CREATE: optional ISO 8601 start (line items default to now).' },
          end_time: { type: 'string', description: 'CAMPAIGN / LINE_ITEM CREATE: optional ISO 8601 end (line items default to 30 days after start).' },
          objective: { type: 'string', enum: [...X_ADS_LINE_ITEM_OBJECTIVES], description: 'LINE_ITEM CREATE.' },
          bid_amount: { type: 'number', description: 'LINE_ITEM: max bid in MAJOR currency units; omit on CREATE for automatic bidding.' },
          placements: { type: 'array', items: { type: 'string', enum: ['ALL_ON_TWITTER', 'PUBLISHER_NETWORK', 'TWITTER_PROFILE', 'TWITTER_SEARCH', 'TWITTER_TIMELINE'] }, description: 'LINE_ITEM CREATE: where the ads show. Defaults to ALL_ON_TWITTER.' },
          targeting: {
            type: 'object',
            description: 'LINE_ITEM CREATE: optional basic targeting.',
            properties: {
              locations: { type: 'array', items: { type: 'string' }, description: 'X location targeting_values (e.g. "96683cc9126741d1" = United States).' },
              keywords: { type: 'array', items: { type: 'string' }, description: 'Broad-match keywords (max 100).' },
              follower_lookalike_user_ids: { type: 'array', items: { type: 'string' }, description: 'Numeric X user ids: target people similar to their followers.' },
            },
            additionalProperties: false,
          },
          tweet_ids: { type: 'array', items: { type: 'string' }, description: 'PROMOTED_TWEET CREATE: 1-50 numeric post ids.' },
          confirm: { type: 'boolean', description: 'Omit to get a PREVIEW (nothing changes). Set true only after the user explicitly approved that preview, together with its preview_token.' },
          preview_token: { type: 'string', description: 'The preview_token returned by the preview the user approved. Single use, 15 minutes; the call must repeat the previewed arguments exactly.' },
        },
        required: ['entity_type', 'action'],
        additionalProperties: false,
      },
    },
  ], { xMedia: media });
  if (!media) {
    const props = (tools[1] as any).inputSchema.properties;
    for (const key of X_ADS_MEDIA_PROPERTIES) delete props[key];
  }
  return tools;
}

// ── Reads ──────────────────────────────────────────────────────────────────────

export interface XAdsSession {
  /** Resolved X Ads account id (owned by the caller, connection usable). */
  accountId: string;
  credentials: OAuth1Credentials;
  fetchImpl?: XFetch;
  /**
   * Ad account ids the caller has connected (own and org-shared). LIST_ACCOUNTS shows only these: the login of an
   * org-shared connection belongs to a teammate and can see that teammate's other accounts.
   */
  connectedAccountIds?: string[];
}

const ID = /^[A-Za-z0-9]{1,32}$/;

function idList(raw: unknown, field: string, max: number): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > max || !raw.every((v) => typeof v === 'string' && ID.test(v))) {
    throw new MetaToolkitRefusal(`${field} must be 1-${max} X ids (letters and digits).`);
  }
  return raw as string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Split [start, end) into consecutive windows of at most `maxDays` days (dates as YYYY-MM-DD). */
export function chunkDateRange(startDate: string, endDate: string, maxDays = X_ADS_SYNC_STATS_MAX_DAYS): Array<{ start: string; end: string }> {
  // ENG-3711: Date.parse turns a day that doesn't exist (2026-02-30) into another one.
  if (!validDate(startDate) || !validDate(endDate)) throw new MetaToolkitRefusal('start_date and end_date must be YYYY-MM-DD.');
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  if (end <= start) throw new MetaToolkitRefusal('end_date must be after start_date.');
  if ((end - start) / DAY_MS > X_ADS_STATS_MAX_RANGE_DAYS) {
    throw new MetaToolkitRefusal(`GET_STATS covers at most ${X_ADS_STATS_MAX_RANGE_DAYS} days per call; split the range.`);
  }
  const windows: Array<{ start: string; end: string }> = [];
  for (let t = start; t < end; t += maxDays * DAY_MS) {
    const stop = Math.min(t + maxDays * DAY_MS, end);
    windows.push({ start: new Date(t).toISOString().slice(0, 10), end: new Date(stop).toISOString().slice(0, 10) });
  }
  return windows;
}

type StatsSeries = Array<number | null>;
type StatsSeriesGroup = Record<string, StatsSeries>;
type StatsTotal = number | null;

const isSeriesGroup = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const sumSeries = (series: StatsSeries): StatsTotal => {
  const nums = series.filter((v): v is number => typeof v === 'number');
  return nums.length ? nums.reduce((a, b) => a + b, 0) : null;
};

/**
 * Merge per-window stats responses: per entity id, each metric's series is concatenated in
 * window order (DAY), or summed to one value (TOTAL). A metric null in every window stays null.
 *
 * ENG-3483: X's WEB_CONVERSION metrics are an object of series (conversion_purchases: { metric,
 * sale_amount, order_quantity }). Each inner series is merged the same way and the object shape is
 * kept. A window where such a metric is null adds one null to each inner series, as it does for a
 * bare series.
 *
 * ENG-3737: `days` is the number of days in each window. With it every series gets one entry per day:
 * X answers null for a whole window without delivery, and one null for it moved later days to an earlier date.
 */
export function mergeStatsWindows(responses: any[], granularity: 'DAY' | 'TOTAL', days?: number[]): Array<{ id: string; metrics: Record<string, StatsSeries | StatsSeriesGroup | StatsTotal | Record<string, StatsTotal>> }> {
  const byId = new Map<string, Record<string, StatsSeries | StatsSeriesGroup>>();
  let daysBefore = 0;
  const padded = (series: StatsSeries): StatsSeries => [...series, ...Array<null>(Math.max(0, daysBefore - series.length)).fill(null)];
  for (const [index, body] of responses.entries()) {
    const noData = Array<null>(days?.[index] ?? 1).fill(null);
    for (const row of xAdsRows(body)) {
      const merged = byId.get(row.id) ?? {};
      const metrics = row?.id_data?.[0]?.metrics ?? {};
      for (const [key, value] of Object.entries(metrics)) {
        const prior = merged[key];
        if (isSeriesGroup(value)) {
          // Nulls collected before the first object window become the head of every inner series.
          const head = padded(Array.isArray(prior) ? prior : []);
          const group: StatsSeriesGroup = Array.isArray(prior) || !prior ? {} : prior;
          const length = Math.max(0, ...Object.values(group).map((inner) => inner.length));
          for (const [innerKey, inner] of Object.entries(value)) {
            const before = group[innerKey] ?? (Array.isArray(prior) ? head : Array<null>(length).fill(null));
            group[innerKey] = [...padded(before), ...(Array.isArray(inner) ? inner as StatsSeries : noData)];
          }
          merged[key] = group;
        } else if (prior && !Array.isArray(prior)) {
          for (const innerKey of Object.keys(prior)) prior[innerKey] = [...padded(prior[innerKey]), ...noData];
        } else {
          merged[key] = [...padded(prior ?? []), ...(Array.isArray(value) ? value as StatsSeries : noData)];
        }
      }
      byId.set(row.id, merged);
    }
    daysBefore += days?.[index] ?? 0;
  }
  // A window that leaves out the entity or the metric at the end of the range.
  for (const metrics of byId.values()) {
    for (const [key, series] of Object.entries(metrics)) {
      metrics[key] = Array.isArray(series) ? padded(series) : Object.fromEntries(Object.entries(series).map(([innerKey, inner]) => [innerKey, padded(inner)]));
    }
  }
  return [...byId.entries()].map(([id, metrics]) => ({
    id,
    metrics: granularity === 'DAY'
      ? metrics
      : Object.fromEntries(Object.entries(metrics).map(([k, series]) => [
        k,
        Array.isArray(series)
          ? sumSeries(series)
          : Object.fromEntries(Object.entries(series).map(([innerKey, inner]) => [innerKey, sumSeries(inner)])),
      ])),
  }));
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Add two metric values from different placements: series by position, objects of series key by key. */
function addMetric(a: unknown, b: unknown): unknown {
  if (Array.isArray(a) && Array.isArray(b)) {
    return Array.from({ length: Math.max(a.length, b.length) }, (_, i) => {
      const x = typeof a[i] === 'number' ? a[i] : null;
      const y = typeof b[i] === 'number' ? b[i] : null;
      return x === null ? y : y === null ? x : x + y;
    });
  }
  if (isRecord(a) && isRecord(b)) {
    const out: Record<string, unknown> = { ...a };
    for (const [k, v] of Object.entries(b)) out[k] = Object.prototype.hasOwnProperty.call(a, k) ? addMetric(a[k], v) : v;
    return out;
  }
  // One side has no data (null) or a shape that cannot be added: keep the side that has a series.
  if (Array.isArray(a) || isRecord(a)) return a;
  return Array.isArray(b) || isRecord(b) ? b : null;
}

/**
 * Add one window's stats responses, one per placement, into a single response of the same shape.
 * A metric with numbers in one placement only keeps them; null in every placement stays null.
 */
export function sumStatsPlacements(bodies: any[]): { data: Array<{ id: string; id_data: [{ metrics: Record<string, unknown> }] }> } {
  const byId = new Map<string, Record<string, unknown>>();
  for (const body of bodies) {
    for (const row of xAdsRows(body)) {
      if (typeof row?.id !== 'string') continue;
      const metrics = row.id_data?.[0]?.metrics;
      byId.set(row.id, addMetric(byId.get(row.id) ?? {}, isRecord(metrics) ? metrics : {}) as Record<string, unknown>);
    }
  }
  return { data: [...byId.entries()].map(([id, metrics]) => ({ id, id_data: [{ metrics }] })) };
}

const cutOff = (read: number) => `X has more than the first ${read} rows read here, so this list is not complete. Narrow it with the id filters where the action takes them.`;

/** ENG-3822: the lists whose ids an X read can name. */
const NAMED = { CAMPAIGN: { path: 'campaigns', ids: 'campaign_ids', noun: 'campaign' }, LINE_ITEM: { path: 'line_items', ids: 'line_item_ids', noun: 'line item' } } as const;

const hasNumbers = (value: unknown): boolean => (value !== null && typeof value === 'object' ? Object.values(value).some(hasNumbers) : typeof value === 'number');

/** Execute one x_ads_read call against the resolved account. */
export async function executeXAdsRead(args: any, session: XAdsSession) {
  assertXAdsToolkitCall(X_ADS_READ_TOOL, args);
  const acct = encodeURIComponent(session.accountId);
  const base = { credentials: session.credentials, fetchImpl: session.fetchImpl };
  const list = async (path: string, query: Record<string, unknown> = {}) => {
    const { rows: data, truncated } = await xAdsListPages({ ...base, path, query });
    return { success: true, account_id: session.accountId, count: data.length, ...(truncated ? { truncated, note: cutOff(data.length) } : {}), data };
  };
  /**
   * ENG-3822: X answers for an id that isn't in the account as for one that is empty or had no delivery. So the requested ids
   * without a row (`seen`) are looked up, deleted and draft ones included, and the answer names those X doesn't have. A failed lookup fails the read.
   */
  const namingMissing = async (answer: Record<string, any>, kind: keyof typeof NAMED, requested: string[] | undefined, seen: unknown[]): Promise<Record<string, any>> => {
    const { path, ids, noun } = NAMED[kind];
    const unseen = [...new Set(requested)].filter((id) => !seen.includes(id));
    if (!unseen.length) return answer;
    const { rows, truncated } = await xAdsListPages({ ...base, path: `/accounts/${acct}/${path}`, query: { [ids]: unseen, with_deleted: true, with_draft: true } });
    const missing = truncated ? [] : unseen.filter((id) => !rows.some((row) => row?.id === id));
    if (!missing.length) return answer;
    const note = missing.map((id) => `${noun} ${id} was not found on X Ads account ${session.accountId}.`).join(' ');
    return { ...answer, [`${ids}_not_in_account`]: missing, note: [answer.note, note].filter(Boolean).join(' ') };
  };

  switch (args.action) {
    case 'LIST_ACCOUNTS': {
      const mine = new Set(session.connectedAccountIds ?? [session.accountId]);
      const { rows, truncated } = await xAdsListPages({ ...base, path: '/accounts' });
      return { success: true, ...(truncated ? { truncated, note: cutOff(rows.length) } : {}), data: rows.filter((a) => mine.has(X_ADS_PROVIDER.normalizeId(a?.id))) };
    }
    case 'LIST_FUNDING_INSTRUMENTS':
      return list(`/accounts/${acct}/funding_instruments`);
    case 'LIST_CAMPAIGNS': {
      const campaign_ids = idList(args.campaign_ids, 'campaign_ids', 200);
      const answer = await list(`/accounts/${acct}/campaigns`, { campaign_ids });
      return namingMissing(answer, 'CAMPAIGN', campaign_ids, answer.data.map((row) => row?.id));
    }
    case 'LIST_LINE_ITEMS': {
      const campaign_ids = idList(args.campaign_ids, 'campaign_ids', 200);
      const line_item_ids = idList(args.line_item_ids, 'line_item_ids', 200);
      const answer = await list(`/accounts/${acct}/line_items`, { campaign_ids, line_item_ids });
      const named = await namingMissing(answer, 'CAMPAIGN', campaign_ids, answer.data.map((row) => row?.campaign_id));
      return namingMissing(named, 'LINE_ITEM', line_item_ids, answer.data.map((row) => row?.id));
    }
    case 'LIST_PROMOTED_TWEETS': {
      const line_item_ids = idList(args.line_item_ids, 'line_item_ids', 200);
      const answer = await list(`/accounts/${acct}/promoted_tweets`, { line_item_ids });
      return namingMissing(answer, 'LINE_ITEM', line_item_ids, answer.data.map((row) => row?.line_item_id));
    }
    case 'GET_STATS': {
      if (!(X_ADS_STATS_ENTITIES as readonly string[]).includes(String(args.entity))) {
        throw new MetaToolkitRefusal(`entity must be one of ${X_ADS_STATS_ENTITIES.join(', ')}.`);
      }
      const ids = idList(args.entity_ids, 'entity_ids', X_ADS_STATS_MAX_IDS);
      if (!ids) throw new MetaToolkitRefusal('entity_ids is required for GET_STATS.');
      const granularity = args.granularity === 'TOTAL' ? 'TOTAL' : 'DAY';
      const groups = args.metric_groups === undefined ? ['ENGAGEMENT', 'BILLING'] : args.metric_groups;
      if (!Array.isArray(groups) || !groups.length || !groups.every((g) => (X_ADS_METRIC_GROUPS as readonly string[]).includes(g))) {
        throw new MetaToolkitRefusal(`metric_groups must be from ${X_ADS_METRIC_GROUPS.join(', ')}.`);
      }
      const windows = chunkDateRange(String(args.start_date ?? ''), String(args.end_date ?? ''));
      const responses = [];
      for (const w of windows) {
        // Sequential on purpose: X rate-limits stats per user; parallel requests would trip it.
        // Any placement failing fails the read: a total missing a placement would look complete.
        const placements = [];
        for (const placement of X_ADS_STATS_PLACEMENTS) {
          placements.push(await xAdsRequest({
            ...base,
            path: `/stats/accounts/${acct}`,
            query: {
              entity: args.entity, entity_ids: ids, granularity, metric_groups: groups, placement,
              start_time: w.start, end_time: w.end,
            },
          }));
        }
        responses.push(sumStatsPlacements(placements));
      }
      const answer = {
        success: true,
        account_id: session.accountId,
        entity: args.entity,
        granularity,
        start_date: windows[0].start,
        end_date: windows[windows.length - 1].end,
        windows: windows.length,
        placements: [...X_ADS_STATS_PLACEMENTS],
        data: mergeStatsWindows(responses, granularity, granularity === 'DAY' ? windows.map((w) => (Date.parse(w.end) - Date.parse(w.start)) / DAY_MS) : undefined),
      };
      const kind = String(args.entity);
      return kind === 'CAMPAIGN' || kind === 'LINE_ITEM'
        ? namingMissing(answer, kind, ids, answer.data.filter((row) => hasNumbers(row.metrics)).map((row) => row.id))
        : answer;
    }
    default:
      throw new MetaToolkitRefusal(`x_ads_read action ${String(args.action)} is not supported.`);
  }
}
