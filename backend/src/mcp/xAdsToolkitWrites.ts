/**
 * ENG-3142 — guarded X (Twitter) Ads writes for external Zoma agents (provider #3 of the
 * ENG-2303 guarded-write flow; Google's is googleToolkitWrites.ts).
 *
 * Allowed: CAMPAIGN CREATE / UPDATE (name; budgets only on a legacy campaign that has one) /
 * PAUSE / ACTIVATE; LINE_ITEM CREATE (daily budget required, optional basic targeting: locations,
 * broad keywords, follower lookalikes) / UPDATE (name, bid, budgets) / PAUSE / ACTIVATE;
 * PROMOTED_TWEET CREATE (promote existing posts on a line item).
 *
 * Budgets live on line items: X v12 rejects new campaigns with campaign budget optimization
 * ("Create the campaign with budget_optimization=LINE_ITEM and set a daily budget on each line
 * item instead"), so CAMPAIGN CREATE sends budget_optimization=LINE_ITEM and no budget, and every
 * LINE_ITEM CREATE carries its own daily budget. A campaign's max daily spend is the sum of its
 * line items' daily budgets (or its own budget, for a legacy campaign that has one).
 *
 * Flow (shared guard, zomaWriteGuard.ts):
 *   1. Shape validation — pure, before any credential or X call.
 *   2. Payment method + usable X Ads connection (assertZomaWriteReady 'x_ads'); CAMPAIGN CREATE
 *      also needs a usable funding instrument on the X ad account (a card added at ads.x.com).
 *   3. Read the current state the preview describes (stable fields only, so spend counters
 *      moving between preview and confirm do not void the token).
 *   4. X_ADS_TOOLKIT_SPEND_CEILING (micros, same shape as GOOGLE_TOOLKIT_SPEND_CEILING) on
 *      daily budgets, and on activating at the daily spend that activation unlocks. Unset/empty
 *      → built-in DEFAULT_GOOGLE_X_SPEND_CEILING ($500/day, ≤2x per change; ENG-3212). Google's
 *      env var is never read for X.
 *   5. No confirm → PREVIEW + single-use preview_token bound to user, arguments and state.
 *   6. confirm=true + matching token → applied ONCE → independent read-back. Only CONFIRMED is
 *      success. A failure without a definite answer (no response, 5xx, 408) may have applied,
 *      so it is UNCONFIRMED, never "did not apply".
 *
 * New campaigns and line items are always created with entity_status PAUSED; ACTIVATE is the
 * only way to start delivery, and it is its own preview.
 *
 * ENG-3231 — ads from the user's own creative:
 *   MEDIA UPLOAD   image (https URL or zoma_prepare_upload file_url) or video → streamed into X's
 *                  chunked upload (xMediaUpload.ts; owned by the promotable user who will post it;
 *                  STATUS polled until succeeded, bounded; at most X_MEDIA_MAX_CONCURRENT_UPLOADS at
 *                  once per process) → registered in the account media library → read back. Cannot
 *                  spend, so no preview (same rule as Meta AD_CREATIVE UPLOAD_* and Google ASSET
 *                  UPLOAD), but behind the same write gate. Any X error once the file reached X
 *                  returns its media_key and how to re-check it, never a bare failure.
 *   AD_POST CREATE promoted-only (nullcast) post with uploaded media_keys (+ optional website
 *                  card) on the usual preview → confirm → apply once → read-back. A nullcast post
 *                  delivers nothing until PROMOTED_TWEET CREATE puts it on a line item that is ACTIVE.
 *   Both sit behind ZOMA_X_ADS_MEDIA_ENABLED (xAdsToolkitManifest refuses them while it is off).
 *   PROMOTED_TWEET CREATE on an ACTIVE line item can start spend, so it needs the Zoma plan
 *   (assertPublishAllowed) like ACTIVATE.
 */
import { getJwtSecret } from '../config/jwt';
import { evaluateMetaSpendCeiling, type MetaSpendCeilingPolicy } from '../services/agentMode/metaSpendCeiling';
import { xAdsListAll, xAdsObject, xAdsRequest, xAdsRows, XAdsApiError, xAdsFailureReason, type XAdsRequestOptions } from '../services/xAdsClient';
import { MetaToolkitRefusal, unusedArgs } from './metaToolkitErrors';
import { formatMicros, googleSpendCeilingPolicyFromEnv, majorToMicros, spendCeilingRefusalMessage } from './googleToolkitWrites';
import { X_MEDIA_MAX_GIF_BYTES, X_MEDIA_MAX_IMAGE_BYTES, X_MEDIA_MAX_VIDEO_BYTES, xAdsMediaEnabled, xAdsMediaEnabledForUser } from './zomaToolDefinitions';
import { assertXAdsToolkitCall, X_ADS_LINE_ITEM_OBJECTIVES, X_ADS_MEDIA_TYPES, X_ADS_WRITE_TOOL, type XAdsSession } from './xAdsToolkitManifest';
import {
  xUploadMedia, pollXMediaStatus, XMediaUploadError, type XMediaCategory, type XMediaSource, type XMediaUploadOptions, type XMediaUploadResult,
} from '../services/xMediaUpload';
import { validDate } from './zomaAdsReport';
import { assertZomaWriteReady, ZomaNotReadyError } from './zomaOnboarding';
import { classifyCampaignChange, type CampaignChange, type CampaignChangeClassification } from '../services/campaignChangeRiskPolicy';
import {
  consumeToken, defaultConsumedTokenStore, type ConsumedTokens, previewFingerprint, previewResponse, previewTokenMatches, type WriteVerification,
} from './zomaWriteGuard';
import { spendCannotRise } from './zomaSpendDirection';

export interface XAdsWriteDeps {
  assertReady: (userId: string) => Promise<void>;
  request: <T = any>(opts: XAdsRequestOptions) => Promise<T>;
  listAll: (opts: XAdsRequestOptions) => Promise<any[]>;
  spendCeilingPolicy: () => MetaSpendCeilingPolicy | null;
  secret: () => string;
  now: () => number;
  consumedTokens: ConsumedTokens;
  /** ENG-3265: shadow-only risk telemetry on PREVIEW. Never affects the response. */
  shadowClassify?: (change: CampaignChange, classification: CampaignChangeClassification) => void | Promise<void>;
  /** ENG-3231 MEDIA UPLOAD: caller's own staged file or a public https URL → URL the server may fetch. */
  resolveMediaUrl?: (userId: string, raw: unknown, kind: 'image' | 'video') => Promise<string>;
  /** SSRF-safe streaming download (never buffered whole), cut off past maxBytes. */
  openMedia?: (url: string, maxBytes: number) => Promise<XMediaStream>;
  uploadMedia?: (source: XMediaSource, mimeType: string, category: XMediaCategory, opts: XMediaUploadOptions) => Promise<XMediaUploadResult>;
  pollMedia?: typeof pollXMediaStatus;
  /** AD_POST website card: what the media library image actually is (format, size, width). */
  inspectImage?: (url: string) => Promise<{ format: string; bytes: number; width: number }>;
  /** The Zoma plan paywall, for a write that can start spend (PROMOTED_TWEET CREATE on an ACTIVE line item). */
  assertPublishAllowed?: (userId: string) => Promise<void>;
  /** After a 401 during MEDIA UPLOAD: is the X login itself gone? The gateway answers this. */
  loginRevoked?: () => Promise<boolean>;
}

export interface XMediaStream {
  contentLength?: number;
  body: AsyncIterable<Uint8Array>;
  close: () => void;
}

/**
 * X's limits for a promoted image (GIF: 15 MB). Videos are streamed, not buffered; the 512 MB cap
 * (below X's 1 GB) bounds how long one upload holds one of the X_MEDIA_MAX_CONCURRENT_UPLOADS slots.
 */
export { X_MEDIA_MAX_IMAGE_BYTES, X_MEDIA_MAX_GIF_BYTES, X_MEDIA_MAX_VIDEO_BYTES };
/** Uploads streaming through this process at once; more are refused (nothing sent) until one ends. */
export const X_MEDIA_MAX_CONCURRENT_UPLOADS = 2;
/** X website card image: JPG, PNG or BMP, at most 3 MB, at least 800 px wide. */
export const X_CARD_IMAGE_MAX_BYTES = 3 * 1024 * 1024;
export const X_CARD_IMAGE_MIN_WIDTH = 800;
const X_CARD_IMAGE_FORMATS = ['jpeg', 'png', 'bmp'];
/** MEDIA UPLOAD name: X's media library limit. */
const X_MEDIA_NAME_MAX = 100;

let activeUploads = 0;
/** One process-wide upload slot, or null when all are taken. Exported for tests. */
export function acquireXMediaUploadSlot(): (() => void) | null {
  if (activeUploads >= X_MEDIA_MAX_CONCURRENT_UPLOADS) return null;
  activeUploads += 1;
  let released = false;
  return () => {
    if (!released) {
      released = true;
      activeUploads -= 1;
    }
  };
}

const defaultResolveMediaUrl = async (userId: string, raw: unknown, kind: 'image' | 'video') => {
  const creatives = await import('./metaToolkitCreatives');
  return kind === 'image' ? creatives.resolveZomaImageUrl(userId, raw, 'media_url') : creatives.resolveZomaVideoUrl(userId, raw, 'media_url');
};
const defaultOpenMedia = async (url: string, maxBytes: number): Promise<XMediaStream> => {
  const { openPublicStreamFollowingRedirects } = await import('../utils/ssrfGuard');
  return openPublicStreamFollowingRedirects(url, maxBytes, 10 * 60_000);
};
const defaultInspectImage = async (url: string) => {
  const { fetchBufferFollowingRedirects, DEFAULT_MAX_REDIRECTS } = await import('../utils/ssrfGuard');
  let buffer: Buffer;
  try {
    // One byte over the card limit is enough to know it is too big.
    ({ buffer } = await fetchBufferFollowingRedirects(url, {}, DEFAULT_MAX_REDIRECTS, 30_000, X_CARD_IMAGE_MAX_BYTES + 1));
  } catch (error) {
    if (/too large/i.test(error instanceof Error ? error.message : '')) return { format: 'unknown', bytes: Infinity, width: 0 };
    throw error;
  }
  const format = buffer.subarray(0, 2).toString('latin1') === 'BM' ? 'bmp' : sniffXMedia(buffer)?.mime.replace('image/', '') ?? 'unknown';
  const sharp = (await import('sharp')).default;
  const width = format === 'unknown' ? 0 : ((await sharp(buffer).metadata()).width ?? 0);
  return { format, bytes: buffer.length, width };
};
const defaultAssertPublishAllowed = async (userId: string) =>
  (await import('./zomaBilling')).assertZomaPublishAllowed(userId, { platform: 'x_ads', toolName: X_ADS_WRITE_TOOL });

