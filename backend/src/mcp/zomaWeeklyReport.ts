/**
 * ENG-3133 — the weekly Zoma ad-performance email.
 *
 * Once a week, every Zoma user who used Zoma in the last 7 days gets a short summary: how their
 * connected Meta and Google Ads accounts did over those 7 days, and the changes Zoma made for them.
 * It keeps users in the loop during the trial and after it. Dark until ZOMA_WEEKLY_REPORT_ENABLED=true.
 *
 * Who gets it: a Zoma user who is not an internal/test/admin account or a "pal" lead, who has not
 * unsubscribed, and who made at least one successful Zoma call in the last 7 days. Nobody else.
 * The email always says something true about each connected ad account (numbers, "no delivery", or
 * "could not read it"), or that no ad account is connected yet.
 *
 * Exactly once per user per ISO week, across instances: a conditional write claims (user, ISO week)
 * BEFORE the send, so a repeated or concurrent pass can never send twice. A failed send is logged and
 * not retried that week (a missed weekly email is cheaper than a duplicate).
 *
 * Opt-out is scoped to this email only and lives on the user record (`zomaWeeklyReportOptOutAt`, like
 * `dripUnsubscribed` and `slackShipNotifyDisabled`): it travels with the account, is covered by the
 * users table's point-in-time recovery, and is already on the row the job scans. The unsubscribe link
 * is signed; GET shows a confirm button and changes nothing (mail scanners that open links cannot
 * unsubscribe anyone), POST records it.
 */
import { ZOMA_BODY_FONT, ZOMA_COLORS, ZOMA_DISPLAY_FONT, ZOMA_EMAIL_HAIRLINE, ZOMA_EMAIL_STYLE, zomaEmail, zomaStatGrid } from '../services/zomaBrandKit';
import crypto from 'crypto';
import { getJwtSecret } from '../config/jwt';
import { accountFlag } from '../services/journeyProductBackfill';
import { getMcpUsageByUser, hasZomaFunnelRow, recordZomaBillingFunnel, type McpUserUsage } from '../services/mcpUsageEventsService';
import type { ConnectedAccount } from '../services/connectedAccountsDb';
import type { ZomaUserRecord } from '../services/zomaScoreboard';
import type { XFetch } from '../services/xAdsClient';
import { withLinkedInRequestTimeout } from '../services/linkedInRequestTimeout';
import { getBackendUrl } from './oauth/authChallenge';
import { ZOMA_PAL, zomaLeadClassification } from './zomaAdsExperience';
import { linkedInAdsToolkitEnabled, xAdsToolkitEnabled } from './zomaToolDefinitions';

const DAY_MS = 24 * 60 * 60 * 1000;
/** The usage window (calls and changes): the 7 x 24 hours before the send. */
const USAGE_DAYS = 7;
/** A pass stops after this many sends in a row fail, so a mail outage cannot burn the week for everyone. */
const MAX_CONSECUTIVE_FAILURES = 3;
/** At most this many ad accounts per platform are read for one user. */
const MAX_ACCOUNTS_PER_PLATFORM = 5;
const UNSUBSCRIBE_CONTEXT = 'zoma-weekly-report-unsubscribe';
const DOCS_URL = 'https://zomamcp.com';
const SUPPORT_EMAIL = 'support@agentweb.pro';

// ---------------------------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------------------------

export interface ZomaWeeklyReportConfig {
  enabled: boolean;
  /** UTC weekday the reports go out (0 = Sunday … 6 = Saturday). */
  weekday: number;
  /** UTC hour the send window opens on that weekday; it stays open until the day ends. */
  hour: number;
  /** Safety cap on emails claimed in one pass. */
  maxPerPass: number;
  /** Canary: when set, only these user ids are ever emailed. */
  onlyUserIds: string[] | null;
}

function boundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== '' && Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