export const defaultXAdsWriteDeps: XAdsWriteDeps = {
  assertReady: (userId) => assertZomaWriteReady(userId, undefined, 'x_ads'),
  request: xAdsRequest,
  listAll: (opts) => xAdsListAll(opts),
  spendCeilingPolicy: () => googleSpendCeilingPolicyFromEnv(process.env.X_ADS_TOOLKIT_SPEND_CEILING),
  secret: () => getJwtSecret(),
  now: () => Date.now(),
  consumedTokens: defaultConsumedTokenStore,
  resolveMediaUrl: defaultResolveMediaUrl,
  openMedia: defaultOpenMedia,
  uploadMedia: xUploadMedia,
  pollMedia: pollXMediaStatus,
  inspectImage: defaultInspectImage,
  assertPublishAllowed: defaultAssertPublishAllowed,
};

/**
 * ENG-3265 (child of ENG-1970): map an X write on an existing campaign/line item to risk-policy
 * changes. CREATE ops (always PAUSED) and PROMOTED_TWEET CREATE are not classified. Shadow only.
 */
export function xWriteToCampaignChanges(
  userId: string,
  accountId: string,
  v: { op: string; target?: { kind: string; id: string }; fields: Record<string, string | number> },
  prior: any,
): CampaignChange[] {
  if (!v.target) return [];
  const base = { orgId: userId, provider: 'x_ads', objectId: `${accountId}:${v.target.kind}:${v.target.id}` };
  if (v.fields.entity_status === 'PAUSED') return [{ ...base, kind: 'pause', field: 'entity_status', value: 'PAUSED', reversible: true }];
  if (v.fields.entity_status === 'ACTIVE') return [{ ...base, kind: 'activation', field: 'entity_status', value: 'ACTIVE', reversible: true }];
  const out: CampaignChange[] = [];
  for (const field of ['daily_budget_amount_local_micro', 'total_budget_amount_local_micro']) {
    const proposed = v.fields[field];
    if (typeof proposed !== 'number') continue;
    const was = prior?.[field];
    // Unreadable prior counts as an increase (conservative).
    out.push({ ...base, kind: typeof was === 'number' && proposed <= was ? 'budget_decrease' : 'budget_increase', field, value: proposed, reversible: true });
  }
  if (typeof v.fields.bid_amount_local_micro === 'number') {
    out.push({ ...base, kind: 'bid_adjustment', field: 'bid_amount_local_micro', value: v.fields.bid_amount_local_micro, reversible: true });
  }
  if (v.fields.name !== undefined) out.push({ ...base, kind: 'creative_copy_edit', field: 'name', value: null, reversible: true });
  return out;
}

function defaultXShadowClassify(change: CampaignChange, c: CampaignChangeClassification): void {
  console.info(JSON.stringify({
    event: 'campaign_change_risk_shadow', provider: change.provider, kind: change.kind,
    objectId: change.objectId, risk: c.risk, decision: c.decision, reasons: c.reasons,
  }));
}

const ID = /^[A-Za-z0-9]{1,32}$/;
const NUMERIC_ID = /^\d{1,25}$/;
/** X media keys look like 3_1234567890 (type prefix + media id). */
const MEDIA_KEY = /^\d{1,2}_\d{1,25}$/;
/** ENG-3930: X refuses a whole targeting batch above this size. */
const X_TARGETING_BATCH_MAX = 500;
const PLACEMENTS = ['ALL_ON_TWITTER', 'PUBLISHER_NETWORK', 'TWITTER_PROFILE', 'TWITTER_SEARCH', 'TWITTER_TIMELINE'];

const requireId = (v: unknown, field: string): string => {
  if (typeof v !== 'string' || !ID.test(v)) throw new MetaToolkitRefusal(`${field} is required (an X id from x_ads_read).`);
  return v;
};
const requireName = (v: unknown, max = 255): string => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw new MetaToolkitRefusal(`name must be 1-${max} characters.`);
  return v.trim();
};
const optionalUserId = (v: unknown): string | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !NUMERIC_ID.test(v)) throw new MetaToolkitRefusal('as_user_id must be the numeric id of a full promotable user of this X Ads account.');
  return v;
};
/** X requires an end_time on every line item; used when the caller gives none. */
export const X_ADS_LINE_ITEM_DEFAULT_DAYS = 30;
/** X accepts only yyyy-MM-ddTHH:mm:ssZ (no milliseconds, UTC). */
export const toXTime = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const optionalIso = (v: unknown, field: string): string | undefined => {
  if (v === undefined) return undefined;
  // ENG-3713: Date.parse turns a day that doesn't exist (2027-02-30) into another one, and reads "March 5 2027" in the server's time zone.
  if (typeof v !== 'string' || !validDate(v.slice(0, 10)) || !Number.isFinite(Date.parse(v))) throw new MetaToolkitRefusal(`${field} must be an ISO 8601 date-time.`);
  return toXTime(Date.parse(v));
};
/** ENG-3901: the start_time and end_time of a create, as X takes them; an end that isn't after the start is refused. */
const scheduleFields = (args: any): Record<string, string> => {
  const start = optionalIso(args.start_time, 'start_time');
  const end = optionalIso(args.end_time, 'end_time');
  if (start && end && Date.parse(end) <= Date.parse(start)) throw new MetaToolkitRefusal('end_time must be after start_time.');
  return { ...(start ? { start_time: start } : {}), ...(end ? { end_time: end } : {}) };
};
const stringList = (v: unknown, field: string, max: number, re: RegExp): string[] => {
  if (!Array.isArray(v) || v.length === 0 || v.length > max || !v.every((s) => typeof s === 'string' && re.test(s))) {
    throw new MetaToolkitRefusal(`${field} must be 1-${max} valid values.`);
  }
  return [...new Set(v as string[])];
};

interface TargetingCriterion { targeting_type: string; targeting_value: string }

/** Validated, X-shaped write. `fields` is what X receives and what the read-back must show. */
interface ValidatedXWrite {
  op: string;
  /** Entity read before (preview) and after (read-back). */
  target?: { kind: 'campaign' | 'line_item'; id: string };
  parent?: { kind: 'funding_instrument' | 'campaign' | 'line_item'; id: string };
  fields: Record<string, string | number>;
  targeting: TargetingCriterion[];
  tweetIds?: string[];
  /** AD_POST CREATE: media in post order, and the optional website card. */
  mediaKeys?: string[];
  card?: { websiteUrl: string; headline: string };
  /** MEDIA UPLOAD / AD_POST CREATE: the promotable user asked for (default: the account's FULL one). */
  asUserId?: string;
  /** MEDIA UPLOAD. */
  media?: { type: 'IMAGE' | 'VIDEO'; url?: string; key?: string; name?: string };
}

const httpsUrl = (v: unknown, field: string): string => {
  let url: URL;
  try {
    url = new URL(String(v));
  } catch {
    throw new MetaToolkitRefusal(`${field} must be an https URL.`);
  }
  if (url.protocol !== 'https:' || typeof v !== 'string' || v.length > 1000) throw new MetaToolkitRefusal(`${field} must be an https URL.`);
  return url.toString();
};
const chars = (s: string) => [...s].length;

const X_POST_MAX = 280;
const X_POST_LINK_CHARS = 23;
const X_POST_LINK = /https?:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:[/?#][\w\u0400-\u04FF\-.~:/?#[\]@!$&'()*+,;=%|]*)?/gi;
/** A flag, a keycap, or an emoji with its skin tone and joined parts: X counts each as one emoji. */
const X_POST_EMOJI = /\p{RI}\p{RI}|[#*0-9]\uFE0F?\u20E3|(?:\p{Emoji_Presentation}\uFE0F?|\p{Extended_Pictographic}(?:\uFE0F|(?=\u200D\p{Emoji}))|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\p{Emoji_Modifier}?[\u{E0020}-\u{E007F}]*(?:\u200D\p{Emoji}\uFE0F?\p{Emoji_Modifier}?)*/gu;
/** Code points that count 1; every other one counts 2 (twitter-text config v3). */
const X_POST_SINGLE = /[\u0000-\u10FF\u2000-\u200D\u2010-\u201F\u2032-\u2037]/;
/**
 * ENG-3762: the length of a post as X counts it: a link is 23, an emoji 2, most other scripts 2 a character.
 * A link without http(s):// is counted letter by letter. https://docs.x.com/fundamentals/counting-characters
 */
export function xPostLength(text: string): number {
  const plain = text.normalize('NFC')
    // A full stop or bracket that ends the sentence is not part of the link; a bracket opened inside the link is.
    // The lookbehind keeps a very long run of full stops from being read again from each of its characters.
    .replace(X_POST_LINK, (link) => '0'.repeat(X_POST_LINK_CHARS) + ((link.includes('(') ? /(?<![.,:;!?'[\]])[.,:;!?'[\]]+$/ : /(?<![.,:;!?')[\]])[.,:;!?')[\]]+$/).exec(link)?.[0] ?? ''))
    .replace(X_POST_EMOJI, '00');
  return [...plain].reduce((n, ch) => n + (X_POST_SINGLE.test(ch) ? 1 : 2), 0);
}

/** ENG-3732: what each write uses. Anything else was dropped without a word, so the preview left out part of what the user asked for. */
const ACCEPTED: Record<string, readonly string[]> = {
  // The budgets have their own refusal below.
  'CAMPAIGN CREATE': ['name', 'funding_instrument_id', 'start_time', 'end_time', 'daily_budget', 'total_budget'],
  'CAMPAIGN UPDATE': ['campaign_id', 'name', 'daily_budget', 'total_budget'],
  'CAMPAIGN PAUSE': ['campaign_id'],
  'CAMPAIGN ACTIVATE': ['campaign_id'],
  'LINE_ITEM CREATE': ['campaign_id', 'name', 'daily_budget', 'total_budget', 'objective', 'placements', 'bid_amount', 'start_time', 'end_time', 'targeting'],
  'LINE_ITEM UPDATE': ['line_item_id', 'name', 'bid_amount', 'daily_budget', 'total_budget'],
  'LINE_ITEM PAUSE': ['line_item_id'],
  'LINE_ITEM ACTIVATE': ['line_item_id'],
  'PROMOTED_TWEET CREATE': ['line_item_id', 'tweet_ids'],
  'MEDIA UPLOAD': ['media_type', 'media_url', 'media_key', 'name', 'as_user_id'],
  'AD_POST CREATE': ['text', 'media_keys', 'website_url', 'headline', 'as_user_id'],
};
const TARGETING_KEYS = ['locations', 'keywords', 'follower_lookalike_user_ids'];
const ENVELOPE = ['entity_type', 'action', 'account_id', 'confirm', 'preview_token'];

/** media: the media tools are open to this caller (global flag or the per-user list); callers with a user id pass xAdsMediaEnabledForUser. */
export function validateXAdsWriteShape(args: any, currency: string, media: boolean = xAdsMediaEnabled()): ValidatedXWrite {
  assertXAdsToolkitCall(X_ADS_WRITE_TOOL, args, media);
  const op = `${args.entity_type} ${args.action}`;
  const fields: Record<string, string | number> = {};
  const money = (v: unknown, field: string) => {
    const micros = majorToMicros(v, currency, field);
    if (micros <= 0) throw new MetaToolkitRefusal(`${field} must be greater than 0.`);
    return micros;
  };
  if ('entity_status' in (args ?? {}) || 'status' in (args ?? {})) {
    throw new MetaToolkitRefusal('Status changes are their own PAUSE / ACTIVATE call; creates are always PAUSED.');
  }
  const unused = [
    ...unusedArgs(args, [...ENVELOPE, ...(ACCEPTED[op] ?? [])]),
    ...(op === 'LINE_ITEM CREATE' && args.targeting && typeof args.targeting === 'object' && !Array.isArray(args.targeting) ? unusedArgs(args.targeting, TARGETING_KEYS).map((key) => `targeting.${key}`) : []),
  ];
  if (unused.length) throw new MetaToolkitRefusal(`${op} does not accept: ${unused.slice(0, 5).join(', ')}. Nothing was sent.`);

  switch (op) {
    case 'CAMPAIGN CREATE': {
      if (args.daily_budget !== undefined || args.total_budget !== undefined) {
        throw new MetaToolkitRefusal(
          'X no longer accepts budgets on new campaigns (campaign budget optimization is retired). Create the campaign without '
          + 'daily_budget/total_budget, then set daily_budget (and optional total_budget) on each LINE_ITEM CREATE.',
        );
      }
      fields.name = requireName(args.name);
      fields.funding_instrument_id = requireId(args.funding_instrument_id, 'funding_instrument_id');
      fields.budget_optimization = 'LINE_ITEM';
      Object.assign(fields, scheduleFields(args));
      fields.entity_status = 'PAUSED';
      return { op, parent: { kind: 'funding_instrument', id: String(fields.funding_instrument_id) }, fields, targeting: [] };
    }
    case 'CAMPAIGN UPDATE': {
      const id = requireId(args.campaign_id, 'campaign_id');
      if (args.name !== undefined) fields.name = requireName(args.name);
      if (args.daily_budget !== undefined) fields.daily_budget_amount_local_micro = money(args.daily_budget, 'daily_budget');
      if (args.total_budget !== undefined) fields.total_budget_amount_local_micro = money(args.total_budget, 'total_budget');
      if (!Object.keys(fields).length) throw new MetaToolkitRefusal('CAMPAIGN UPDATE needs name, daily_budget or total_budget.');
      return { op, target: { kind: 'campaign', id }, fields, targeting: [] };
    }
    case 'LINE_ITEM CREATE': {
      const campaignId = requireId(args.campaign_id, 'campaign_id');
      fields.campaign_id = campaignId;
      fields.name = requireName(args.name);
      if (args.daily_budget === undefined) throw new MetaToolkitRefusal('LINE_ITEM CREATE needs daily_budget (major currency units): X budgets live on line items.');
      fields.daily_budget_amount_local_micro = money(args.daily_budget, 'daily_budget');
      if (args.total_budget !== undefined) fields.total_budget_amount_local_micro = money(args.total_budget, 'total_budget');
      if (!(X_ADS_LINE_ITEM_OBJECTIVES as readonly string[]).includes(args.objective)) {
        throw new MetaToolkitRefusal(`objective must be one of ${X_ADS_LINE_ITEM_OBJECTIVES.join(', ')}.`);
      }
      fields.objective = args.objective;
      fields.product_type = 'PROMOTED_TWEETS';
      fields.placements = (args.placements === undefined ? ['ALL_ON_TWITTER'] : stringList(args.placements, 'placements', 5, /^[A-Z_]+$/)).join(',');
      if (String(fields.placements).split(',').some((p) => !PLACEMENTS.includes(p))) throw new MetaToolkitRefusal(`placements must be from ${PLACEMENTS.join(', ')}.`);
      if (args.bid_amount === undefined) fields.bid_strategy = 'AUTO';
      else {
        fields.bid_strategy = 'MAX';
        fields.bid_amount_local_micro = money(args.bid_amount, 'bid_amount');
      }
      // X requires start_time on line items. An explicit one is part of the previewed fields;
      // otherwise "now" is filled in at apply time (outside the preview fingerprint).
      Object.assign(fields, scheduleFields(args));
      fields.entity_status = 'PAUSED';
      const targeting: TargetingCriterion[] = [];
      const t = args.targeting;
      if (t !== undefined) {
        if (!t || typeof t !== 'object' || Array.isArray(t)) throw new MetaToolkitRefusal('targeting must be an object.');
        if (t.locations !== undefined) {
          for (const v of stringList(t.locations, 'targeting.locations', 2000, /^[a-f0-9]{16}$/)) targeting.push({ targeting_type: 'LOCATION', targeting_value: v });
        }
        if (t.keywords !== undefined) {
          // ENG-3783: trimmed before the check, so a blank keyword is refused and " shoes " is the same keyword as "shoes".
          const keywords = Array.isArray(t.keywords) ? t.keywords.map((k: unknown) => (typeof k === 'string' ? k.trim() : k)) : t.keywords;
          for (const v of stringList(keywords, 'targeting.keywords', 100, /^[^\n]{1,80}$/)) targeting.push({ targeting_type: 'BROAD_KEYWORD', targeting_value: v });
        }
        if (t.follower_lookalike_user_ids !== undefined) {
          for (const v of stringList(t.follower_lookalike_user_ids, 'targeting.follower_lookalike_user_ids', 100, NUMERIC_ID)) {
            targeting.push({ targeting_type: 'SIMILAR_TO_FOLLOWERS_OF_USER', targeting_value: v });
          }
        }
      }
      return { op, parent: { kind: 'campaign', id: campaignId }, fields, targeting };
    }
    case 'LINE_ITEM UPDATE': {
      const id = requireId(args.line_item_id, 'line_item_id');
      if (args.name !== undefined) fields.name = requireName(args.name);
      if (args.bid_amount !== undefined) {
        fields.bid_strategy = 'MAX';
        fields.bid_amount_local_micro = money(args.bid_amount, 'bid_amount');
      }
      if (args.daily_budget !== undefined) fields.daily_budget_amount_local_micro = money(args.daily_budget, 'daily_budget');
      if (args.total_budget !== undefined) fields.total_budget_amount_local_micro = money(args.total_budget, 'total_budget');
      if (!Object.keys(fields).length) throw new MetaToolkitRefusal('LINE_ITEM UPDATE needs name, bid_amount, daily_budget or total_budget.');
      return { op, target: { kind: 'line_item', id }, fields, targeting: [] };
    }
    case 'CAMPAIGN PAUSE':
    case 'CAMPAIGN ACTIVATE':
      return { op, target: { kind: 'campaign', id: requireId(args.campaign_id, 'campaign_id') }, fields: { entity_status: args.action === 'ACTIVATE' ? 'ACTIVE' : 'PAUSED' }, targeting: [] };
    case 'LINE_ITEM PAUSE':
    case 'LINE_ITEM ACTIVATE':
      return { op, target: { kind: 'line_item', id: requireId(args.line_item_id, 'line_item_id') }, fields: { entity_status: args.action === 'ACTIVATE' ? 'ACTIVE' : 'PAUSED' }, targeting: [] };
    case 'PROMOTED_TWEET CREATE': {
      const lineItemId = requireId(args.line_item_id, 'line_item_id');
      const tweetIds = stringList(args.tweet_ids, 'tweet_ids', 50, NUMERIC_ID);
      return { op, parent: { kind: 'line_item', id: lineItemId }, fields: { line_item_id: lineItemId, tweet_ids: tweetIds.join(',') }, targeting: [], tweetIds };
    }
    case 'MEDIA UPLOAD': {
      if (!(X_ADS_MEDIA_TYPES as readonly string[]).includes(args.media_type)) throw new MetaToolkitRefusal(`media_type must be ${X_ADS_MEDIA_TYPES.join(' or ')}.`);
      const hasUrl = args.media_url !== undefined;
      const hasKey = args.media_key !== undefined;
      if (hasUrl === hasKey) throw new MetaToolkitRefusal('MEDIA UPLOAD needs exactly one of media_url (a new upload) or media_key (re-check an upload that was still PROCESSING).');
      if (hasKey && (typeof args.media_key !== 'string' || !MEDIA_KEY.test(args.media_key))) throw new MetaToolkitRefusal('media_key must be a media_key returned by MEDIA UPLOAD (e.g. 7_1234567890).');
      if (hasUrl && (typeof args.media_url !== 'string' || !args.media_url.trim())) throw new MetaToolkitRefusal('media_url must be a public https URL or the file_url from zoma_prepare_upload.');
      const name = args.name === undefined ? undefined : requireName(args.name, X_MEDIA_NAME_MAX);
      return {
        op, fields: {}, targeting: [], asUserId: optionalUserId(args.as_user_id),
        media: { type: args.media_type, url: hasUrl ? args.media_url.trim() : undefined, key: hasKey ? args.media_key : undefined, name },
      };
    }
    case 'AD_POST CREATE': {
      if (typeof args.text !== 'string' || !args.text.trim() || xPostLength(args.text) > X_POST_MAX) throw new MetaToolkitRefusal('text must be 1-280 characters.');
      const mediaKeys = (() => {
        if (!Array.isArray(args.media_keys) || args.media_keys.length === 0 || args.media_keys.length > 4
          || !args.media_keys.every((k: unknown) => typeof k === 'string' && MEDIA_KEY.test(k))) {
          throw new MetaToolkitRefusal('media_keys must be 1-4 media_key values from MEDIA UPLOAD.');
        }
        if (new Set(args.media_keys).size !== args.media_keys.length) throw new MetaToolkitRefusal('media_keys must not repeat.');
        return args.media_keys as string[];
      })();
      let card: ValidatedXWrite['card'];
      if (args.website_url !== undefined || args.headline !== undefined) {
        const websiteUrl = httpsUrl(args.website_url, 'website_url');
        if (typeof args.headline !== 'string' || !args.headline.trim() || chars(args.headline) > 70) {
          throw new MetaToolkitRefusal('A website card needs headline, 1-70 characters.');
        }
        if (mediaKeys.length !== 1) throw new MetaToolkitRefusal('A website card carries exactly one image or video: pass one media_key.');
        card = { websiteUrl, headline: args.headline.trim() };
      }
      fields.text = args.text;
      fields.nullcast = 'true';
      return { op, fields, targeting: [], mediaKeys, card, asUserId: optionalUserId(args.as_user_id) };
    }
    default:
      throw new MetaToolkitRefusal(`${op} is not part of the X Ads toolkit surface.`);
  }
}

const PATH: Record<'funding_instrument' | 'campaign' | 'line_item', string> = {
  funding_instrument: 'funding_instruments', campaign: 'campaigns', line_item: 'line_items',
};
/** Fields the preview token binds to (spend counters are left out: they move on their own). */
const STABLE: Record<'funding_instrument' | 'campaign' | 'line_item', string[]> = {
  funding_instrument: ['id', 'entity_status', 'currency', 'able_to_fund', 'deleted'],
  campaign: ['id', 'name', 'entity_status', 'funding_instrument_id', 'budget_optimization', 'daily_budget_amount_local_micro', 'total_budget_amount_local_micro', 'deleted'],
  line_item: [
    'id', 'name', 'entity_status', 'campaign_id', 'objective', 'bid_amount_local_micro', 'bid_strategy',
    'daily_budget_amount_local_micro', 'total_budget_amount_local_micro', 'deleted',
  ],
};
const pick = (row: any, keys: string[]) => Object.fromEntries(keys.map((k) => [k, row?.[k]]));

/** A funding instrument that can pay for delivery: live, not cancelled, and not flagged unable to fund. */
const fundingUsable = (fi: any) => !fi?.deleted && fi?.entity_status === 'ACTIVE' && fi?.able_to_fund !== false;
const NO_FUNDING =
  'has no usable payment method, so X would not deliver anything. Add a payment method at ads.x.com (Billing) first, then retry. Nothing was sent.';

/**
 * Only a definite 4xx proves X did not apply a write. No response, a 5xx, a 408, or a 2xx whose body could not be
 * read (not JSON, cut off) all leave it possibly applied, and a retry would duplicate it (ENG-3514).
 */
const outcomeUnknown = (error: unknown) => !(error instanceof XAdsApiError && error.status >= 400 && error.status < 500 && error.status !== 408);

/** What the bytes actually are (magic numbers), so a renamed or mislabelled file is caught before X sees it. */
export function sniffXMedia(b: Buffer): { mime: string; category: XMediaCategory } | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', category: 'tweet_image' };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', category: 'tweet_image' };
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString('latin1'))) return { mime: 'image/gif', category: 'tweet_gif' };
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return { mime: 'image/webp', category: 'tweet_image' };
  if (b.length >= 12 && b.subarray(4, 8).toString('latin1') === 'ftyp') {
    return { mime: b.subarray(8, 12).toString('latin1') === 'qt  ' ? 'video/quicktime' : 'video/mp4', category: 'amplify_video' };
  }
  return null;
}