export function getZomaWeeklyReportConfig(env: NodeJS.ProcessEnv = process.env): ZomaWeeklyReportConfig {
  const only = (env.ZOMA_WEEKLY_REPORT_ONLY_USER_IDS ?? '').split(',').map((v) => v.trim()).filter(Boolean);
  return {
    enabled: env.ZOMA_WEEKLY_REPORT_ENABLED === 'true',
    weekday: boundedInt(env.ZOMA_WEEKLY_REPORT_WEEKDAY, 1, 0, 6),
    // Never before 12:00 UTC: by then every ad-account time zone (UTC-12 and east) has finished the Sunday the report ends on.
    hour: boundedInt(env.ZOMA_WEEKLY_REPORT_HOUR, 15, 12, 23),
    maxPerPass: boundedInt(env.ZOMA_WEEKLY_REPORT_MAX_PER_PASS, 200, 1, 1000),
    onlyUserIds: only.length ? only : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Pure rules
// ---------------------------------------------------------------------------------------------

/** ISO-8601 week (UTC) as `YYYY-Www`. The week's Thursday decides the year. */
export function isoWeekKey(ms: number): string {
  const d = new Date(ms);
  const day = d.getUTCDay() || 7;
  const thursday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 4 - day));
  const yearStart = Date.UTC(thursday.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((thursday.getTime() - yearStart) / DAY_MS + 1) / 7);
  return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/** The send window: the configured UTC weekday, from the configured hour until the day ends. */
export function inSendWindow(ms: number, cfg: Pick<ZomaWeeklyReportConfig, 'weekday' | 'hour'>): boolean {
  const d = new Date(ms);
  return d.getUTCDay() === cfg.weekday && d.getUTCHours() >= cfg.hour;
}

/** Internal/test/admin accounts and "pal" leads never get product email. */
export function isReportRecipient(user: Pick<ZomaUserRecord, 'email' | 'isAdmin' | 'zomaAdsExperience'>): boolean {
  if (!user.email) return false;
  if (accountFlag(user.email, user.isAdmin)) return false;
  return zomaLeadClassification(user.zomaAdsExperience) !== ZOMA_PAL;
}

export type AdPlatform = 'meta' | 'google_ads' | 'linkedin_ads' | 'x_ads';
const PLATFORM_LABEL: Record<AdPlatform, string> = { meta: 'Meta ads', google_ads: 'Google Ads', linkedin_ads: 'LinkedIn Ads', x_ads: 'X Ads' };
const PLATFORM_COLOR: Record<AdPlatform, string> = { meta: ZOMA_COLORS.sandDark, google_ads: ZOMA_COLORS.slate, linkedin_ads: ZOMA_COLORS.bronzeLight, x_ads: ZOMA_COLORS.night };
const WRITE_PLATFORM_LABEL: Record<string, string> = { meta: 'Meta', google_ads: 'Google Ads', linkedin_ads: 'LinkedIn Ads', x_ads: 'X Ads' };
/**
 * Where a connection that could not be read gets fixed, in Zoma's own words (ENG-3234). zoma_status only
 * offers LinkedIn or X while that platform's Zoma flag is on; with it off the account was connected
 * elsewhere, so send the reader back there instead of to a tool that will not mention the platform.
 */
const reconnectAdvice = (platform: AdPlatform) =>
  (platform === 'linkedin_ads' && !linkedInAdsToolkitEnabled()) || (platform === 'x_ads' && !xAdsToolkitEnabled())
    ? `It may need to be reconnected where you first connected ${PLATFORM_LABEL[platform]}.`
    : 'It may need to be reconnected: ask your agent to run zoma_status.';
const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** One day of the week's chart. A day with no delivery is present with zeros. */
export interface DailyPoint {
  date: string; // YYYY-MM-DD
  spend: number;
  conversions: number;
}

export interface WeekTotals {
  spend: number;
  impressions: number;
  clicks: number;
  conversions: number;
}

export interface TopCampaign {
  name: string;
  spend: number;
  conversions: number;
}

/** One ad account's last full 7 days, with the 7 days before for comparison. */
export interface ZomaAdsWeek extends WeekTotals {
  currency?: string;
  /** Return on ad spend (Meta only); null when there is none. */
  roas: number | null;
  /** The conversion event the numbers count (Meta only). */
  conversionEvent: string | null;
  /** Exactly 7 entries, oldest first, gaps filled with zeros. */
  daily: DailyPoint[];
  /** Totals for the 7 days before; undefined when that week could not be read. */
  previous?: WeekTotals;
  /** Up to 3 campaigns by spend; empty when there was nothing to rank or the read failed. */
  topCampaigns: TopCampaign[];
  /** Other ad accounts of this platform that are not in these numbers (another currency, or could not be read). */
  notIncluded?: number;
}

/** The 7 days before, of an ad account that did not deliver in the last 7. */
export type LastWeekOnly = Pick<ZomaAdsWeek, 'currency' | 'conversionEvent'> & { totals: WeekTotals };

/** What the report can say about one connected ad platform. */
export type PlatformWeek =
  | { platform: AdPlatform; status: 'delivered'; ads: ZomaAdsWeek }
  /**
   * `notIncluded`: usable accounts that were not checked (beyond the per-platform limit).
   * `lastWeek`: one account that delivered only the week before, for the comparison of its platform (ENG-3926).
   */
  | { platform: AdPlatform; status: 'no_delivery'; notIncluded?: number; lastWeek?: LastWeekOnly }
  | { platform: AdPlatform; status: 'unreadable' };

// ---- dates -----------------------------------------------------------------------------------

const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * The ad windows for a report that ends at `endMs`: the last 7 COMPLETE days (ending yesterday, so a
 * half-finished day never skews the chart or the comparison) and the 7 days before them.
 */
export type AdsWindows = { since: string; until: string; prevSince: string; prevUntil: string };
export function adsWindows(endMs: number): AdsWindows {
  const until = endMs - DAY_MS;
  const since = until - 6 * DAY_MS;
  const prevUntil = since - DAY_MS;
  const prevSince = prevUntil - 6 * DAY_MS;
  return { since: isoDate(since), until: isoDate(until), prevSince: isoDate(prevSince), prevUntil: isoDate(prevUntil) };
}

/** Every date from `since` to `until` inclusive. */
export function eachDate(since: string, until: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${since}T00:00:00Z`); t <= Date.parse(`${until}T00:00:00Z`); t += DAY_MS) out.push(isoDate(t));
  return out;
}

const longDate = (iso: string) => `${MONTH[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8, 10))}`;
const weekdayOf = (iso: string) => WEEKDAY[new Date(`${iso}T00:00:00Z`).getUTCDay()];

// ---- numbers ---------------------------------------------------------------------------------

const int = (n: number) => Math.round(n).toLocaleString('en-US');
const money = (n: number, currency?: string) =>
  `${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${currency ? ` ${currency}` : ''}`;
/** A count that may be fractional (Meta attributes partial conversions): 12, or 0.4. */
const count = (n: number) =>
  n > 0 && n < 0.1 ? '<0.1' : n > 0 && n < 1 ? (Math.floor(n * 10) / 10).toFixed(1) : Math.abs(n - Math.round(n)) < 0.05 ? int(n) : n.toFixed(1);
/** "onsite_conversion.lead_grouped" -> "lead grouped": never show Meta's raw action type. */
const eventLabel = (e: string) => e.replace(/^(offsite_conversion\.fb_pixel_|onsite_conversion\.|omni_)/, '').replace(/[._]+/g, ' ').trim();

/** Whole-percent change from `prev` to `cur`; undefined when there is no usable baseline. */
export function pctChange(cur: number, prev: number | undefined): number | undefined {
  if (prev === undefined || !(prev > 0)) return undefined;
  return Math.round(((cur - prev) / prev) * 100);
}

/** A cost per conversion needs at least one whole conversion: spend over 0.4 of a conversion is noise. */
const costPerConversion = (t: Pick<WeekTotals, 'spend' | 'conversions'>) => (t.conversions >= 1 ? t.spend / t.conversions : undefined);
const clickRate = (t: Pick<WeekTotals, 'clicks' | 'impressions'>) => (t.impressions > 0 ? t.clicks / t.impressions : undefined);
const costPerClick = (t: Pick<WeekTotals, 'spend' | 'clicks'>) => (t.clicks > 0 ? t.spend / t.clicks : undefined);
const percent = (r: number) => (r > 0 && r < 0.0001 ? '<0.01%' : `${(r * 100).toFixed(r >= 0.1 ? 1 : 2)}%`);

export interface Chip {
  label: string;
  value: string;
  /** 'up 12% vs last week', 'down 6% vs last week', 'about the same as last week' or undefined. */
  deltaText?: string;
  arrow?: '▲' | '▼';
  tone: 'good' | 'bad' | 'neutral';
}

/** "up 20%", "down 6%", "about the same"; a jump past ten times is "up more than tenfold", never "up 99900%". */
const moveText = (pct: number) => (Math.abs(pct) < 2 ? 'about the same' : pct >= 1000 ? 'up more than tenfold' : `${pct > 0 ? 'up' : 'down'} ${Math.abs(pct)}%`);

function deltaOf(pct: number | undefined, higherIsGood: boolean | null): Pick<Chip, 'deltaText' | 'arrow' | 'tone'> {
  if (pct === undefined) return { tone: 'neutral' };
  if (Math.abs(pct) < 2) return { deltaText: 'about the same as last week', tone: 'neutral' };
  const up = pct > 0;
  const tone: Chip['tone'] = higherIsGood === null ? 'neutral' : up === higherIsGood ? 'good' : 'bad';
  return { deltaText: `${moveText(pct)} vs last week`, arrow: up ? '▲' : '▼', tone };
}

/** A headline number that may not exist yet ("none yet"), with its change against last week when both weeks have it. */
function ratioChip(label: string, cur: number | undefined, prev: number | undefined, show: (n: number) => string, higherIsGood: boolean): Chip {
  if (cur === undefined) return { label, value: 'none yet', tone: 'neutral' };
  return { label, value: show(cur), ...deltaOf(pctChange(cur, prev), higherIsGood) };
}

/** The headline numbers for one platform, each with its change against last week where there is one. */
export function weekChips(ads: ZomaAdsWeek): Chip[] {
  const prev = ads.previous;
  const chips: Chip[] = [
    { label: 'Spend', value: money(ads.spend, ads.currency), ...deltaOf(pctChange(ads.spend, prev?.spend), null) },
    { label: 'Conversions', value: count(ads.conversions) + (ads.conversionEvent ? ` (${eventLabel(ads.conversionEvent)})` : ''), ...deltaOf(pctChange(ads.conversions, prev?.conversions), true) },
    ratioChip('Cost per conversion', costPerConversion(ads), prev ? costPerConversion(prev) : undefined, (n) => money(n, ads.currency), false),
    { label: 'Clicks', value: int(ads.clicks), ...deltaOf(pctChange(ads.clicks, prev?.clicks), true) },
    ratioChip('Click rate', clickRate(ads), prev ? clickRate(prev) : undefined, percent, true),
    ratioChip('Cost per click', costPerClick(ads), prev ? costPerClick(prev) : undefined, (n) => money(n, ads.currency), false),
  ];
  if (ads.roas !== null && ads.roas > 0) chips.push({ label: 'Return on ad spend', value: `${ads.roas}x`, tone: 'neutral' });
  return chips;
}

/**
 * One factual sentence about the week, or undefined when there is nothing safe to say. Deterministic: no
 * model, no guessing about causes. It needs spend this week and last week; it only talks about
 * conversions and cost per conversion when both weeks have conversions.
 */
export function weekInsight(ads: ZomaAdsWeek): string | undefined {
  const prev = ads.previous;
  const spendPct = pctChange(ads.spend, prev?.spend);
  if (!prev || spendPct === undefined || !(ads.spend > 0)) return undefined;
  const move = moveText;
  const convPct = pctChange(ads.conversions, prev.conversions);
  if (convPct !== undefined && ads.conversions > 0) {
    const cur = costPerConversion(ads);
    const before = costPerConversion(prev);
    const cpcPct = cur !== undefined && before !== undefined ? pctChange(cur, before) : undefined;
    const tail = cpcPct === undefined || Math.abs(cpcPct) < 5 ? '' : `, so each conversion cost ${Math.abs(cpcPct)}% ${cpcPct < 0 ? 'less' : 'more'}`;
    return `Spend is ${move(spendPct)} and conversions are ${move(convPct)} compared with last week${tail}.`;
  }
  return `Spend is ${move(spendPct)} compared with last week.`;
}

// ---- escaping, signing -----------------------------------------------------------------------

/** A key derived from the JWT secret, only for these links. */
/** `context` keeps each email's links apart (ENG-3155's measurement report uses its own). */
const tokenKey = (secret: string, context: string = UNSUBSCRIBE_CONTEXT): Buffer => Buffer.from(crypto.hkdfSync('sha256', secret, context, 'user-id-token', 32));

/**
 * An opaque, authenticated token for the user id (AES-256-GCM, key derived from the JWT secret): the link shows no
 * internal id, and any change to it is rejected. Random per send; opting out is idempotent, so reuse is harmless.
 */
export function signUnsubscribeToken(userId: string, secret: string = getJwtSecret(), context: string = UNSUBSCRIBE_CONTEXT): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', tokenKey(secret, context), iv);
  const ciphertext = Buffer.concat([cipher.update(userId, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64url');
}

/** The user id inside a valid token, else null. */
export function verifyUnsubscribeToken(token: unknown, secret: string = getJwtSecret(), context: string = UNSUBSCRIBE_CONTEXT): string | null {
  if (typeof token !== 'string' || token.length > 400 || !/^[A-Za-z0-9_-]+$/.test(token)) return null;
  const raw = Buffer.from(token, 'base64url');
  if (raw.length < 12 + 1 + 16 || raw.length > 12 + 120 + 16) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', tokenKey(secret, context), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    const userId = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString('utf8');
    return userId && userId.length <= 120 ? userId : null;
  } catch {
    return null;
  }
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const truncate = (s: string, n: number) => {
  const chars = Array.from(s);
  return chars.length > n ? `${chars.slice(0, n - 1).join('')}…` : s;
};
/** A campaign name is user-typed text: keep it to one short line of printable characters. */
const cleanName = (s: unknown) => truncate(String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/[^\P{C}]/gu, '').trim() || 'Untitled campaign', 40);

/** "update campaign (Meta)" from a recorded write; letters, digits, underscore and space only. */
function describeWrite(w: McpUserUsage['recentWrites'][number]): string {
  const clean = (v: unknown) => String(v ?? '').toLowerCase().replace(/[^a-z0-9_ ]/g, '').replace(/_/g, ' ').trim().slice(0, 40);
  const what = [clean(w.action), clean(w.entityType)].filter(Boolean).join(' ') || 'change';
  const where = WRITE_PLATFORM_LABEL[String(w.platform ?? '')];
  return where ? `${what} (${where})` : what;
}

// ---- the email -------------------------------------------------------------------------------

const TONE_COLOR: Record<Chip['tone'], string> = { good: ZOMA_COLORS.good, bad: ZOMA_COLORS.bad, neutral: ZOMA_COLORS.inkSoft };
const NO_ACCOUNT_LINE = 'No ad account is connected to Zoma yet. Ask your agent to run zoma_status for the connect link.';
const LAG_NOTE = 'Ad platforms often add conversions for a few days after a click, so the newest numbers can still go up.';
const BAR_CELL = ZOMA_EMAIL_HAIRLINE;

const dayList = (days: string[]) =>
  days.length <= 1 ? (days[0] ?? '') : days.length <= 3 ? `${days.slice(0, -1).join(', ')} and ${days[days.length - 1]}` : `${days.length} days`;
const plural = (n: string, word: string) => `${n} ${word}${n === '1' ? '' : 's'}`;

/**
 * The day with the most conversions (at what price) and the days with no spend (or the quietest day), from the daily
 * series only. A tie is never turned into a "winner": if two days are equal, that part is left out.
 */
export function dayInsight(ads: ZomaAdsWeek): string | undefined {
  const spending = ads.daily.filter((d) => d.spend > 0);
  if (!spending.length) return undefined;
  const parts: string[] = [];
  const converting = spending.filter((d) => d.conversions > 0);
  const priceOf = (d: DailyPoint) => d.spend / d.conversions;
  if (converting.length) {
    const sorted = [...converting].sort((a, b) => b.conversions - a.conversions || priceOf(a) - priceOf(b));
    const [top, next] = sorted;
    const tie = !!next && next.conversions === top.conversions && Math.round(priceOf(next) * 100) === Math.round(priceOf(top) * 100);
    if (!tie) parts.push(`Most conversions: ${weekdayOf(top.date)}, ${count(top.conversions)}${top.conversions >= 1 ? ` (at ${money(priceOf(top), ads.currency)} each)` : ''}.`);
  } else {
    const [top, next] = [...spending].sort((a, b) => b.spend - a.spend);
    if (!(next && next.spend === top.spend)) parts.push(`Highest spend: ${weekdayOf(top.date)} (${money(top.spend, ads.currency)}).`);
  }
  const idle = ads.daily.filter((d) => d.spend === 0).map((d) => weekdayOf(d.date));
  if (idle.length) {
    parts.push(`No spend on ${dayList(idle)}.`);
  } else {
    const [low, next] = [...ads.daily].sort((a, b) => a.spend - b.spend);
    const high = Math.max(...ads.daily.map((d) => d.spend));
    if (!(next && next.spend === low.spend) && low.spend < high) parts.push(`Quietest day: ${weekdayOf(low.date)} (${money(low.spend, ads.currency)}).`);
  }
  return parts.length ? parts.join(' ') : undefined;
}

/**
 * Up to three plain "worth a look" flags. Only facts the numbers support, never a guess at the cause. Meta counts ONE
 * conversion event for an account (purchases, else leads, else registrations), so its flags name that event: a campaign
 * built for another goal is not called "no conversions", and nothing is said about campaigns when the event is mixed.
 */
export function watchFlags(ads: ZomaAdsWeek, platform: AdPlatform): string[] {
  const flags: string[] = [];
  const event = ads.conversionEvent ? eventLabel(ads.conversionEvent) : null;
  const what = platform === 'meta' ? (event ? `${event} conversions` : 'purchases, leads or registrations') : 'conversions';
  if (ads.spend > 0 && ads.conversions === 0) flags.push(`No ${what} were recorded this week. If you expect some, check that conversion tracking is set up.`);
  let trailing = 0;
  for (let i = ads.daily.length - 1; i >= 0 && ads.daily[i].spend === 0; i--) trailing += 1;
  if (trailing >= 2 && trailing < ads.daily.length) {
    flags.push(`Spend stopped after ${weekdayOf(ads.daily[ads.daily.length - 1 - trailing].date)}. If that is not planned, check your budgets and campaign status.`);
  }
  if (ads.conversions > 0 && (platform !== 'meta' || event !== null)) {
    for (const c of ads.topCampaigns) if (c.spend > 0 && c.conversions === 0) flags.push(`${cleanName(c.name)} spent ${money(c.spend, ads.currency)} with no ${what}.`);
  }
  return flags.slice(0, 3);
}

const campaignCost = (c: TopCampaign) => (c.conversions >= 1 ? c.spend / c.conversions : undefined);

/**
 * Which of the top campaigns cost least and most per conversion. Needs two priced campaigns, and says nothing while any
 * of the top campaigns spent without a price (its cost per conversion is unbounded, so "dearest" would be wrong).
 */
export function campaignCostLine(ads: ZomaAdsWeek): string | undefined {
  if (ads.topCampaigns.some((c) => c.spend > 0 && campaignCost(c) === undefined)) return undefined;
  const priced = ads.topCampaigns.flatMap((c) => { const cost = campaignCost(c); return cost === undefined ? [] : [{ name: cleanName(c.name), cost }]; });
  if (priced.length < 2) return undefined;
  priced.sort((a, b) => a.cost - b.cost);
  const lo = priced[0];
  const hi = priced[priced.length - 1];
  if (Math.round(lo.cost * 100) === Math.round(hi.cost * 100)) return undefined;
  return `Among these campaigns, cheapest per conversion: ${lo.name} (${money(lo.cost, ads.currency)}). Dearest: ${hi.name} (${money(hi.cost, ads.currency)}).`;
}

const notIncludedLine = (platform: AdPlatform, n: number) =>
  `Not included here: ${n} other ${PLATFORM_LABEL[platform]} account${n === 1 ? '' : 's'} (in a different currency, not checked, or could not be read).`;
const notCheckedLine = (platform: AdPlatform, n: number) => `${n} other ${PLATFORM_LABEL[platform]} account${n === 1 ? ' was' : 's were'} not checked.`;

/** The longest figure (the part of a value before its unit) that still fits four across on a phone. */
const MAX_FIGURE_FOUR_ACROSS = 8;

function chipsHtml(chips: Chip[]): string {
  const long = chips.some((c) => c.value.split(' ')[0].length > MAX_FIGURE_FOUR_ACROSS);
  return zomaStatGrid(
    chips.map((c) => ({
      label: c.label,
      value: c.value,
      detailHtml: c.deltaText ? `<div style="font-size:12px;color:${TONE_COLOR[c.tone]}">${c.arrow ? `${c.arrow} ` : ''}${escapeHtml(c.deltaText)}</div>` : '',
    })),
    long ? 2 : 4,
  );
}

const BAR_AREA_PX = 110;
/** Gmail's Android app ignores width attributes on these tables, so every bar carries its width in CSS and a spacer. */
const DAY_BAR_PX = 36;
const CAMPAIGN_BAR_MAX_PX = 250;

/** One solid bar: a table cell with a colour, an exact size in CSS (and attributes for Outlook), and a spacer that holds the width open. */
const barCell = (widthPx: number, heightPx: number, color: string) =>
  `<td width="${widthPx}" height="${heightPx}" bgcolor="${color}" style="width:${widthPx}px;height:${heightPx}px;${BAR_CELL}"><div style="width:${widthPx}px;height:1px;${BAR_CELL}">&nbsp;</div></td>`;

/** Seven bars drawn with table cells (no images, no scripts), so they render in every mail client. */
function dailyBarsHtml(daily: DailyPoint[], color: string, currency?: string): string {
  const max = Math.max(...daily.map((d) => d.spend), 0);
  const cols = daily
    .map((d) => {
      const h = max > 0 && d.spend > 0 ? Math.max(2, Math.round((d.spend / max) * BAR_AREA_PX)) : 0;
      const bar = `<table cellpadding="0" cellspacing="0" align="center" style="width:${DAY_BAR_PX}px"><tr>${h > 0 ? barCell(DAY_BAR_PX, h, color) : barCell(DAY_BAR_PX, 1, ZOMA_COLORS.rule)}</tr></table>`;
      return `<td align="center" valign="bottom" style="padding:0 2px;width:${DAY_BAR_PX + 4}px"><div style="font-size:11px;color:${ZOMA_COLORS.inkSoft};padding-bottom:3px">${escapeHtml(d.spend >= 100 ? int(d.spend) : d.spend === 0 ? '0' : d.spend.toFixed(d.spend >= 10 ? 0 : 1))}</div>${bar}<div style="font-size:11px;color:${ZOMA_COLORS.inkSoft};padding-top:4px">${escapeHtml(weekdayOf(d.date))}</div></td>`;
    })
    .join('');
  return `<div style="font-size:12px;color:${ZOMA_COLORS.inkSoft};margin:12px 0 4px">Spend per day${currency ? ` (${escapeHtml(currency)})` : ''}</div><table cellpadding="0" cellspacing="0" style="margin:0 auto"><tr>${cols}</tr></table>`;
}

function campaignBarsHtml(top: TopCampaign[], color: string, currency?: string): string {
  const max = Math.max(...top.map((c) => c.spend), 0);
  // Each campaign is two rows: its name and figures (either may wrap on a phone), then a bar across the full width.
  const rows = top
    .map((c) => {
      const px = max > 0 ? Math.max(4, Math.round((c.spend / max) * CAMPAIGN_BAR_MAX_PX)) : 0;
      const cost = campaignCost(c);
      const each = cost === undefined ? '' : ` &middot; ${escapeHtml(money(cost, currency))} each`;
      return `<tr><td valign="bottom" style="padding:8px 10px 2px 0;font-size:13px;color:${ZOMA_COLORS.ink}">${escapeHtml(cleanName(c.name))}</td><td valign="bottom" align="right" style="padding:8px 0 2px;font-size:12px;color:${ZOMA_COLORS.ink}">${escapeHtml(money(c.spend, currency))} &middot; ${escapeHtml(count(c.conversions))} conv.${each}</td></tr><tr><td colspan="2" style="padding:0 0 4px"><table cellpadding="0" cellspacing="0"><tr>${barCell(px, 10, color)}</tr></table></td></tr>`;
    })
    .join('');
  return `<div style="font-size:12px;color:${ZOMA_COLORS.inkSoft};margin:14px 0 2px">Top campaigns by spend</div><table width="100%" cellpadding="0" cellspacing="0">${rows}</table>`;
}

const smallNote = (text: string, margin = '6px 0 0') => `<div style="font-size:12px;color:${ZOMA_COLORS.inkSoft};margin:${margin}">${escapeHtml(text)}</div>`;

/** "Top campaign: X (41% of spend)." The share can never read above 100%. */
const topShareSentence = (ads: ZomaAdsWeek): string =>
  ads.topCampaigns[0] && ads.spend > 0 ? `Top campaign: ${cleanName(ads.topCampaigns[0].name)} (${Math.min(100, Math.round((ads.topCampaigns[0].spend / ads.spend) * 100))}% of spend).` : '';

function platformHtml(week: PlatformWeek): string {
  const label = escapeHtml(PLATFORM_LABEL[week.platform]);
  const color = PLATFORM_COLOR[week.platform];
  const head = `<h3 style="margin:22px 0 2px;font-family:${ZOMA_DISPLAY_FONT};font-weight:600;color:${ZOMA_COLORS.ink};border-left:4px solid ${color};padding-left:8px">${label}</h3>`;
  if (week.status === 'no_delivery') return `${head}<p style="margin:6px 0;color:${ZOMA_COLORS.ink}">No ad delivery was recorded on your ${label} account this week.${week.notIncluded ? ` ${escapeHtml(notCheckedLine(week.platform, week.notIncluded))}` : ''}</p>`;
  if (week.status === 'unreadable') return `${head}<p style="margin:6px 0;color:${ZOMA_COLORS.ink}">We could not read your ${label} account this week. ${escapeHtml(reconnectAdvice(week.platform))}</p>`;
  const { ads } = week;
  const insight = weekInsight(ads);
  const flags = watchFlags(ads, week.platform);
  const dayLine = dayInsight(ads);
  const costLine = campaignCostLine(ads);
  const topShare = topShareSentence(ads);
  const intro = insight || topShare ? `<p style="margin:6px 0;color:${ZOMA_COLORS.ink}"><b>${escapeHtml(insight ?? '')}</b>${topShare ? ` ${escapeHtml(topShare)}` : ''}</p>` : '';
  const flagsHtml = flags.length
    ? `<div style="margin:8px 0;padding:8px 12px;background:#f8f1e9;border-left:3px solid #c99b72"><div style="font-size:12px;font-weight:600;color:#6e4f34;margin-bottom:2px">Worth a look</div><ul style="margin:0;padding-left:18px;font-size:13px;color:${ZOMA_COLORS.ink}">${flags.map((f) => `<li>${escapeHtml(f)}</li>`).join('')}</ul></div>`
    : '';
  const top = ads.topCampaigns.length ? campaignBarsHtml(ads.topCampaigns, color, ads.currency) : '';
  return [
    head, intro, flagsHtml, chipsHtml(weekChips(ads)),
    ads.notIncluded ? smallNote(notIncludedLine(week.platform, ads.notIncluded), '2px 0 6px') : '',
    dailyBarsHtml(ads.daily, color, ads.currency),
    dayLine ? `<div style="font-size:12px;color:${ZOMA_COLORS.inkSoft};margin:6px 0 0;text-align:center">${escapeHtml(dayLine)}</div>` : '',
    top,
    costLine ? smallNote(costLine) : '',
  ].join('');
}

function platformText(week: PlatformWeek): string[] {
  const label = PLATFORM_LABEL[week.platform];
  if (week.status === 'no_delivery') return [label, `No ad delivery was recorded on your ${label} account this week.${week.notIncluded ? ` ${notCheckedLine(week.platform, week.notIncluded)}` : ''}`];
  if (week.status === 'unreadable') return [label, `We could not read your ${label} account this week. ${reconnectAdvice(week.platform)}`];
  const { ads } = week;
  const insight = weekInsight(ads);
  const flags = watchFlags(ads, week.platform);
  const dayLine = dayInsight(ads);
  const costLine = campaignCostLine(ads);
  const topShare = topShareSentence(ads);
  const lines = [label, ...(insight ? [insight] : []), ...(topShare ? [topShare] : [])];
  if (flags.length) lines.push('Worth a look:', ...flags.map((f) => `- ${f}`));
  for (const c of weekChips(ads)) lines.push(`${c.label}: ${c.value}${c.deltaText ? ` (${c.deltaText})` : ''}`);
  if (ads.notIncluded) lines.push(notIncludedLine(week.platform, ads.notIncluded));
  lines.push(`Spend per day${ads.currency ? ` (${ads.currency})` : ''}: ${ads.daily.map((d) => `${weekdayOf(d.date)} ${money(d.spend)}`).join(', ')}`);
  if (dayLine) lines.push(dayLine);
  if (ads.topCampaigns.length) {
    lines.push('Top campaigns by spend:');
    ads.topCampaigns.forEach((c, i) => {
      const cost = campaignCost(c);
      lines.push(`${i + 1}. ${cleanName(c.name)}: ${money(c.spend, ads.currency)}, ${plural(count(c.conversions), 'conversion')}${cost === undefined ? '' : ` (${money(cost, ads.currency)} each)`}`);
    });
  }
  if (costLine) lines.push(costLine);
  return lines;
}

export interface WeeklyReportEmailInput {
  usage: McpUserUsage;
  /** One entry per connected ad platform; empty when no usable ad account is connected. */
  platforms: PlatformWeek[];
  /** The usage window (7 x 24 hours). The ad numbers cover the last 7 complete days before its end. */
  range: { start: string; end: string };
  unsubscribeUrl: string;
}

export function weeklyReportEmail(input: WeeklyReportEmailInput): { subject: string; text: string; html: string } {
  const { usage, platforms, range, unsubscribeUrl } = input;
  const win = adsWindows(Date.parse(range.end));
  const period = `${longDate(win.since)} to ${longDate(win.until)}`;
  const { total, confirmed } = usage.writes;
  const unconfirmed = total - confirmed;
  // "recorded": a write whose own bookkeeping failed is not in the count, so never say "none were made".
  const changes = total === 0
    ? 'No changes were recorded through Zoma this week.'
    : unconfirmed === 0
      ? `Changes made through Zoma: ${confirmed} (each one confirmed by reading it back).`
      : `Changes sent through Zoma: ${total}. ${confirmed} confirmed by reading them back, ${unconfirmed} could not be confirmed.`;
  const recent = usage.recentWrites.slice().reverse();
  const recentLine = (w: McpUserUsage['recentWrites'][number]) =>
    `${longDate(w.ts.slice(0, 10))}: ${describeWrite(w)}, ${w.verification === 'CONFIRMED' ? 'confirmed' : 'not confirmed'}`;
  const recentLines = recent.length ? ['Latest changes:', ...recent.map((w) => `- ${recentLine(w)}`)] : [];
  const callLine = `Your agent made ${usage.toolCalls.toLocaleString('en-US')} successful Zoma call${usage.toolCalls === 1 ? '' : 's'} in the past 7 days.`;
  const subject = 'Your Zoma week in ads';
  const anyDelivered = platforms.some((p) => p.status === 'delivered');

  const perfText = platforms.length ? platforms.flatMap((p, i) => [...(i ? [''] : []), ...platformText(p)]) : [NO_ACCOUNT_LINE];
  const text = [
    `Your Zoma week in ads, ${period}.`,
    ...(anyDelivered ? [LAG_NOTE] : []),
    '',
    ...perfText,
    '',
    'What happened in Zoma',
    changes,
    ...recentLines,
    callLine,
    '',
    `Questions? Reply to this email or write to ${SUPPORT_EMAIL}. Docs: ${DOCS_URL}`,
    '',
    `Stop this weekly email: ${unsubscribeUrl}`,
  ].join('\n');

  const perfHtml = platforms.length ? platforms.map(platformHtml).join('') : `<p style="color:${ZOMA_COLORS.ink}">${escapeHtml(NO_ACCOUNT_LINE)}</p>`;
  const html = zomaEmail([
    `<div style="max-width:600px;margin:0 auto;background:#ffffff;font-family:${ZOMA_BODY_FONT};color:${ZOMA_COLORS.ink}">`,
    `<h2 style="${ZOMA_EMAIL_STYLE.heading};margin-bottom:2px">Your Zoma week in ads</h2>`,
    `<div style="color:${ZOMA_COLORS.inkSoft};font-size:13px">${escapeHtml(period)}</div>`,
    anyDelivered ? smallNote(LAG_NOTE, '4px 0 0') : '',
    perfHtml,
    `<h3 style="margin:26px 0 4px;font-family:${ZOMA_DISPLAY_FONT};font-weight:600;color:${ZOMA_COLORS.ink}">What happened in Zoma</h3>`,
    `<p style="margin:6px 0">${escapeHtml(changes)}</p>`,
    recent.length ? `<div style="font-size:12px;color:${ZOMA_COLORS.inkSoft};margin-top:8px">Latest changes</div><ul style="margin:4px 0;padding-left:18px">${recent.map((w) => `<li>${escapeHtml(recentLine(w))}</li>`).join('')}</ul>` : '',
    `<p style="margin:6px 0">${escapeHtml(callLine)}</p>`,
    `<p style="margin:20px 0 6px;color:${ZOMA_COLORS.inkSoft};font-size:13px">Questions? Reply to this email or write to <a href="mailto:${SUPPORT_EMAIL}" style="${ZOMA_EMAIL_STYLE.link}">${SUPPORT_EMAIL}</a>. <a href="${DOCS_URL}" style="${ZOMA_EMAIL_STYLE.link}">Zoma docs</a></p>`,
    `<p style="color:${ZOMA_COLORS.inkSoft};font-size:12px"><a href="${escapeHtml(unsubscribeUrl)}" style="color:${ZOMA_COLORS.inkSoft}">Stop this weekly email</a></p>`,
    `</div>`,
  ].join(''));

  return { subject, text, html };
}

// ---------------------------------------------------------------------------------------------
// The job (all I/O injectable)
// ---------------------------------------------------------------------------------------------

export interface ZomaWeeklyReportDeps {
  config: () => ZomaWeeklyReportConfig;
  listUsers: () => Promise<ZomaUserRecord[]>;
  /**
   * A fresh, consistent read of the account right before the send: where to send and whether they opted out.
   * `undefined` when the account cannot be resolved (deleted, tombstoned, index lagging) or is frozen: then nobody is emailed.
   */
  freshRecipient: (userId: string) => Promise<{ email: string; optedOut: boolean } | undefined>;
  hasClaimed: (userId: string, week: string) => Promise<boolean>;
  /** Conditional write: true for the one caller that claims (user, week). */
  claim: (userId: string, week: string) => Promise<boolean>;
  /** Zoma-product usage of EVERY user over the window, from one query. A user with no calls is absent. */
  getUsageByUser: (range: { start: string; end: string }) => Promise<Map<string, McpUserUsage>>;
  /**
   * One entry per connected ad platform (empty when none is connected). A permanent failure is reported as
   * `unreadable`. A transient one THROWS (the user is retried next tick) until `final`, the last tick of the send
   * window, when it is reported as `unreadable` so the user still hears from us.
   */
  getAdsWeeks: (userId: string, win: AdsWindows, opts: { final: boolean }) => Promise<PlatformWeek[]>;
  sendEmail: (to: string, subject: string, text: string, html: string, headers?: Record<string, string>) => Promise<'sent' | 'suppressed' | 'failed' | void>;
  backendUrl: () => string;
  secret: () => string;
  now: () => number;
  /**
   * ENG-3155: a user with an active measurement-report schedule already gets that report, so the weekly email
   * skips them (no double email). Optional; absent means nobody is skipped.
   */
  hasMeasurementSchedule?: (userId: string) => Promise<boolean>;
}

export interface WeeklyReportRunResult {
  checked: number;
  sent: number;
  failed: number;
}

export function zomaUnsubscribeUrl(userId: string, deps: Pick<ZomaWeeklyReportDeps, 'backendUrl' | 'secret'>): string {
  return `${deps.backendUrl().replace(/\/+$/, '')}/api/zoma/weekly-report/unsubscribe?t=${encodeURIComponent(signUnsubscribeToken(userId, deps.secret()))}`;
}

/** RFC 8058 one-click unsubscribe: mail clients show their own button and POST to the same signed link. */
export function unsubscribeHeaders(unsubscribeUrl: string): Record<string, string> {
  return { 'List-Unsubscribe': `<${unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
}

export async function runZomaWeeklyReports(deps: ZomaWeeklyReportDeps = defaultZomaWeeklyReportDeps): Promise<WeeklyReportRunResult> {
  const cfg = deps.config();
  const result: WeeklyReportRunResult = { checked: 0, sent: 0, failed: 0 };
  if (!cfg.enabled) return result;
  const now = deps.now();
  if (!inSendWindow(now, cfg)) return result;
  const week = isoWeekKey(now);
  const range = { start: new Date(now - USAGE_DAYS * DAY_MS).toISOString(), end: new Date(now).toISOString() };
  const win = adsWindows(now);
  // The last hourly tick of the window: from here on a platform that still cannot be read is reported as such.
  const final = new Date(now).getUTCHours() === 23;

  const users = await deps.listUsers();
  // ONE range query for every user, instead of one per user per tick.
  const usageByUser = await deps.getUsageByUser(range);
  let claimedThisPass = 0;
  let failedInARow = 0;
  for (const user of users) {
    if (claimedThisPass >= cfg.maxPerPass) {
      console.warn(`[zoma-weekly-report] cap of ${cfg.maxPerPass} emails reached for ${week}; the rest wait for the next pass`);
      break;
    }
    try {
      if (user.userId.startsWith('deleted_')) continue;
      if (cfg.onlyUserIds && !cfg.onlyUserIds.includes(user.userId)) continue;
      if (!isReportRecipient(user)) continue;
      result.checked += 1;
      if (user.zomaWeeklyReportOptOutAt) continue;
      // The "made a Zoma call" rule, from memory: no Dynamo, ads or email work for users with no calls.
      const usage = usageByUser.get(user.userId);
      if (!usage || usage.toolCalls < 1) continue;
      if (await deps.hasClaimed(user.userId, week)) continue;
      if (deps.hasMeasurementSchedule && (await deps.hasMeasurementSchedule(user.userId))) continue;
      // A transient failure here skips the user for this pass (nothing claimed, retried next hour) instead of
      // sending an email that claims "no ad account" or "could not read".
      const platforms = await deps.getAdsWeeks(user.userId, win, { final });
      // The scan row can be stale: re-read the account, consistently, right before claiming.
      const fresh = await deps.freshRecipient(user.userId);
      if (!fresh || fresh.optedOut) continue;
      // Build everything BEFORE the claim: a failure here must not burn the week.
      const unsubscribeUrl = zomaUnsubscribeUrl(user.userId, deps);
      const email = weeklyReportEmail({ usage, platforms, range, unsubscribeUrl });
      // Claim BEFORE sending: a concurrent or repeated pass loses the conditional write and sends nothing.
      if (!(await deps.claim(user.userId, week))) continue;
      claimedThisPass += 1;
      const outcome = await deps.sendEmail(fresh.email, email.subject, email.text, email.html, unsubscribeHeaders(unsubscribeUrl));
      if (outcome === 'failed') {
        result.failed += 1;
        failedInARow += 1;
        console.error(`[zoma-weekly-report] not delivered for ${user.userId} (${week}); not retried this week`);
        // A mail outage must not burn the week for everyone: stop after a few failures in a row.
        if (failedInARow >= MAX_CONSECUTIVE_FAILURES) {
          console.error(`[zoma-weekly-report] ${failedInARow} sends in a row failed for ${week}: stopping this pass; users not reached yet are retried on the next tick`);
          break;
        }
        continue;
      }
      failedInARow = 0;
      // 'suppressed' is the non-prod mail guard: nothing left the box, so it is done but not counted.
      if (outcome === 'sent') result.sent += 1;
    } catch (error) {
      console.error(`[zoma-weekly-report] failed for ${user.userId}:`, error instanceof Error ? error.message : error);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Opt-out (used by the unsubscribe routes)
// ---------------------------------------------------------------------------------------------

/** The exact error `userDb.updateUser` throws for an account that does not exist. */
const NO_SUCH_USER = /^User with ID '.*' not found or has no email\.$/;

/**
 * Record the opt-out on the user record. Idempotent. Returns false when there is no such user (a deleted
 * account has nothing to stop); any other failure is thrown so the caller can tell the user to retry.
 */
export async function recordWeeklyReportOptOut(
  userId: string,
  setOptOut: (userId: string, at: string) => Promise<void> = defaultSetOptOut,
  now: () => Date = () => new Date(),
): Promise<boolean> {
  try {
    await setOptOut(userId, now().toISOString());
    return true;
  } catch (error) {
    if (error instanceof Error && NO_SUCH_USER.test(error.message)) return false;
    throw error;
  }
}

async function defaultSetOptOut(userId: string, at: string): Promise<void> {
  const { userDb } = await import('../services/db');
  await userDb.updateUser(userId, { zomaWeeklyReportOptOutAt: at });
}

// ---------------------------------------------------------------------------------------------
// Ad numbers: pure assembly (testable) and the two platform readers
// ---------------------------------------------------------------------------------------------

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const round2 = (n: number) => Math.round(n * 100) / 100;

export interface DailyInputRow {
  date: string;
  spend: number;
  impressions: number;
  clicks: number;
  conversions: number;
  conversion_value?: number;
}

const emptyTotals = (): WeekTotals => ({ spend: 0, impressions: 0, clicks: 0, conversions: 0 });
const addInto = (t: WeekTotals, r: DailyInputRow) => {
  t.spend += r.spend;
  t.impressions += r.impressions;
  t.clicks += r.clicks;
  t.conversions += r.conversions;
};

/**
 * Build one platform's week from a daily series that covers BOTH the last 7 complete days and the 7 before.
 * Returns null when the last 7 days had no delivery (no spend and no impressions). Days the platform did not
 * return a row for are filled with zeros.
 */
export function weekFromDaily(
  rows: DailyInputRow[],
  win: AdsWindows,
  extra: { currency?: string; conversionEvent: string | null; topCampaigns: TopCampaign[] },
): ZomaAdsWeek | null {
  const totals = emptyTotals();
  const previous = emptyTotals();
  const byDate = new Map<string, DailyPoint>();
  let value = 0;
  for (const r of rows) {
    if (r.date >= win.since && r.date <= win.until) {
      addInto(totals, r);
      value += r.conversion_value ?? 0;
      const day = byDate.get(r.date) ?? { date: r.date, spend: 0, conversions: 0 };
      day.spend += r.spend;
      day.conversions += r.conversions;
      byDate.set(r.date, day);
    } else if (r.date >= win.prevSince && r.date <= win.prevUntil) {
      addInto(previous, r);
    }
  }
  if (!(totals.spend > 0 || totals.impressions > 0)) return null;
  return {
    ...(extra.currency ? { currency: extra.currency } : {}),
    ...totals,
    roas: value > 0 && totals.spend > 0 ? round2(value / totals.spend) : null,
    conversionEvent: extra.conversionEvent,
    daily: eachDate(win.since, win.until).map((date) => byDate.get(date) ?? { date, spend: 0, conversions: 0 }),
    previous,
    topCampaigns: extra.topCampaigns,
  };
}

/** The answer for an account without delivery this week; it keeps last week's totals when that week had delivery. */
function noDelivery(platform: AdPlatform, rows: DailyInputRow[], win: AdsWindows, base: Pick<ZomaAdsWeek, 'currency' | 'conversionEvent'>): PlatformWeek {
  const totals = emptyTotals();
  for (const r of rows) if (r.date >= win.prevSince && r.date <= win.prevUntil) addInto(totals, r);
  return totals.spend > 0 || totals.impressions > 0 ? { platform, status: 'no_delivery', lastWeek: { ...base, totals } } : { platform, status: 'no_delivery' };
}

const sumTotals = (x: WeekTotals, y: WeekTotals): WeekTotals => ({
  spend: x.spend + y.spend, impressions: x.impressions + y.impressions, clicks: x.clicks + y.clicks, conversions: x.conversions + y.conversions,
});

/** Two accounts of one platform in the SAME currency, added together. Return on ad spend is dropped (no common value). */
export function mergeAdsWeeks(a: ZomaAdsWeek, b: ZomaAdsWeek): ZomaAdsWeek {
  const days = new Map<string, DailyPoint>();
  for (const d of [...a.daily, ...b.daily]) {
    const seen = days.get(d.date);
    days.set(d.date, seen ? { date: d.date, spend: seen.spend + d.spend, conversions: seen.conversions + d.conversions } : { ...d });
  }
  return {
    ...(a.currency ? { currency: a.currency } : {}),
    ...sumTotals(a, b),
    roas: null,
    conversionEvent: a.conversionEvent === b.conversionEvent ? a.conversionEvent : null,
    daily: [...days.values()].sort((x, y) => (x.date < y.date ? -1 : 1)),
    ...(a.previous && b.previous ? { previous: sumTotals(a.previous, b.previous) } : {}),
    topCampaigns: topThree([...a.topCampaigns, ...b.topCampaigns]),
  };
}

/**
 * ENG-3926: an account that stopped still belongs to last week's total, or the change against last week is wrong. This
 * week's numbers stay as they are. As in mergeAdsWeeks, conversions of two different events have no common name.
 */
function addLastWeek(ads: ZomaAdsWeek, stopped: LastWeekOnly): ZomaAdsWeek {
  if (!ads.previous || (stopped.currency ?? '') !== (ads.currency ?? '')) return ads;
  const sameEvent = stopped.totals.conversions === 0 || stopped.conversionEvent === ads.conversionEvent;
  return { ...ads, previous: sumTotals(ads.previous, stopped.totals), conversionEvent: sameEvent ? ads.conversionEvent : null };
}

/**
 * One platform's answer from all of its ad accounts that were read. "No delivery" only when every account was read and
 * none delivered; accounts in the same currency are added together (the currency with most accounts is shown); accounts
 * that are not in the numbers are counted.
 * `extra.unreadable` = connected accounts that could not be read at all (expired or revoked); `extra.skipped` = usable
 * accounts beyond the per-platform limit (not checked: they never turn a result into "could not read").
 */
export function combinePlatformWeeks(platform: AdPlatform, results: PlatformWeek[], extra: { unreadable?: number; skipped?: number } = {}): PlatformWeek {
  const delivered = results.flatMap((r) => (r.status === 'delivered' ? [r.ads] : []));
  const unreadable = results.filter((r) => r.status === 'unreadable').length + (extra.unreadable ?? 0);
  const skipped = extra.skipped ?? 0;
  if (!delivered.length) {
    if (unreadable > 0) return { platform, status: 'unreadable' };
    return skipped > 0 ? { platform, status: 'no_delivery', notIncluded: skipped } : { platform, status: 'no_delivery' };
  }
  const groups = new Map<string, ZomaAdsWeek[]>();
  // X can leave the currency unknown, and two unknown ones may differ: such an account is never added to another.
  const groupOf = (ads: ZomaAdsWeek, i: number) => ads.currency ?? (platform === 'x_ads' ? `unknown ${i}` : '');
  delivered.forEach((ads, i) => groups.set(groupOf(ads, i), [...(groups.get(groupOf(ads, i)) ?? []), ads]));
  // Currencies cannot be compared, so the group with the most accounts wins (a tie goes to the one listed first).
  const biggest = [...groups.values()].sort((x, y) => y.length - x.length)[0];
  const stopped = results.flatMap((r) => (r.status === 'no_delivery' && r.lastWeek && (platform !== 'x_ads' || r.lastWeek.currency) ? [r.lastWeek] : []));
  const merged = stopped.reduce(addLastWeek, biggest.reduce((acc, w) => mergeAdsWeeks(acc, w)));
  const notIncluded = delivered.length - biggest.length + unreadable + skipped;
  return { platform, status: 'delivered', ads: notIncluded > 0 ? { ...merged, notIncluded } : merged };
}

/** Errors that will not fix themselves by the next tick: the connection or its permissions are the problem. */
export function isPermanentReadError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /expired or was revoked|expired or revoked|reconnect|no usable access token|permission|not authori[sz]ed|unauthori[sz]ed|invalid_grant|oauthexception|code 190\b|PERMISSION_DENIED|UNAUTHENTICATED|AUTHENTICATION_ERROR|invalid authentication credentials|CUSTOMER_NOT_ENABLED|HTTP 40[13]\b|status code 40[013]\b/i.test(msg);
}

const topThree = (list: TopCampaign[]): TopCampaign[] =>
  list.filter((c) => c.spend > 0).sort((a, b) => b.spend - a.spend).slice(0, 3);

async function metaWeek(account: any, accountId: string, win: AdsWindows): Promise<PlatformWeek> {
  const { runZomaAdsDaily, runZomaAdsReport } = await import('./zomaAdsReport');
  const daily = await runZomaAdsDaily(account, accountId, { since: win.prevSince, until: win.until });
  const base = { currency: daily.currency, conversionEvent: daily.conversion_event };
  const week = weekFromDaily(daily.rows, win, { ...base, topCampaigns: [] });
  if (!week) return noDelivery('meta', daily.rows, win, base);
  // Campaign ranking is a bonus: if it cannot be read the rest of the report still goes out.
  try {
    const report = await runZomaAdsReport(account, accountId, { level: 'campaign', since: win.since, until: win.until, ...(daily.conversion_event ? { conversion_event: daily.conversion_event } : {}) });
    week.topCampaigns = topThree(report.rows.map((r) => ({ name: r.campaign_name ?? '', spend: r.spend, conversions: r.conversions })));
  } catch (error) {
    console.error('[zoma-weekly-report] meta campaign breakdown skipped:', error instanceof Error ? error.message : error);
  }
  return { platform: 'meta', status: 'delivered', ads: week };
}

async function googleWeek(userId: string, customerId: string, win: AdsWindows): Promise<PlatformWeek> {
  const { googleAdsService } = await import('../services/googleAdsService');
  const rows: any[] = await googleAdsService.queryReporting(
    userId,
    customerId,
    `SELECT segments.date, customer.currency_code, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions FROM customer WHERE segments.date BETWEEN '${win.prevSince}' AND '${win.until}'`,
  );
  let currency: string | undefined;
  const daily: DailyInputRow[] = [];
  for (const r of rows ?? []) {
    const date = r?.segments?.date;
    if (typeof date !== 'string') continue;
    const m = r?.metrics ?? {};
    daily.push({ date, spend: num(m.costMicros ?? m.cost_micros) / 1_000_000, impressions: num(m.impressions), clicks: num(m.clicks), conversions: num(m.conversions) });
    currency = currency ?? r?.customer?.currencyCode ?? r?.customer?.currency_code;
  }
  const base = { currency, conversionEvent: null };
  const week = weekFromDaily(daily, win, { ...base, topCampaigns: [] });
  if (!week) return noDelivery('google_ads', daily, win, base);
  try {
    const camps: any[] = await googleAdsService.queryReporting(
      userId,
      customerId,
      `SELECT campaign.name, metrics.cost_micros, metrics.conversions FROM campaign WHERE segments.date BETWEEN '${win.since}' AND '${win.until}' AND metrics.cost_micros > 0 ORDER BY metrics.cost_micros DESC LIMIT 3`,
    );
    week.topCampaigns = topThree((camps ?? []).map((r) => ({ name: r?.campaign?.name ?? '', spend: num(r?.metrics?.costMicros ?? r?.metrics?.cost_micros) / 1_000_000, conversions: num(r?.metrics?.conversions) })));
  } catch (error) {
    console.error('[zoma-weekly-report] google campaign breakdown skipped:', error instanceof Error ? error.message : error);
  }
  return { platform: 'google_ads', status: 'delivered', ads: week };
}

const liDate = (iso: string) => {
  const [year, month, day] = iso.split('-').map(Number);
  return { year, month, day };
};
const liRowDate = (e: any): string | undefined => {
  const d = e?.dateRange?.start;
  if (!d || !Number.isFinite(d.year) || !Number.isFinite(d.month) || !Number.isFinite(d.day)) return undefined;
  return `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
};

/** LinkedIn adAnalytics DAILY rows (ACCOUNT pivot) as the report's daily series. Conversions = website conversions + lead form leads. */
export function linkedInDailyRows(elements: any[]): DailyInputRow[] {
  const rows: DailyInputRow[] = [];
  for (const e of elements ?? []) {
    const date = liRowDate(e);
    if (!date) continue;
    rows.push({
      date,
      spend: num(e.costInLocalCurrency),
      impressions: num(e.impressions),
      clicks: num(e.clicks),
      conversions: num(e.externalWebsiteConversions) + num(e.oneClickLeads),
    });
  }
  return rows;
}

const LINKEDIN_WEEK_FIELDS = ['impressions', 'clicks', 'costInLocalCurrency', 'externalWebsiteConversions', 'oneClickLeads', 'dateRange', 'pivotValues'];

/** ENG-3552: a success without a list is a failed read, not a week without delivery. */
function linkedInElements(data: any): any[] {
  const elements = Array.isArray(data) ? data : data?.elements;
  if (!Array.isArray(elements)) throw new Error('LinkedIn Ads analytics failed: the answer has no list');
  return elements;
}

async function linkedInWeek(ownerUserId: string, account: any, accountId: string, win: AdsWindows): Promise<PlatformWeek> {
  const [{ getFreshLinkedInAdsToken }, { getAdAnalytics }] = await Promise.all([
    import('../services/linkedInAdsCredentials'), import('../services/linkedInAdsService'),
  ]);
  const { accessToken } = await getFreshLinkedInAdsToken(ownerUserId, account);
  const r = await getAdAnalytics(accessToken, accountId, 'ACCOUNT', 'DAILY', { start: liDate(win.prevSince), end: liDate(win.until) }, LINKEDIN_WEEK_FIELDS);
  if (!r.success) {
    // The service's own text can carry LinkedIn's; only the status decides permanence (401/403: reconnect or not enabled).
    throw new Error(`LinkedIn Ads analytics failed: HTTP ${r.status ?? 0}`);
  }
  const elements = linkedInElements(r.data);
  const cfg: any = account?.config;
  const currency = typeof cfg?.currency === 'string' && cfg.currency.trim() ? cfg.currency.trim().toUpperCase() : undefined;
  const daily = linkedInDailyRows(elements);
  const base = { currency, conversionEvent: null };
  const week = weekFromDaily(daily, win, { ...base, topCampaigns: [] });
  if (!week) return noDelivery('linkedin_ads', daily, win, base);
  // Campaign ranking is a bonus, as for Meta and Google: if it cannot be read the rest of the report still goes out.
  try {
    const { listCampaigns } = await import('../services/linkedInAdsService');
    const camp = await getAdAnalytics(accessToken, accountId, 'CAMPAIGN', 'ALL', { start: liDate(win.since), end: liDate(win.until) }, LINKEDIN_CAMPAIGN_FIELDS);
    if (!camp.success) throw new Error(`HTTP ${camp.status ?? 0}`);
    const campElements = linkedInElements(camp.data);
    let names: any[] = [];
    if (campElements.length) {
      // ENG-3924: the default list leaves out ended and canceled campaigns. Read on their own, so a refusal costs only their names.
      const lists = await Promise.all([listCampaigns(accessToken, accountId), listCampaigns(accessToken, accountId, { status: 'COMPLETED,CANCELED' })]);
      names = lists.flatMap((list) => (list.success ? list.data?.elements ?? [] : []));
    }
    week.topCampaigns = linkedInTopCampaigns(campElements, names);
  } catch (error) {
    console.error('[zoma-weekly-report] linkedin campaign breakdown skipped:', error instanceof Error ? error.message : error);
  }
  return { platform: 'linkedin_ads', status: 'delivered', ads: week };
}

const LINKEDIN_CAMPAIGN_FIELDS = ['costInLocalCurrency', 'externalWebsiteConversions', 'oneClickLeads', 'pivotValues'];

const liCampaignId = (v: unknown): string | undefined => {
  const m = /(\d+)\s*$/.exec(String(v ?? ''));
  return m ? m[1] : undefined;
};

/**
 * LinkedIn adAnalytics CAMPAIGN-pivot elements as the report's top three campaigns by spend.
 * Conversions follow the daily series (website conversions + lead form leads). A campaign whose
 * name cannot be resolved is shown by its id, never dropped.
 */
export function linkedInTopCampaigns(elements: any[], campaigns: any[]): TopCampaign[] {
  const nameById = new Map<string, string>();
  for (const c of campaigns ?? []) {
    const id = liCampaignId(c?.id);
    if (id && typeof c?.name === 'string' && c.name.trim()) nameById.set(id, c.name.trim());
  }
  const byId = new Map<string, TopCampaign>();
  for (const e of elements ?? []) {
    const id = liCampaignId(Array.isArray(e?.pivotValues) ? e.pivotValues[0] : undefined);
    if (!id) continue;
    const row = byId.get(id) ?? { name: nameById.get(id) ?? `Campaign ${id}`, spend: 0, conversions: 0 };
    row.spend += num(e.costInLocalCurrency);
    row.conversions += num(e.externalWebsiteConversions) + num(e.oneClickLeads);
    byId.set(id, row);
  }
  return topThree([...byId.values()]);
}

// ---- X Ads -------------------------------------------------------------------------------------

const X_MICRO = 1_000_000;
const X_STATS_IDS_PER_CALL = 20;
/**
 * X scopes a stats request to one placement, and its totals match Ads Manager only when all three are read
 * and added together. An account that served only in Spotlight or Trend has nothing under ALL_ON_TWITTER.
 */
const X_STATS_PLACEMENTS = ['ALL_ON_TWITTER', 'SPOTLIGHT', 'TREND'] as const;
/**
 * Campaigns are listed 200 a page. Past this many pages the list is incomplete, and the read fails rather than
 * total a part of the account. Two pages (400 campaigns) is 20 batches x 3 windows x 3 placements = 180 stats
 * calls, inside X's 250 synchronous stats requests per user per 15 minutes.
 */
const X_CAMPAIGN_PAGES = 2;
/**
 * Stats calls one X user token may make in one pass over a user's accounts. X's limit of 250 per 15 minutes is per
 * user, not per ad account, so several accounts on one token share it. An account that does not fit in what is
 * left is not read: a retry would start from the first account again and run out at the same place.
 */
const X_STATS_CALLS_PER_TOKEN = 240;
/** One X request, body included. Without it a stalled X holds up the emails of every user after this one. */
const X_CALL_TIMEOUT_MS = 20_000;
/**
 * The X web conversions this email counts: purchases, sign-ups, downloads and custom events.
 * Site visits are left out (a page view is not a conversion on the other platforms either).
 */
const X_CONVERSION_METRICS = ['conversion_purchases', 'conversion_sign_ups', 'conversion_downloads', 'conversion_custom'];

const xSeriesAt = (series: unknown, i: number): number => (Array.isArray(series) ? num(series[i]) : 0);
/** One day's conversions from X's WEB_CONVERSION metrics; each is `{ metric: [...] }`. */
const xConversionsAt = (metrics: any, i: number): number =>
  X_CONVERSION_METRICS.reduce((sum, key) => sum + xSeriesAt(metrics?.[key]?.metric, i), 0);
const addDays = (iso: string, days: number) => isoDate(Date.parse(`${iso}T00:00:00Z`) + days * DAY_MS);

export interface XStatsWindow {
  /** First day of the window, YYYY-MM-DD. */
  start: string;
  /** The day after the window's last day. */
  end: string;
  /** X's synchronous stats response for that window, one batch of campaigns and one placement (granularity DAY, entity CAMPAIGN). */
  body: any;
}

/**
 * X Ads synchronous stats (granularity DAY, entity CAMPAIGN) as one row per campaign per day. Each metric is
 * one array with an entry per day of its window, oldest first; a null entry is a day with nothing. Spend
 * arrives in micros of the account currency.
 *
 * The account's numbers are the sum of its campaigns: X does not report spend, clicks or web conversions for
 * entity ACCOUNT (only some ENGAGEMENT metrics), so an account-level read would show zeros for all three.
 */
function xAdsCampaignDays(windows: XStatsWindow[]): Array<DailyInputRow & { campaignId?: string }> {
  const rows: Array<DailyInputRow & { campaignId?: string }> = [];
  for (const w of windows ?? []) {
    const days = eachDate(w.start, addDays(w.end, -1));
    for (const entity of Array.isArray(w.body?.data) ? w.body.data : []) {
      const metrics = entity?.id_data?.[0]?.metrics;
      if (!metrics || typeof metrics !== 'object') continue;
      const campaignId = typeof entity.id === 'string' ? entity.id : undefined;
      days.forEach((date, i) => {
        rows.push({
          campaignId,
          date,
          spend: xSeriesAt(metrics.billed_charge_local_micro, i) / X_MICRO,
          impressions: xSeriesAt(metrics.impressions, i),
          clicks: xSeriesAt(metrics.clicks, i),
          conversions: xConversionsAt(metrics, i),
        });
      });
    }
  }
  return rows;
}

/** The report's daily series: every campaign's day, to be added together by date. */
export function xAdsDailyRows(windows: XStatsWindow[]): DailyInputRow[] {
  return xAdsCampaignDays(windows).map(({ date, spend, impressions, clicks, conversions }) => ({ date, spend, impressions, clicks, conversions }));
}

/**
 * The report's top three campaigns by spend over [since, until], from the same per-day campaign stats the
 * totals come from. A campaign whose name cannot be resolved is shown by its id.
 */
export function xAdsTopCampaigns(windows: XStatsWindow[], campaigns: any[], since: string, until: string): TopCampaign[] {
  const nameById = new Map<string, string>();
  for (const c of campaigns ?? []) {
    if (typeof c?.id === 'string' && typeof c?.name === 'string' && c.name.trim()) nameById.set(c.id, c.name.trim());
  }
  const byId = new Map<string, TopCampaign>();
  for (const r of xAdsCampaignDays(windows)) {
    if (!r.campaignId || r.date < since || r.date > until) continue;
    const row = byId.get(r.campaignId) ?? { name: nameById.get(r.campaignId) ?? `Campaign ${r.campaignId}`, spend: 0, conversions: 0 };
    row.spend += r.spend;
    row.conversions += r.conversions;
    byId.set(r.campaignId, row);
  }
  return topThree([...byId.values()]);
}

/** The different currencies of these campaigns, undefined for one that names none. X gives a currency per campaign, not per account. */
const xCampaignCurrencies = (campaigns: any[]): Array<string | undefined> =>
  [...new Set(campaigns.map((c) => (typeof c?.currency === 'string' && c.currency.trim() ? c.currency.trim().toUpperCase() : undefined)))];

async function xAdsWeek(account: any, accountId: string, win: AdsWindows, statsCallsLeft: Map<string, number>): Promise<PlatformWeek> {
  const [{ xAdsRequest, xAdsRows, XAdsApiError }, { chunkDateRange }, { getXAdsCredentials }, { decryptPassword }] = await Promise.all([
    import('../services/xAdsClient'), import('./xAdsToolkitManifest'), import('../utils/secretsManager'), import('../utils/crypto'),
  ]);
  const cfg: any = account?.config;
  let token: string;
  let tokenSecret: string;
  try {
    token = decryptPassword(String(cfg?.access_token)).password;
    tokenSecret = decryptPassword(String(cfg?.access_token_secret)).password;
  } catch {
    // Permanent: the stored connection itself is the problem.
    throw new Error('The X Ads connection could not be read: reconnect X Ads.');
  }
  const app = await getXAdsCredentials();
  const credentials = { consumerKey: app.consumerKey, consumerSecret: app.consumerSecret, token, tokenSecret };
  const fetchImpl: XFetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(X_CALL_TIMEOUT_MS) });
  const acct = encodeURIComponent(accountId);
  // X's own text can say anything; only the status decides permanence (401/403: reconnect or no access).
  // An answer without a list is a failed read, not an account without campaigns or delivery (ENG-3555).
  const call = async (what: string, run: () => Promise<any>): Promise<any> => {
    try {
      const body = await run();
      xAdsRows(body);
      return body;
    } catch (error) {
      // `revokedToken`: X refuses the login itself, so noteLoginGone may mark the connection.
      const revokedToken = error instanceof XAdsApiError && error.status === 401
        && await (await import('./xAdsToolkitGateway')).defaultConfirmRevoked({ credentials, fetchImpl }) ? token : undefined;
      if (error instanceof XAdsApiError) throw Object.assign(new Error(`X Ads ${what} failed: HTTP ${error.status}`), { revokedToken });
      throw error;
    }
  };

  // Every campaign, deleted ones too: a campaign removed during the week still spent in it. An incomplete
  // list fails the read, because totals from a part of the account would be wrong.
  const campaigns: any[] = [];
  let cursor: string | undefined;
  for (let page = 0; ; page += 1) {
    if (page >= X_CAMPAIGN_PAGES) throw new Error(`X Ads campaigns: more than ${campaigns.length} campaigns, too many to total for this email`);
    const body = await call('campaigns', () =>
      xAdsRequest({ credentials, fetchImpl, path: `/accounts/${acct}/campaigns`, query: { count: 200, with_deleted: true, ...(cursor ? { cursor } : {}) } }));
    campaigns.push(...body.data);
    cursor = typeof body?.next_cursor === 'string' && body.next_cursor ? body.next_cursor : undefined;
    if (!cursor) break;
  }
  const ids = campaigns.map((c) => c?.id).filter((id): id is string => typeof id === 'string' && !!id);
  if (!ids.length) return { platform: 'x_ads', status: 'no_delivery' };

  // Both weeks, per campaign batch and placement, in the windows X's synchronous stats endpoint accepts. Each
  // placement's answer is one more set of rows for the same dates, so the totals add them. Sequential: X
  // rate-limits stats per user.
  const dateWindows = chunkDateRange(win.prevSince, addDays(win.until, 1));
  const needed = Math.ceil(ids.length / X_STATS_IDS_PER_CALL) * dateWindows.length * X_STATS_PLACEMENTS.length;
  const left = statsCallsLeft.get(token) ?? X_STATS_CALLS_PER_TOKEN;
  if (needed > left) {
    console.error(`[zoma-weekly-report] x_ads account not read: it needs ${needed} stats calls and ${left} are left for this X login in this pass`);
    return { platform: 'x_ads', status: 'unreadable' };
  }
  const windows: XStatsWindow[] = [];
  for (let i = 0; i < ids.length; i += X_STATS_IDS_PER_CALL) {
    for (const w of dateWindows) {
      for (const placement of X_STATS_PLACEMENTS) {
        // Charged per attempt, so an account that fails early leaves the rest of its share to the next one.
        statsCallsLeft.set(token, (statsCallsLeft.get(token) ?? X_STATS_CALLS_PER_TOKEN) - 1);
        const body = await call('stats', () =>
          xAdsRequest({
            credentials,
            fetchImpl,
            path: `/stats/accounts/${acct}`,
            query: { entity: 'CAMPAIGN', entity_ids: ids.slice(i, i + X_STATS_IDS_PER_CALL), granularity: 'DAY', metric_groups: ['ENGAGEMENT', 'BILLING', 'WEB_CONVERSION'], placement, start_time: w.start, end_time: w.end },
          }));
        windows.push({ ...w, body });
      }
    }
  }
  const spent = new Set(xAdsCampaignDays(windows).filter((r) => r.spend > 0).map((r) => r.campaignId));
  const currencies = xCampaignCurrencies(spent.size ? campaigns.filter((c) => spent.has(c?.id)) : campaigns);
  if (spent.size && new Set(currencies.filter(Boolean)).size > 1) {
    console.error('[zoma-weekly-report] x_ads account not read: its campaigns spent in more than one currency');
    return { platform: 'x_ads', status: 'unreadable' };
  }
  const currency = currencies.length === 1 ? currencies[0] : undefined;
  const daily = xAdsDailyRows(windows);
  const base = { currency, conversionEvent: null };
  const week = weekFromDaily(daily, win, { ...base, topCampaigns: xAdsTopCampaigns(windows, campaigns, win.since, win.until) });
  if (!week) return noDelivery('x_ads', daily, win, base);
  return { platform: 'x_ads', status: 'delivered', ads: week };
}

/**
 * ENG-3626: the email sends the reader of an unreadable account to zoma_status, which offers a reconnect only for a marked
 * connection. So a read that failed because the login is gone marks it, by the same rules as a failed tool call. Never throws.
 */
async function noteLoginGone(platform: AdPlatform, error: unknown, userId: string, account: ConnectedAccount & { userId?: string }): Promise<void> {
  if (platform === 'google_ads') {
    // Asks Google about this row's own login: the failed read may have used another saved copy of the same ad account.
    await (await import('./googleAdsLogin')).assertGoogleLoginAlive(userId, account, { accessError: (message) => new Error(message) }).catch(() => undefined);
  }
  else if (platform === 'meta') await (await import('./metaLogin')).noteMetaLoginGone(error, userId, async () => account);
  else if (platform === 'linkedin_ads' && (error as { loginGone?: boolean } | null)?.loginGone) {
    await (await import('./linkedInAdsToolkitGateway')).markLinkedInLoginGone(String(account.userId ?? userId), account);
  }
  else if (platform === 'x_ads') {
    const token = (error as { revokedToken?: string } | null)?.revokedToken;
    if (!token) return;
    const owner = String(account.userId ?? userId);
    try {
      const { getAccountsByUserId } = await import('../services/connectedAccountsDb');
      await (await import('./xAdsToolkitGateway')).markXLoginRevoked(owner, await getAccountsByUserId(owner), account, token);
    } catch (e) {
      console.error('[zoma-weekly-report] could not mark the X Ads connection as revoked:', e instanceof Error ? e.message : e);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Production wiring
// ---------------------------------------------------------------------------------------------

/**
 * The claim row lives in the loop-events table, whose name is the same in EVERY environment while the users are
 * cloned into dev: a claim written by a non-production deployment must never be mistaken for production's.
 */
export function claimKey(userId: string, week: string, env: NodeJS.ProcessEnv = process.env): string {
  return `${env.NODE_ENV === 'production' ? '' : 'nonprod#'}${userId}#${week}`;
}

export const defaultZomaWeeklyReportDeps: ZomaWeeklyReportDeps = {
  config: () => getZomaWeeklyReportConfig(),
  async listUsers() {
    const { defaultScoreboardDeps } = await import('../services/zomaScoreboard');
    return defaultScoreboardDeps().listZomaUsers();
  },
  async freshRecipient(userId) {
    const { userDb } = await import('../services/db');
    const user = await userDb.getUserByIdConsistent(userId);
    if (user?.isActive === false) return undefined; // ENG-3625: frozen
    return user?.email ? { email: user.email, optedOut: !!user.zomaWeeklyReportOptOutAt } : undefined;
  },
  hasClaimed: (userId, week) => hasZomaFunnelRow(userId, 'weekly_report_claimed', claimKey(userId, week)),
  claim: (userId, week) => recordZomaBillingFunnel({ userId, step: 'weekly_report_claimed', dedupeKey: claimKey(userId, week) }),
  // Only the Zoma toolkit's rows: Emma's own MCP writes the same event type with product 'emma_mcp'.
  getUsageByUser: (range) => getMcpUsageByUser(range, { product: 'zoma' }),
  async getAdsWeeks(userId, win, opts) {
    const [{ getAccountsByUserIdIncludingOrgShared }, { META_PROVIDER, GOOGLE_ADS_PROVIDER, LINKEDIN_ADS_PROVIDER, X_ADS_PROVIDER, googleToolkitEnabled }] = await Promise.all([
      import('../services/connectedAccountsDb'), import('./zomaProviders'),
    ]);
    const now = Date.now();
    const accounts = await getAccountsByUserIdIncludingOrgShared(userId);
    const weeks: PlatformWeek[] = [];
    // Every usable account of the platform (up to a few) is read: Zoma picks one by spend (Meta) or refuses as ambiguous
    // (Google), so "the first one" would be wrong. Same-currency accounts are added together.
    const read = async (platform: AdPlatform, provider: typeof META_PROVIDER, run: (account: any, id: string) => Promise<PlatformWeek>) => {
      const connected = accounts.filter((a) => provider.isAdAccount(a));
      if (!connected.length) return;
      const usable = connected.filter((a) => provider.isUsable(a, now));
      // The same ad account can be stored more than once (legacy records, org-shared copies): read it once.
      const seen = new Set<string>();
      const unique = usable
        .map((account) => ({ account, id: provider.accountIds(account)[0] }))
        .filter((t): t is { account: typeof t.account; id: string } => !!t.id && !seen.has(t.id) && !!seen.add(t.id));
      const targets = unique.slice(0, MAX_ACCOUNTS_PER_PLATFORM);
      // Connected but expired/revoked: say so, rather than claiming nothing is connected.
      if (!targets.length) {
        weeks.push({ platform, status: 'unreadable' });
        return;
      }
      const results: PlatformWeek[] = [];
      for (const t of targets) {
        try {
          results.push(await run(t.account, t.id));
        } catch (error) {
          await noteLoginGone(platform, error, userId, t.account);
          // Transient: let the next hourly tick try again, until the window's last tick.
          if (!opts.final && !isPermanentReadError(error)) throw error;
          console.error(`[zoma-weekly-report] ${platform} read failed:`, error instanceof Error ? error.message : error);
          results.push({ platform, status: 'unreadable' });
        }
      }
      // Expired accounts could not be read, unless another copy of the same ad account has a working login (ENG-3806).
      const lost = new Set(connected.filter((a) => !usable.includes(a)).map((a) => provider.accountIds(a)[0] ?? a).filter((id) => typeof id !== 'string' || !seen.has(id)));
      // Usable ones beyond the limit were simply not checked.
      weeks.push(combinePlatformWeeks(platform, results, { unreadable: lost.size, skipped: unique.length - targets.length }));
    };
    await read('meta', META_PROVIDER, (a, id) => metaWeek(a, id, win));
    // The Google toolkit is dark until its flag is on: no Google section (and no "run zoma_status" advice) before then.
    if (googleToolkitEnabled()) await read('google_ads', GOOGLE_ADS_PROVIDER as typeof META_PROVIDER, (_a, id) => googleWeek(userId, id, win));
    // LinkedIn is read whatever the Zoma LinkedIn toolkit flag says: the account may have been connected in AgentWeb,
    // and reporting only needs the stored r_ads_reporting connection. An org-shared account refreshes on its owner.
    await read('linkedin_ads', LINKEDIN_ADS_PROVIDER as typeof META_PROVIDER, (a, id) => withLinkedInRequestTimeout(() => linkedInWeek(String(a?.userId ?? userId), a, id, win)));
    // X Ads is read whatever the Zoma X flag says, like LinkedIn: a connected X account never reads as "no ad account is connected".
    const xStatsCallsLeft = new Map<string, number>();
    await read('x_ads', X_ADS_PROVIDER as typeof META_PROVIDER, (a, id) => xAdsWeek(a, id, win, xStatsCallsLeft));
    return weeks;
  },
  async sendEmail(to, subject, text, html, headers) {
    const { emailService } = await import('../services/emailService');
    return emailService.sendZomaEmail(to, subject, text, html, headers);
  },
  backendUrl: getBackendUrl,
  secret: () => getJwtSecret(),
  now: () => Date.now(),
  async hasMeasurementSchedule(userId) {
    const { hasActiveReportSchedule } = await import('./zomaReportSchedule');
    return hasActiveReportSchedule(userId);
  },
};