const mb = (bytes: number) => `${Math.round(bytes / 1048576)} MB`;
/** X echoes &, < and > HTML-escaped and appends t.co links for media/cards; compare the words. */
const postText = (s: unknown) => String(s ?? '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim();

export async function executeXAdsWrite(
  userId: string,
  rawArgs: any,
  session: XAdsSession,
  currency: string,
  deps: XAdsWriteDeps = defaultXAdsWriteDeps,
) {
  const { confirm, preview_token: previewToken, account_id: _ignored, ...args } = rawArgs ?? {};
  const v = validateXAdsWriteShape(args, currency, xAdsMediaEnabledForUser(userId));
  // ENG-3967: a line item without a start is sent with the current time as its start.
  if (v.op === 'LINE_ITEM CREATE' && !v.fields.start_time && v.fields.end_time && Date.parse(String(v.fields.end_time)) <= deps.now()) {
    throw new MetaToolkitRefusal('end_time must be after start_time.');
  }
  const acct = encodeURIComponent(session.accountId);
  const call = <T = any>(opts: Omit<XAdsRequestOptions, 'credentials' | 'fetchImpl'>) =>
    deps.request<T>({ ...opts, credentials: session.credentials, fetchImpl: session.fetchImpl });

  try {
    await deps.assertReady(userId);
  } catch (error) {
    if (error instanceof ZomaNotReadyError) throw new MetaToolkitRefusal(error.message);
    throw error;
  }

  const read = async (kind: 'funding_instrument' | 'campaign' | 'line_item', id: string) => {
    try {
      const row = xAdsObject(await call({ path: `/accounts/${acct}/${PATH[kind]}/${encodeURIComponent(id)}` }));
      return row.deleted ? null : row;
    } catch (error) {
      if (error instanceof XAdsApiError && error.status === 404) return null;
      throw error;
    }
  };
  const mustRead = async (kind: 'funding_instrument' | 'campaign' | 'line_item', id: string) => {
    const row = await read(kind, id);
    if (!row) throw new MetaToolkitRefusal(`${kind.replace('_', ' ')} ${id} was not found on X Ads account ${session.accountId}. Nothing was sent.`);
    return row;
  };
  const money = (micros: unknown) => (typeof micros === 'number' ? `${formatMicros(micros, currency)} (= ${micros} micros)` : 'not set');
  /** A media library entry, or null when this account's library does not have it. */
  const readMedia = async (key: string) => {
    try {
      const row = xAdsObject(await call({ path: `/accounts/${acct}/media_library/${encodeURIComponent(key)}` }));
      return row.deleted ? null : row;
    } catch (error) {
      if (error instanceof XAdsApiError && error.status === 404) return null;
      throw error;
    }
  };

  /** The X user that owns uploaded media and posts the ad: a FULL promotable user of this account. */
  const promotableOwner = async (requested?: string): Promise<string> => {
    const users = (await deps.listAll({ credentials: session.credentials, fetchImpl: session.fetchImpl, path: `/accounts/${acct}/promotable_users` }))
      .filter((u) => !u.deleted && u.promotable_user_type === 'FULL' && u.user_id !== undefined);
    if (requested) {
      if (users.some((u) => String(u.user_id) === requested)) return requested;
      throw new MetaToolkitRefusal(`as_user_id ${requested} is not a full promotable user of X Ads account ${session.accountId}`
        + `${users.length ? ` (full promotable users: ${users.map((u) => u.user_id).join(', ')})` : ''}. Nothing was sent.`);
    }
    if (!users.length) throw new MetaToolkitRefusal(`X Ads account ${session.accountId} has no full promotable user to post as. Nothing was sent.`);
    return String(users[0].user_id);
  };

  if (v.op === 'MEDIA UPLOAD') return uploadXMedia(userId, v.media!, v.asUserId, session, acct, deps, call, readMedia, promotableOwner);

  // State the preview describes (and the token is bound to).
  const lines: string[] = ['PREVIEW — nothing has changed yet.'];
  let state: Record<string, unknown> = {};
  let activateBudgetMicros: unknown;
  if (v.op === 'CAMPAIGN CREATE') {
    const instruments = await deps.listAll({ credentials: session.credentials, fetchImpl: session.fetchImpl, path: `/accounts/${acct}/funding_instruments` });
    const usable = instruments.filter(fundingUsable);
    if (!usable.length) throw new MetaToolkitRefusal(`X Ads account ${session.accountId} ${NO_FUNDING}`);
    const fi = usable.find((f) => String(f.id) === v.parent!.id);
    if (!fi) {
      const known = instruments.some((f) => String(f.id) === v.parent!.id && !f.deleted);
      throw new MetaToolkitRefusal(
        `Funding instrument ${v.parent!.id} ${known ? 'is not usable (inactive or unable to fund)' : `was not found on X Ads account ${session.accountId}`}. `
        + `Usable funding instruments: ${usable.map((f) => f.id).join(', ')}. Nothing was sent.`,
      );
    }
    if (fi.currency && fi.currency !== currency) {
      throw new MetaToolkitRefusal(`Funding instrument ${fi.id} is in ${fi.currency}, but this account is ${currency}. Nothing was sent.`);
    }
    state = { parent: pick(fi, STABLE.funding_instrument) };
    lines.push(`Create campaign "${v.fields.name}" on funding instrument ${fi.id}${fi.description ? ` (${fi.description})` : ''}.`);
    lines.push('Budget: set per line item (budget_optimization=LINE_ITEM); the campaign itself has no budget. Add line items with a daily_budget next.');
    // Only what is sent: a campaign gets no default start or end (a line item does).
    const schedule = [v.fields.start_time && `starts ${v.fields.start_time}`, v.fields.end_time && `ends ${v.fields.end_time}`].filter(Boolean);
    if (schedule.length) lines.push(`Schedule: ${schedule.join(', ')}.`);
    lines.push('It is created PAUSED: nothing delivers or spends until you approve a separate ACTIVATE.');
  } else if (v.op === 'LINE_ITEM CREATE') {
    const campaign = await mustRead('campaign', v.parent!.id);
    state = { parent: pick(campaign, STABLE.campaign) };
    lines.push(`Create line item "${v.fields.name}" in campaign "${campaign.name}" (campaign is ${campaign.entity_status}).`);
    lines.push(`Daily budget: ${money(v.fields.daily_budget_amount_local_micro)}/day.${v.fields.total_budget_amount_local_micro !== undefined ? ` Total budget: ${money(v.fields.total_budget_amount_local_micro)}.` : ''}`);
    lines.push(`Schedule: ${v.fields.start_time ? `starts ${v.fields.start_time}` : 'starts when created'}, ${v.fields.end_time ? `ends ${v.fields.end_time}` : `ends ${X_ADS_LINE_ITEM_DEFAULT_DAYS} days after start (pass end_time to change)`}.`);
    lines.push(`Objective ${v.fields.objective}, placements ${v.fields.placements}, bid ${v.fields.bid_strategy === 'AUTO' ? 'automatic' : `max ${money(v.fields.bid_amount_local_micro)}`}.`);
    if (v.targeting.length) {
      const by = (t: string) => v.targeting.filter((c) => c.targeting_type === t).map((c) => c.targeting_value);
      const parts = [
        by('LOCATION').length ? `locations ${by('LOCATION').join(', ')}` : '',
        by('BROAD_KEYWORD').length ? `keywords ${by('BROAD_KEYWORD').map((k) => `"${k}"`).join(', ')}` : '',
        by('SIMILAR_TO_FOLLOWERS_OF_USER').length ? `followers-lookalike of user ids ${by('SIMILAR_TO_FOLLOWERS_OF_USER').join(', ')}` : '',
      ].filter(Boolean);
      lines.push(`Targeting: ${parts.join('; ')}.`);
    } else {
      lines.push('Targeting: none (X default audience).');
    }
    lines.push('It is created PAUSED: nothing delivers or spends until you approve a separate ACTIVATE.');
  } else if (v.op === 'PROMOTED_TWEET CREATE') {
    const lineItem = await mustRead('line_item', v.parent!.id);
    state = { parent: pick(lineItem, STABLE.line_item) };
    lines.push(`Promote post(s) ${v.tweetIds!.join(', ')} on line item "${lineItem.name}" (line item is ${lineItem.entity_status}).`);
    if (lineItem.entity_status === 'ACTIVE') {
      // Promoting onto a live line item makes an ad live, exactly like ACTIVATE: same paywall, preview included.
      await (deps.assertPublishAllowed ?? defaultAssertPublishAllowed)(userId);
      lines.push('This line item is ACTIVE, so these posts can start delivering (and spending) as soon as X approves them.');
    }
  } else if (v.op === 'AD_POST CREATE') {
    const owner = { user_id: await promotableOwner(v.asUserId) };
    const media = [];
    for (const key of v.mediaKeys!) {
      const row = await readMedia(key);
      if (!row) throw new MetaToolkitRefusal(`media_key ${key} is not in this X Ads account's media library. Upload it with MEDIA UPLOAD first. Nothing was sent.`);
      if (/FAIL/i.test(String(row.media_status ?? ''))) throw new MetaToolkitRefusal(`media_key ${key} failed processing on X (${row.media_status}); upload the file again. Nothing was sent.`);
      media.push(row);
    }
    if (media.length > 1 && media.some((m) => m.media_type !== 'IMAGE')) {
      throw new MetaToolkitRefusal('A post carries up to 4 images, or exactly one video or GIF. Nothing was sent.');
    }
    if (v.card && media[0].media_type !== 'VIDEO') await assertCardImage(media[0], deps);
    state = { as_user_id: String(owner.user_id), media: media.map((m) => pick(m, ['media_key', 'media_type'])) };
    lines.push(`Create a promoted-only (nullcast) post as X user ${owner.user_id}: "${v.fields.text}".`);
    lines.push(`Media: ${media.map((m) => `${m.media_key} (${m.media_type ?? 'media'}${m.name ? `, "${m.name}"` : ''})`).join(', ')}.`);
    if (v.card) lines.push(`Website card: headline "${v.card.headline}" linking to ${v.card.websiteUrl}.`);
    lines.push('A promoted-only post does not appear on the profile or in followers\' timelines and spends nothing. It delivers only after PROMOTED_TWEET CREATE puts it on a line item that is ACTIVE.');
  } else {
    const kind = v.target!.kind;
    const prior = await mustRead(kind, v.target!.id);
    state = { prior: pick(prior, STABLE[kind]) };
    const noun = kind === 'campaign' ? 'campaign' : 'line item';
    if (v.fields.entity_status) {
      lines.push(`${v.fields.entity_status === 'ACTIVE' ? 'Activate' : 'Pause'} ${noun} "${prior.name}": ${prior.entity_status} → ${v.fields.entity_status}.`);
      if (v.fields.entity_status === 'ACTIVE') {
        if (kind === 'campaign') {
          if (typeof prior.daily_budget_amount_local_micro === 'number') {
            // Legacy campaign-budget campaign: its own budget caps the whole campaign.
            activateBudgetMicros = prior.daily_budget_amount_local_micro;
            lines.push(`It will start delivering and can spend up to ${money(prior.daily_budget_amount_local_micro)}/day (campaign budget).`);
          } else {
            const items = (await deps.listAll({
              credentials: session.credentials, fetchImpl: session.fetchImpl, path: `/accounts/${acct}/line_items`, query: { campaign_ids: prior.id },
            })).filter((li) => !li.deleted);
            state = { ...state, line_items: items.map((li) => pick(li, STABLE.line_item)) };
            const sum = items.reduce((total, li) => total + (typeof li.daily_budget_amount_local_micro === 'number' ? li.daily_budget_amount_local_micro : 0), 0);
            // ENG-3605: X spends a running line item without a daily budget from its total budget, so the daily spend is
            // unknown, not 0. Left undefined, the spend limit below refuses it, as it does for that line item's own ACTIVATE.
            const unbounded = items.some((li) => li.entity_status === 'ACTIVE' && typeof li.daily_budget_amount_local_micro !== 'number');
            activateBudgetMicros = unbounded ? undefined : sum;
            const active = items.filter((li) => li.entity_status === 'ACTIVE').length;
            lines.push(items.length
              ? `It will start delivering and can spend up to ${money(sum)}/day: the sum of its ${items.length} line item daily budget(s) (${active} ACTIVE now; paused ones spend only after their own ACTIVATE).`
              : 'It has no line items yet, so nothing delivers until a line item (with its own daily budget) is created and activated.');
          }
        } else {
          const campaign = await mustRead('campaign', prior.campaign_id);
          state = { ...state, campaign: pick(campaign, STABLE.campaign) };
          const own = prior.daily_budget_amount_local_micro;
          activateBudgetMicros = typeof own === 'number' ? own : campaign.daily_budget_amount_local_micro;
          lines.push(typeof own === 'number'
            ? `It can spend up to ${money(own)}/day (its daily budget).`
            : `It has no daily budget of its own; campaign "${campaign.name}" caps it at ${money(campaign.daily_budget_amount_local_micro)}/day.`);
          lines.push(`It delivers only while campaign "${campaign.name}" is ACTIVE (now ${campaign.entity_status}).`);
        }
      }
    } else {
      if (kind === 'campaign' && (v.fields.daily_budget_amount_local_micro !== undefined || v.fields.total_budget_amount_local_micro !== undefined)
        && typeof prior.daily_budget_amount_local_micro !== 'number' && typeof prior.total_budget_amount_local_micro !== 'number') {
        throw new MetaToolkitRefusal(
          `Campaign "${prior.name}" has no campaign budget (budget_optimization=${prior.budget_optimization ?? 'LINE_ITEM'}): its budget lives on its line items. `
          + 'Change daily_budget/total_budget with LINE_ITEM UPDATE on each line item instead. Nothing was sent.',
        );
      }
      if (v.fields.name !== undefined) lines.push(`Rename ${noun} "${prior.name}" → "${v.fields.name}".`);
      if (v.fields.daily_budget_amount_local_micro !== undefined) lines.push(`Daily budget: ${money(prior.daily_budget_amount_local_micro)} → ${money(v.fields.daily_budget_amount_local_micro)}.`);
      if (v.fields.total_budget_amount_local_micro !== undefined) lines.push(`Total budget: ${money(prior.total_budget_amount_local_micro)} → ${money(v.fields.total_budget_amount_local_micro)}.`);
      if (v.fields.bid_amount_local_micro !== undefined) lines.push(`Max bid: ${money(prior.bid_amount_local_micro)} → ${money(v.fields.bid_amount_local_micro)}.`);
      lines.push(`Status stays ${prior.entity_status}.`);
    }
  }

  // Spend ceiling (micros): daily budgets set here, and activating at the current daily budget.
  const policy = deps.spendCeilingPolicy();
  if (policy && v.fields.daily_budget_amount_local_micro !== undefined) {
    const prior = (state.prior as any)?.daily_budget_amount_local_micro;
    const verdict = evaluateMetaSpendCeiling(policy, { field: 'daily_budget', proposed: v.fields.daily_budget_amount_local_micro, prior });
    if (!verdict.allowed) throw new MetaToolkitRefusal(spendCeilingRefusalMessage(verdict, policy, v.fields.daily_budget_amount_local_micro, prior, currency));
  }
  if (policy && v.target && v.fields.total_budget_amount_local_micro !== undefined && v.fields.daily_budget_amount_local_micro === undefined) {
    // ENG-3612: without a daily budget the total is all that limits the spend, so raising it gets the same
    // change limit as a daily budget. A line item's campaign can hold the daily budget (older campaigns).
    const prior = state.prior as any;
    let capped = typeof prior.daily_budget_amount_local_micro === 'number';
    if (!capped && v.target.kind === 'line_item') {
      const campaign = await mustRead('campaign', prior.campaign_id);
      state = { ...state, campaign: pick(campaign, STABLE.campaign) };
      capped = typeof campaign.daily_budget_amount_local_micro === 'number';
    }
    if (!capped) {
      const proposed = v.fields.total_budget_amount_local_micro;
      const before = prior.total_budget_amount_local_micro;
      const verdict = evaluateMetaSpendCeiling(policy, { field: 'lifetime_budget', proposed, prior: before });
      if (!verdict.allowed) throw new MetaToolkitRefusal(spendCeilingRefusalMessage(verdict, policy, proposed, before, currency, 'total_budget'));
    }
  }
  if (policy && v.fields.entity_status === 'ACTIVE') {
    const verdict = evaluateMetaSpendCeiling(policy, { field: 'daily_budget', proposed: activateBudgetMicros });
    if (!verdict.allowed) throw new MetaToolkitRefusal(`Activating would start spend at its daily budget. ${spendCeilingRefusalMessage(verdict, policy, activateBudgetMicros, undefined, currency)}`);
  }

  const fingerprint = previewFingerprint({
    platform: 'x_ads', userId, accountId: session.accountId, op: v.op, fields: v.fields, targeting: v.targeting, state, currency,
    ...(v.mediaKeys ? { mediaKeys: v.mediaKeys, card: v.card ?? null } : {}),
  });
  const now = deps.now();
  const secret = deps.secret();
  if (confirm !== true) {
    // Shadow mode (ENG-3265): no standing authorization is passed; classification is telemetry only.
    try {
      for (const change of xWriteToCampaignChanges(userId, session.accountId, v, (state as any).prior)) {
        // Per-change isolation: one failing classification must not suppress telemetry for the rest.
        try {
          const pending = (deps.shadowClassify ?? defaultXShadowClassify)(change, classifyCampaignChange(change, null));
          if (pending) pending.catch(() => undefined);
        } catch {
          /* telemetry must never break a preview */
        }
      }
    } catch {
      /* telemetry must never break a preview */
    }
    // A proven cut needs no browser approval on Databricks (zomaSpendDirection); a classification failure means it can raise spend.
    let cannotRise = false;
    try {
      // ENG-3814: a post on a PAUSED line item spends nothing until a separate ACTIVATE. The token is bound to that status.
      cannotRise = v.op === 'PROMOTED_TWEET CREATE'
        ? (state as any).parent?.entity_status === 'PAUSED'
        : spendCannotRise(xWriteToCampaignChanges(userId, session.accountId, v, (state as any).prior), Object.keys(args));
    } catch {
      cannotRise = false;
    }
    return previewResponse({ secret, userId, now, fingerprint, preview: lines.join('\n'), spendCannotRise: cannotRise });
  }
  if (!previewTokenMatches(previewToken, secret, userId, fingerprint, now)) {
    throw new MetaToolkitRefusal('preview_token is missing, expired, or does not match these arguments (or the object changed since the preview). Get a fresh PREVIEW. Nothing was sent.');
  }
  if (!(await consumeToken(deps.consumedTokens, previewToken, now))) {
    throw new MetaToolkitRefusal('This preview_token was already used. Get a fresh PREVIEW. Nothing was sent.');
  }

  // Apply once.
  let createdId: string | undefined;
  let cardUri: string | undefined;
  let postAttempted = false;
  try {
    if (v.op === 'CAMPAIGN CREATE') {
      createdId = (await call({ method: 'POST', path: `/accounts/${acct}/campaigns`, query: v.fields }))?.data?.id;
    } else if (v.op === 'LINE_ITEM CREATE') {
      // X requires both start_time and end_time on line items. Defaults (outside the preview
      // fingerprint): start now, end X_ADS_LINE_ITEM_DEFAULT_DAYS later.
      const liStartIso = String(v.fields.start_time ?? toXTime(now));
      const liEndIso = String(v.fields.end_time ?? toXTime(Date.parse(liStartIso) + X_ADS_LINE_ITEM_DEFAULT_DAYS * 86400000));
      const liQuery = { ...v.fields, start_time: liStartIso, end_time: liEndIso };
      createdId = (await call({ method: 'POST', path: `/accounts/${acct}/line_items`, query: liQuery }))?.data?.id;
    } else if (v.op === 'PROMOTED_TWEET CREATE') {
      await call({ method: 'POST', path: `/accounts/${acct}/promoted_tweets`, query: v.fields });
    } else if (v.op === 'AD_POST CREATE') {
      const query: Record<string, unknown> = { text: v.fields.text, nullcast: true, as_user_id: state.as_user_id };
      if (v.card) {
        // The website card carries the one media; the post carries the card.
        cardUri = (await call({
          method: 'POST',
          path: `/accounts/${acct}/cards`,
          json: {
            name: v.card.headline,
            components: [
              { type: 'MEDIA', media_key: v.mediaKeys![0] },
              { type: 'DETAILS', title: v.card.headline, destination: { type: 'WEBSITE', url: v.card.websiteUrl } },
            ],
          },
        }))?.data?.card_uri;
        if (!cardUri) throw new XAdsApiError('X created no card_uri for the website card.', 502);
        query.card_uri = cardUri;
      } else {
        query.media_keys = v.mediaKeys!.join(',');
      }
      postAttempted = true;
      const post = (await call({ method: 'POST', path: `/accounts/${acct}/tweet`, query }))?.data;
      createdId = post?.id_str ?? (post?.id !== undefined ? String(post.id) : undefined);
    } else {
      await call({ method: 'PUT', path: `/accounts/${acct}/${PATH[v.target!.kind]}/${encodeURIComponent(v.target!.id)}`, query: v.fields });
    }
  } catch (error) {
    // X did not accept the login, so nothing was changed: the gateway decides whether a reconnect is needed.
    if (error instanceof XAdsApiError && error.status === 401 && !cardUri) throw error;
    if (v.op === 'AD_POST CREATE' && !postAttempted) {
      // The website card failed before the post was sent: no post exists, whatever X answered.
      throw new MetaToolkitRefusal(`${outcomeUnknown(error) ? 'X did not give a definite answer creating the website card' : 'X rejected the website card'} `
        + `(${(error as Error).message}), so the post was not sent and no post was created. Nothing can show or spend `
        + `(if X did make the card, it is unused and shows nowhere). Get a fresh PREVIEW to try again.`, xAdsFailureReason(error));
    }
    if (outcomeUnknown(error)) {
      return {
        success: false,
        verification: 'UNCONFIRMED' as WriteVerification,
        message: v.op === 'AD_POST CREATE'
          ? `X did not give a definite answer creating the post (${(error as Error).message}), so it may or may not exist. ${AD_POST_UNKNOWN_GUIDANCE}`
          : `X did not give a definite answer (${(error as Error).message}). The change may have applied: re-read with x_ads_read before retrying so nothing is duplicated.`,
        // An explicit next step, so zomaNextStep's generic PREVIEW / "retry once" text is never appended.
        ...(v.op === 'AD_POST CREATE' ? { next_step: AD_POST_UNKNOWN_NEXT } : {}),
        ...xAdsFailureReason(error),
      };
    }
    if (cardUri) {
      throw new MetaToolkitRefusal(`X rejected the post, so no post was created: ${(error as Error).message}. `
        + `An unused website card (${cardUri}) was created; it shows nowhere and spends nothing.`, { ...xAdsFailureReason(error), partial: true });
    }
    throw new MetaToolkitRefusal(`X rejected the change, so nothing was changed: ${(error as Error).message}`, xAdsFailureReason(error));
  }

  // Targeting for a new line item, in batches X accepts; a failure stops there and leaves a PAUSED line item without the rest.
  let targetingError: string | undefined;
  let targetingRejected = false;
  let targetingCutShort = false;
  if (v.op === 'LINE_ITEM CREATE' && createdId && v.targeting.length) {
    let sent = 0;
    try {
      for (; sent < v.targeting.length; sent += X_TARGETING_BATCH_MAX) {
        await call({
          method: 'POST',
          path: `/batch/accounts/${acct}/targeting_criteria`,
          json: v.targeting.slice(sent, sent + X_TARGETING_BATCH_MAX)
            .map((c) => ({ operation_type: 'Create', params: { line_item_id: createdId, operator_type: 'EQ', ...c } })),
        });
      }
    } catch (error) {
      targetingError = (error as Error).message;
      targetingRejected = !outcomeUnknown(error) && sent === 0;
      targetingCutShort = !outcomeUnknown(error) && sent > 0;
    }
  }

  // Independent read-back.
  const result: Record<string, unknown> = { success: false, op: v.op };
  // Set before the read-back, which can fail: X already refused the targeting.
  if (targetingRejected) result.targeting_error = `The line item was created PAUSED but its targeting was not set: ${targetingError}`;
  // An earlier batch is set, so only X's own reason is given; the read-back lists what is missing.
  if (targetingCutShort) result.targeting_error = targetingError;
  let verification: WriteVerification = 'UNCONFIRMED';
  try {
    if (v.op === 'PROMOTED_TWEET CREATE') {
      const rows = await deps.listAll({ credentials: session.credentials, fetchImpl: session.fetchImpl, path: `/accounts/${acct}/promoted_tweets`, query: { line_item_ids: v.parent!.id } });
      const live = new Set(rows.filter((r) => !r.deleted).map((r) => String(r.tweet_id)));
      const missing = v.tweetIds!.filter((t) => !live.has(t));
      verification = missing.length ? 'MISMATCH' : 'CONFIRMED';
      result.promoted_tweet_ids = rows.filter((r) => v.tweetIds!.includes(String(r.tweet_id))).map((r) => r.id);
      if (missing.length) result.missing_tweet_ids = missing;
    } else if (v.op === 'AD_POST CREATE') {
      result.id = createdId;
      result.post_id = createdId;
      if (cardUri) result.card_uri = cardUri;
      if (createdId) {
        const rows = xAdsRows(await call({
          path: `/accounts/${acct}/tweets`, query: { tweet_type: 'PUBLISHED', timeline_type: 'NULLCAST', tweet_ids: createdId },
        }));
        const row = rows.find((r: any) => String(r?.id_str ?? r?.id) === createdId);
        const textOk = row && postText(row.full_text ?? row.text) === postText(v.fields.text);
        // A website card must show on the post: a row without card_uri is unconfirmed, not a match.
        const cardMissing = !!cardUri && !!row && (row.card_uri === undefined || row.card_uri === null);
        const cardOk = !cardUri || !row || cardMissing || row.card_uri === cardUri;
        verification = row && textOk && cardOk && !cardMissing ? 'CONFIRMED' : cardMissing && textOk ? 'UNCONFIRMED' : 'MISMATCH';
        if (cardMissing) result.note = 'X did not show the website card on the post, so the post could not be fully confirmed. x_ads_read cannot read posts: check this post (and its card) at ads.x.com (Creatives → Posts) before promoting it.';
        if (row && !textOk) result.mismatched_fields = ['text'];
        if (row && !cardOk) result.mismatched_fields = [...((result.mismatched_fields as string[]) ?? []), 'card_uri'];
      }
      if (verification === 'CONFIRMED') {
        result.next_step = `To run it as an ad: x_ads_write entity_type PROMOTED_TWEET, action CREATE, line_item_id, tweet_ids ["${createdId}"] `
          + '(on a PAUSED line item nothing spends until its own ACTIVATE).';
      }
    } else {
      const kind = v.target?.kind ?? (v.op === 'CAMPAIGN CREATE' ? 'campaign' : 'line_item');
      const id = v.target?.id ?? createdId;
      result.id = id;
      const row = id ? await read(kind, id) : null;
      if (row) {
        const expected = { ...v.fields };
        delete expected.placements; // X echoes placements as an array
        const same = (k: string, want: unknown) => (k.endsWith('_time') ? Date.parse(String(row[k])) === Date.parse(String(want)) : String(row[k]) === String(want));
        const diff = Object.entries(expected).filter(([k, want]) => !same(k, want)).map(([k]) => k);
        verification = diff.length ? 'MISMATCH' : 'CONFIRMED';
        if (diff.length) result.mismatched_fields = diff;
        result.entity_status = row.entity_status;
      } else {
        verification = 'MISMATCH';
      }
      if (v.op === 'LINE_ITEM CREATE' && v.targeting.length && id) {
        if (targetingRejected) {
          verification = 'MISMATCH';
        } else {
          const criteria = await deps.listAll({ credentials: session.credentials, fetchImpl: session.fetchImpl, path: `/accounts/${acct}/targeting_criteria`, query: { line_item_ids: id, count: 1000 } });
          const have = new Set(criteria.filter((c) => !c.deleted).map((c) => `${c.targeting_type}:${String(c.targeting_value).toLowerCase()}`));
          const missing = v.targeting.filter((c) => !have.has(`${c.targeting_type}:${c.targeting_value.toLowerCase()}`));
          if (missing.length) {
            verification = 'MISMATCH';
            result.missing_targeting = missing;
            if (targetingError) result.targeting_error ??= `The line item was created PAUSED but X did not give a definite answer setting its targeting: ${targetingError}`;
          }
        }
      }
    }
  } catch (error) {
    result.read_back_error = (error as Error).message;
    verification = 'UNCONFIRMED';
  }
  result.verification = verification;
  result.success = verification === 'CONFIRMED';
  result.message = verification === 'CONFIRMED'
    ? `${v.op} applied and verified on X.`
    : v.op === 'AD_POST CREATE'
      ? (createdId
        ? `X created post ${createdId}, but its read-back did not confirm it (${verification}). Do not create it again; check the post at ads.x.com (Creatives → Posts) `
          + `and, if it is right, promote it with PROMOTED_TWEET CREATE, tweet_ids ["${createdId}"].`
        : `X answered without a post id, so the post may or may not exist (${verification}). ${AD_POST_UNKNOWN_GUIDANCE}`)
      : `${v.op} was sent to X but the read-back did not confirm it (${verification}). Re-read with x_ads_read before retrying.`;
  if (verification !== 'CONFIRMED' && v.op === 'AD_POST CREATE') {
    result.next_step = createdId
      ? `Do not create this post again: X already has it as ${createdId}. Tell the user to check it at ads.x.com (Creatives → Posts); `
        + `if it is right, promote it with x_ads_write entity_type PROMOTED_TWEET, action CREATE, tweet_ids ["${createdId}"].`
      : AD_POST_UNKNOWN_NEXT;
  }
  return result;
}

/** x_ads_read cannot list posts, so an unknown AD_POST outcome is checked on ads.x.com, not retried blind. */
const AD_POST_UNKNOWN_GUIDANCE = 'x_ads_read cannot list posts, so do not retry right away: a retry could create a second copy. '
  + 'Check the account\'s promoted-only posts at ads.x.com (Creatives → Posts) for this text. If it is there, promote that post id with PROMOTED_TWEET CREATE; '
  + 'if not, get a fresh PREVIEW and create it again. A promoted-only post shows nowhere and spends nothing until it is promoted.';

/** next_step for an AD_POST whose outcome is unknown: no automatic re-create, the user checks X first. */
const AD_POST_UNKNOWN_NEXT = 'Do not send this create again now: the post may already exist, and a second call could make a duplicate. '
  + 'Tell the user to check the promoted-only posts at ads.x.com (Creatives → Posts) for this text. If it is there, promote that post id '
  + '(x_ads_write entity_type PROMOTED_TWEET, action CREATE); only if it is not there, start a new AD_POST from a fresh preview.';

/** A website card's image must be JPG, PNG or BMP, at most 3 MB, at least 800 px wide (checked on the library file). */
async function assertCardImage(row: any, deps: XAdsWriteDeps): Promise<void> {
  const url = typeof row?.media_url === 'string' && /^https:\/\//.test(row.media_url) ? row.media_url : undefined;
  if (!url) {
    throw new MetaToolkitRefusal(`X did not return the file for image ${row?.media_key}, so it cannot be checked against the website card rules `
      + '(JPG, PNG or BMP, at most 3 MB, at least 800 px wide). Use a video, or post without website_url. Nothing was sent.');
  }
  let info: { format: string; bytes: number; width: number };
  try {
    info = await (deps.inspectImage ?? defaultInspectImage)(url);
  } catch (error) {
    throw new MetaToolkitRefusal(`Could not check image ${row.media_key} against the website card rules (${(error as Error).message}). Try again shortly. Nothing was sent.`, xAdsFailureReason(error));
  }
  const problems = [
    !X_CARD_IMAGE_FORMATS.includes(info.format) ? `it is ${info.format === 'unknown' ? 'not a JPG, PNG or BMP' : info.format.toUpperCase()}, not JPG, PNG or BMP` : '',
    info.bytes > X_CARD_IMAGE_MAX_BYTES ? `it is ${Number.isFinite(info.bytes) ? `${(info.bytes / 1048576).toFixed(1)} MB` : 'larger than 3 MB'} (max 3 MB)` : '',
    X_CARD_IMAGE_FORMATS.includes(info.format) && info.width < X_CARD_IMAGE_MIN_WIDTH ? `it is ${info.width} px wide (min ${X_CARD_IMAGE_MIN_WIDTH})` : '',
  ].filter(Boolean);
  if (problems.length) {
    throw new MetaToolkitRefusal(`Image ${row.media_key} cannot be a website card image: ${problems.join('; ')}. `
      + 'Upload a JPG or PNG at most 3 MB and at least 800 px wide, or post without website_url. Nothing was sent.');
  }
}

/** Read until `n` bytes are in hand (or the stream ends); the rest continues from the same iterator. */
async function peek(body: AsyncIterable<Uint8Array>, n: number): Promise<{ head: Buffer; rest: AsyncIterable<Uint8Array> }> {
  const it = body[Symbol.asyncIterator]();
  let head = Buffer.alloc(0);
  let done = false;
  while (head.length < n) {
    const r = await it.next();
    if (r.done) {
      done = true;
      break;
    }
    head = Buffer.concat([head, Buffer.from(r.value)]);
  }
  async function* rest(): AsyncGenerator<Uint8Array> {
    if (head.length) yield head;
    if (done) return;
    for (;;) {
      const r = await it.next();
      if (r.done) return;
      yield r.value;
    }
  }
  return { head, rest: rest() };
}

/**
 * ENG-3231 MEDIA UPLOAD: stream the file (SSRF-safe, capped, never buffered whole) → X chunked
 * upload owned by the promotable user → media library → read-back. Cannot spend; nothing is
 * posted. With media_key only, re-checks an upload that was still processing (or hit an X error
 * after the file reached X) and registers it once X has finished.
 */
async function uploadXMedia(
  userId: string,
  media: NonNullable<ValidatedXWrite['media']>,
  asUserId: string | undefined,
  session: XAdsSession,
  acct: string,
  deps: XAdsWriteDeps,
  call: <T = any>(opts: Omit<XAdsRequestOptions, 'credentials' | 'fetchImpl'>) => Promise<T>,
  readMedia: (key: string) => Promise<any>,
  promotableOwner: (requested?: string) => Promise<string>,
) {
  const op = 'MEDIA UPLOAD';
  const noun = media.type === 'VIDEO' ? 'video' : 'image';
  const nameArg = media.name ? `, name ${JSON.stringify(media.name)}` : '';
  const recheck = (key: string) => `x_ads_write entity_type MEDIA, action UPLOAD, media_type ${media.type}, media_key "${key}"${nameArg} (no media_url: do not send the file again)`;
  /** X failed after the file reached it: hand back the key and how to finish, not a bare error. */
  const resumable = (key: string, what: string, where = 'it is not in the media library yet') => ({
    success: false,
    status: 'NEEDS_RECHECK',
    op,
    media_key: key,
    message: `${what} The file reached X as media_key ${key}, but ${where}.`,
    next_step: `Wait about a minute, then re-check: ${recheck(key)}. If the re-check says X no longer has it, upload the file again with media_url.`,
  });
  /** A dead login cannot be re-checked or retried: hand the 401 to the gateway, which asks for a reconnect. */
  const throwIfLoginRevoked = async (error: unknown) => {
    if (error instanceof XAdsApiError && error.status === 401 && await deps.loginRevoked?.()) throw error;
  };
  /** The library row, or a resumable result when X errors on the read (the file is on X either way). */
  const readMediaOrResume = async (key: string): Promise<{ row: any } | { resume: ReturnType<typeof resumable> }> => {
    try {
      return { row: await readMedia(key) };
    } catch (error) {
      if (!(error instanceof XAdsApiError)) throw error;
      await throwIfLoginRevoked(error);
      return { resume: resumable(key, `X returned an error reading the media library (${error.message}).`, 'it is not yet known whether it is in the media library') };
    }
  };
  let mediaKey: string;
  let upload: { state: string; error?: string };

  if (media.key) {
    mediaKey = media.key;
    const lookup = await readMediaOrResume(mediaKey);
    if ('resume' in lookup) return lookup.resume;
    const existing = lookup.row;
    if (existing) {
      if (/FAIL/i.test(String(existing.media_status ?? ''))) {
        throw new MetaToolkitRefusal(`media_key ${mediaKey} failed processing on X (${existing.media_status}); upload the file again with media_url. Nothing was changed.`);
      }
      // Nothing changes on X, so this is not a write (no verification, not metered as one).
      return {
        success: true,
        status: 'READY',
        op,
        id: mediaKey,
        media_key: mediaKey,
        media_type: existing.media_type,
        media_status: existing.media_status,
        message: `${mediaKey} is already in the media library. Nothing was changed.`,
        next_step: `Create the ad post: x_ads_write entity_type AD_POST, action CREATE, text, media_keys ["${mediaKey}"] (optional website_url + headline for a website card).`,
      };
    }
    try {
      upload = await (deps.pollMedia ?? pollXMediaStatus)(mediaKey.split('_')[1], { credentials: session.credentials, now: deps.now }, 1);
    } catch (error) {
      await throwIfLoginRevoked(error);
      const status = error instanceof XAdsApiError ? error.status : 0;
      // A 401 is about the login, so it does not show that X lost the file.
      if (status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429) {
        throw new MetaToolkitRefusal(`X no longer has an upload for media_key ${mediaKey} (${(error as Error).message}). Upload the file again with media_url. Nothing was added to the media library.`, xAdsFailureReason(error));
      }
      return resumable(mediaKey, `X returned an error while checking this ${noun} (${(error as Error).message}).`);
    }
  } else {
    const owner = await promotableOwner(asUserId);
    const release = acquireXMediaUploadSlot();
    if (!release) {
      throw new MetaToolkitRefusal(`${X_MEDIA_MAX_CONCURRENT_UPLOADS} X media uploads are already running. Wait a minute and try again. Nothing was sent to X.`);
    }
    try {
      const kind = media.type === 'IMAGE' ? 'image' : 'video';
      const fetchUrl = await (deps.resolveMediaUrl ?? defaultResolveMediaUrl)(userId, media.url, kind);
      const cap = kind === 'image' ? X_MEDIA_MAX_GIF_BYTES : X_MEDIA_MAX_VIDEO_BYTES;
      let stream: XMediaStream;
      try {
        stream = await (deps.openMedia ?? defaultOpenMedia)(fetchUrl, cap);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'unknown error';
        if (/too large/i.test(message)) throw new MetaToolkitRefusal(`That ${kind} is larger than ${mb(cap)}, the most X Ads uploads here accept. Nothing was sent to X.`);
        throw new MetaToolkitRefusal(`Could not download that ${kind} (${message}). Check the URL, or upload the file with zoma_prepare_upload. Nothing was sent to X.`);
      }
      try {
        let head: Buffer;
        let rest: AsyncIterable<Uint8Array>;
        try {
          ({ head, rest } = await peek(stream.body, 12));
        } catch (error) {
          throw new MetaToolkitRefusal(`Could not download that ${kind} (${(error as Error).message}). Nothing was sent to X.`);
        }
        const sniffed = sniffXMedia(head);
        if (!sniffed || (kind === 'image') !== (sniffed.category !== 'amplify_video')) {
          throw new MetaToolkitRefusal(`That file is not ${kind === 'image' ? 'a JPG, PNG, GIF or WebP image' : 'an MP4 or MOV video'}. Nothing was sent to X.`);
        }
        const limit = sniffed.category === 'tweet_image' ? X_MEDIA_MAX_IMAGE_BYTES : sniffed.category === 'tweet_gif' ? X_MEDIA_MAX_GIF_BYTES : X_MEDIA_MAX_VIDEO_BYTES;
        const tooBig = (bytes: number) => new MetaToolkitRefusal(`That ${kind} is ${mb(bytes)}; X accepts at most ${mb(limit)} for this file type. Nothing was sent to X.`);
        let source: XMediaSource;
        if (stream.contentLength !== undefined) {
          if (stream.contentLength > limit) throw tooBig(stream.contentLength);
          source = { totalBytes: stream.contentLength, chunks: rest };
        } else if (kind === 'image') {
          // No declared size: an image is small enough to read first (X needs the size up front).
          const parts: Buffer[] = [];
          let total = 0;
          try {
            for await (const chunk of rest) {
              total += chunk.byteLength;
              if (total > limit) throw tooBig(total);
              parts.push(Buffer.from(chunk));
            }
          } catch (error) {
            if (error instanceof MetaToolkitRefusal) throw error;
            throw new MetaToolkitRefusal(`Could not download that image (${(error as Error).message}). Nothing was sent to X.`);
          }
          source = { totalBytes: total, chunks: [Buffer.concat(parts)] };
        } else {
          throw new MetaToolkitRefusal('That video\'s server did not say how big the file is, and X needs the size before the upload starts. '
            + 'Upload the file with zoma_prepare_upload and pass its file_url instead. Nothing was sent to X.');
        }
        try {
          const done = await (deps.uploadMedia ?? xUploadMedia)(source, sniffed.mime, sniffed.category, {
            credentials: session.credentials, now: deps.now, additionalOwners: [owner],
          });
          mediaKey = done.mediaKey;
          upload = done;
        } catch (error) {
          await throwIfLoginRevoked(error);
          if (error instanceof XMediaUploadError && error.mediaKey && (error.stage === 'status' || (error.stage === 'finalize' && outcomeUnknown(error)))) {
            return resumable(error.mediaKey, error.stage === 'status'
              ? `The upload finished, but X returned an error while processing the ${noun} (${error.message}).`
              : `X did not give a definite answer finishing the upload (${error.message}).`);
          }
          throw new MetaToolkitRefusal(`The upload did not complete (${(error as Error).message}). Nothing was added to the media library; try again.`, xAdsFailureReason(error));
        }
      } finally {
        stream.close();
      }
    } finally {
      release();
    }
  }

  if (upload.state === 'failed') {
    throw new MetaToolkitRefusal(`X could not process this media (${upload.error ?? 'processing failed'}). Try another file. Nothing was added to the media library.`);
  }
  if (upload.state !== 'succeeded') {
    return {
      success: false,
      status: 'PROCESSING',
      op,
      media_key: mediaKey,
      message: `X is still processing this ${noun}. It is not in the media library yet.`,
      next_step: `Wait about a minute, then re-check: ${recheck(mediaKey)}.`,
    };
  }

  // Register once: a key that is already in the library is not posted again.
  const registered = await readMediaOrResume(mediaKey);
  if ('resume' in registered) return registered.resume;
  if (!registered.row) {
    try {
      await call({ method: 'POST', path: `/accounts/${acct}/media_library`, query: { media_key: mediaKey, ...(media.name ? { name: media.name } : {}) } });
    } catch (error) {
      await throwIfLoginRevoked(error);
      if (outcomeUnknown(error)) {
        return {
          success: false, op, id: mediaKey, media_key: mediaKey, verification: 'UNCONFIRMED' as WriteVerification,
          message: `X did not give a definite answer adding ${mediaKey} to the media library (${(error as Error).message}); it may already be there.`,
          next_step: `Re-check (it never adds the file twice): ${recheck(mediaKey)}.`,
          ...xAdsFailureReason(error),
        };
      }
      throw new MetaToolkitRefusal(`X processed the ${noun} as media_key ${mediaKey} but would not add it to the account media library: ${(error as Error).message}. `
        + `Nothing needs uploading again; re-check later with ${recheck(mediaKey)}.`, { ...xAdsFailureReason(error), partial: true });
    }
  }

  let verification: WriteVerification;
  let row: any = null;
  try {
    row = await readMedia(mediaKey);
    verification = row && String(row.media_key) === mediaKey ? 'CONFIRMED' : 'MISMATCH';
  } catch (error) {
    await throwIfLoginRevoked(error);
    verification = 'UNCONFIRMED';
  }
  return {
    success: verification === 'CONFIRMED',
    op,
    id: mediaKey,
    media_key: mediaKey,
    media_type: row?.media_type,
    media_status: row?.media_status,
    verification,
    message: verification === 'CONFIRMED'
      ? `Uploaded to X and added to the media library as ${mediaKey}. Nothing was posted and nothing spends.`
      : `The media was uploaded but the media library read-back did not confirm it (${verification}).`,
    next_step: verification === 'CONFIRMED'
      ? `Create the ad post: x_ads_write entity_type AD_POST, action CREATE, text, media_keys ["${mediaKey}"] (optional website_url + headline for a website card).`
      : `Re-check: ${recheck(mediaKey)}.`,
  };
}
