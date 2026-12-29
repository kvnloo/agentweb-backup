/**
 * ENG-2916 (slice 1) — Zoma "beyond Meta" health reads for external agents.
 *
 * Meta's own ads MCP does not tell an agent that an ad set is still in the learning phase
 * or that the ad account is disabled / in a payment grace period / near its spend cap.
 * Slashy burned budget editing ad sets mid-learning and lost an account without noticing.
 * These two read-only tools surface that state in plain, labelled fields:
 *
 *   meta_account_health   account_status, disable_reason, spend cap / amount spent (major units)
 *   meta_learning_phase   per ad set learning_stage_info (LEARNING / SUCCESS / FAIL)
 *   meta_optimization_event_check   (ENG-2917) per ad set: is the event it optimizes for
 *                         arriving, and often enough to exit learning (7-day ad-set insights)
 *
 * ENG-3030 (slice 2) adds one Meta-parity read on the same account node:
 *
 *   ads_get_opportunity_score   Meta's 0-100 opportunity score and its recommendations
 *
 * Reads only: no preview, no write gate, no new storage. The ad account is resolved by the
 * gateway with the same ownership rule as every other toolkit call, and Graph reads go
 * through the account's own `act_<id>` node/edge, so a caller cannot read a foreign account.
 * Definitions and summarizers are pure; the Graph read is injected (defaults load
 * agentModeService lazily so the manifest never imports the service graph).
 */

import { redactMetaToken } from '../utils/metaReadErrorClass';
import { metaFailureReason } from '../utils/metaErrorDetail';
import { MetaToolkitRefusal } from './metaToolkitErrors';
import { INSIGHTS_FAMILY_BY_OPTIMISATION, resolveOptimisationEvent } from '../services/metaOptimisationCoverage';
import { collapseActions, type ConversionFamily } from '../utils/metaActionFamilies';

export const META_HEALTH_TOOL_NAMES = ['meta_account_health', 'meta_learning_phase', 'meta_optimization_event_check', 'ads_get_opportunity_score'] as const;
export type MetaHealthToolName = (typeof META_HEALTH_TOOL_NAMES)[number];

export function isMetaHealthTool(name: string): name is MetaHealthToolName {
  return (META_HEALTH_TOOL_NAMES as readonly string[]).includes(name);
}

export const META_HEALTH_TOOL_DEFINITIONS = [
  {
    name: 'meta_account_health',
    description:
      'Read-only health check of the Meta ad account: whether it can deliver (account_status), why it is disabled if it is (disable_reason), ' +
      'and the account spending limit (spend_cap, amount_spent, remaining, in MAJOR currency units). Returns warnings when ads cannot deliver ' +
      'or the spending limit is nearly used. Call before launching or scaling spend, and when delivery stops unexpectedly.',
    inputSchema: {
      type: 'object',
      properties: { account_id: { type: 'string', description: 'Optional Meta ad account id; defaults to the only connected account.' } },
      additionalProperties: false,
    },
  },
  {
    name: 'meta_learning_phase',
    description:
      'Read-only learning-phase status for every ad set in the account (or one campaign): LEARNING, SUCCESS (exited learning) or FAIL ("learning limited"). ' +
      'Significant edits (budget, bid, targeting, creative, pausing) to an ad set in LEARNING reset learning and waste spend, so check this before changing a live ad set.',
    inputSchema: {
      type: 'object',
      properties: {
        account_id: { type: 'string', description: 'Optional Meta ad account id; defaults to the only connected account.' },
        campaign_id: { type: 'string', description: 'Optional: only ad sets of this campaign.' },
        include_inactive: { type: 'boolean', description: 'Include paused/archived ad sets (default false: delivering ad sets only).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'meta_optimization_event_check',
    description:
      'Read-only check of the event each ad set optimizes for. It reads the active ad sets of the account or of one campaign (paused and archived ones too ' +
      'with include_inactive; the first 200 only). For each ad set it can judge, it returns the last-7-days spend and how many of those conversions Meta ' +
      "attributed to the ad set. Warns when an ad set spent and got none, or fewer than about 50 in 7 days (Meta's guidance for leaving learning). Ad sets it " +
      'cannot judge (no spend, no website or app conversion event such as lead-form ads, another optimization goal, a custom conversion or event, or a count it ' +
      'cannot rely on) are returned as not_judged. Call before scaling spend and when results drop.',
    inputSchema: {
      type: 'object',
      properties: {
        account_id: { type: 'string', description: 'Optional Meta ad account id; defaults to the only connected account.' },
        campaign_id: { type: 'string', description: 'Optional: only ad sets of this campaign.' },
        include_inactive: { type: 'boolean', description: 'Include paused/archived ad sets (default false: delivering ad sets only).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ads_get_opportunity_score',
    description:
      "Read-only: Meta's opportunity score for the ad account (0-100, how closely the account follows Meta's own performance recommendations) " +
      'and the recommendations behind it. Each recommendation has its type, the campaigns / ad sets / ads it applies to (object_ids), ' +
      "Meta's estimated score gain (opportunity_score_lift), Meta's explanation when it gives one, and an Ads Manager link. " +
      'These are Meta suggestions, not instructions: this tool applies nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        account_id: { type: 'string', description: 'Optional Meta ad account id; defaults to the only connected account.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum recommendations to return (default 50).' },
      },
      additionalProperties: false,
    },
  },
];

// https://developers.facebook.com/docs/marketing-api/reference/ad-account/ (account_status, disable_reason)
export const ACCOUNT_STATUS: Record<number, string> = {
  1: 'ACTIVE', 2: 'DISABLED', 3: 'UNSETTLED', 7: 'PENDING_RISK_REVIEW', 8: 'PENDING_SETTLEMENT',
  9: 'IN_GRACE_PERIOD', 100: 'PENDING_CLOSURE', 101: 'CLOSED', 201: 'ANY_ACTIVE', 202: 'ANY_CLOSED',
};
const DISABLE_REASON: Record<number, string> = {
  0: 'NONE', 1: 'ADS_INTEGRITY_POLICY', 2: 'ADS_IP_REVIEW', 3: 'RISK_PAYMENT', 4: 'GRAY_ACCOUNT_SHUT_DOWN',
  5: 'ADS_AFC_REVIEW', 6: 'BUSINESS_INTEGRITY_RAR', 7: 'PERMANENT_CLOSE', 8: 'UNUSED_RESELLER_ACCOUNT',
  9: 'UNUSED_ACCOUNT', 10: 'UMBRELLA_AD_ACCOUNT', 11: 'BUSINESS_MANAGER_INTEGRITY_POLICY',
  12: 'MISREPRESENTED_AD_ACCOUNT', 13: 'AOAB_DESHARE_LEGAL_ENTITY', 14: 'CTX_THREAD_REVIEW', 15: 'COMPROMISED_AD_ACCOUNT',
};
/** Currencies Meta bills without a minor unit (offset 1); everything else is cents (offset 100). */
const ZERO_DECIMAL = new Set(['CLP', 'COP', 'CRC', 'HUF', 'ISK', 'IDR', 'JPY', 'KRW', 'PYG', 'TWD', 'VND']);
export const SPEND_CAP_WARN_RATIO = 0.9;

export const ACCOUNT_FIELDS = 'id,name,currency,account_status,disable_reason,spend_cap,amount_spent';
export const ADSET_FIELDS = 'id,name,campaign_id,effective_status,learning_stage_info';

function toMajor(minor: unknown, currency: string): number | null {
  if (minor === undefined || minor === null || minor === '') return null;
  const n = Number(minor);
  if (!Number.isFinite(n)) return null;
  return ZERO_DECIMAL.has(currency.toUpperCase()) ? n : Math.round(n) / 100;
}

export function summarizeAccountHealth(raw: any) {
  const currency = String(raw?.currency ?? '').toUpperCase();
  const statusCode = Number(raw?.account_status);
  const reasonCode = Number(raw?.disable_reason ?? 0);
  const status = ACCOUNT_STATUS[statusCode] ?? `UNKNOWN_${raw?.account_status}`;
  const disableReason = DISABLE_REASON[reasonCode] ?? `UNKNOWN_${raw?.disable_reason}`;
  // Meta reports spend_cap "0" (or nothing) when no account spending limit is set.
  const capMajor = toMajor(raw?.spend_cap, currency);
  const spendCap = capMajor && capMajor > 0 ? capMajor : null;
  const amountSpent = toMajor(raw?.amount_spent, currency);
  const remaining = spendCap !== null && amountSpent !== null ? Math.max(0, Math.round((spendCap - amountSpent) * 100) / 100) : null;

  // IN_GRACE_PERIOD (9): a payment failed, Meta keeps delivering while it retries the charge.
  const inGracePeriod = statusCode === 9;
  const canDeliver = statusCode === 1 || inGracePeriod;
  const warnings: string[] = [];
  if (inGracePeriod) {
    warnings.push('Ad account is IN_GRACE_PERIOD: a payment failed. Ads still deliver for now, but delivery stops if the balance is not paid; fix the payment method in Meta Billing.');
  }
  if (!canDeliver) {
    warnings.push(
      `Ad account is ${status}${reasonCode ? ` (reason: ${disableReason})` : ''}; ads will not deliver. ` +
        'Do not create or activate ads until it is resolved in Meta Business Settings / Account Quality.',
    );
  }
  if (spendCap !== null && amountSpent !== null) {
    if (amountSpent >= spendCap) warnings.push('Account spending limit is reached; all ads in this account are stopped until it is raised or reset.');
    else if (amountSpent >= spendCap * SPEND_CAP_WARN_RATIO) warnings.push(`Account spending limit is ${Math.round((amountSpent / spendCap) * 100)}% used; delivery stops when it is reached.`);
  }
  return {
    account_id: String(raw?.id ?? ''),
    name: raw?.name,
    currency,
    can_deliver: canDeliver,
    account_status: status,
    disable_reason: disableReason,
    spend_cap: spendCap,
    amount_spent: amountSpent,
    remaining,
    warnings,
  };
}

const LEARNING_STATUSES = new Set(['LEARNING', 'SUCCESS', 'FAIL']);

export function summarizeLearningPhase(adSets: any[]) {
  const rows = (adSets ?? []).map((a) => {
    const info = a?.learning_stage_info;
    const rawStatus = String(info?.status ?? '').toUpperCase();
    const learning = LEARNING_STATUSES.has(rawStatus) ? rawStatus : 'UNKNOWN';
    const lastEdit = Number(info?.last_sig_edit_ts);
    return {
      ad_set_id: String(a?.id ?? ''),
      name: a?.name,
      campaign_id: a?.campaign_id,
      effective_status: a?.effective_status,
      learning_status: learning,
      ...(info?.conversions !== undefined ? { conversions_in_window: Number(info.conversions) } : {}),
      ...(Number.isFinite(lastEdit) && lastEdit > 0 ? { last_significant_edit: new Date(lastEdit * 1000).toISOString() } : {}),
      note:
        learning === 'LEARNING'
          ? 'In learning: avoid significant edits (budget, bid, targeting, creative, pause) until it exits, or learning restarts.'
          : learning === 'FAIL'
            ? 'Learning limited: not getting enough optimization events. Consider consolidating ad sets, a broader audience, a higher budget or a higher-funnel optimization event.'
            : learning === 'SUCCESS'
              ? 'Exited learning; delivery is stable.'
              : 'Meta returned no learning status (often paused, new without delivery, or not optimizing for conversions).',
    };
  });
  const count = (s: string) => rows.filter((r) => r.learning_status === s).length;
  return {
    ad_sets: rows,
    summary: { total: rows.length, learning: count('LEARNING'), success: count('SUCCESS'), learning_limited: count('FAIL'), unknown: count('UNKNOWN') },
  };
}

/**
 * Meta's learning-phase guidance: an ad set needs about 50 optimization events within 7 days
 * to exit learning. https://www.facebook.com/business/help/112167992830700
 */
export const LEARNING_EVENTS_PER_WEEK = 50;
export const OPTIMIZATION_WINDOW = 'last_7d';
/**
 * One adsets read carries each ad set's own 7-day insights. Ad-set insights are the evidence,
 * not the pixel /stats edge: a pixel-wide count would let a busy sibling ad set vouch for
 * this one. `conversions` is read too, because Meta lists Schedule, Submit application,
 * Contact and Subscribe there and not under `actions` (ENG-3917).
 */
export const OPTIMIZATION_ADSET_FIELDS =
  `id,name,campaign_id,effective_status,optimization_goal,promoted_object,insights.date_preset(${OPTIMIZATION_WINDOW}){spend,actions,conversions}`;

/**
 * Optimization goals that deliver against the promoted conversion event. Other goals (for
 * example LINK_CLICKS on a conversions campaign) may still carry a promoted_object, but Meta
 * does not optimize toward that event, so its volume says nothing about delivery.
 */
export const CONVERSION_OPTIMIZATION_GOALS = new Set(['OFFSITE_CONVERSIONS', 'VALUE']);

type OptimizationVerdict = 'ok' | 'low_volume' | 'no_events' | 'not_judged';

export interface OptimizationEventRow {
  ad_set_id: string;
  name?: string;
  campaign_id?: string;
  effective_status?: string;
  optimization_goal?: string;
  optimization_event?: string;
  pixel_id?: string;
  /** Present only when the ad set was judged. */
  spend_7d?: number;
  events_7d?: number;
  verdict: OptimizationVerdict;
  note: string;
}

/** Pure. Meta names these `schedule_total`; the `_website` and `_mobile_app` rows beside it are parts of that total. */
const conversionsTotal = (conversions: unknown, family: string): number => {
  const row = Array.isArray(conversions) ? conversions.find((x) => x?.action_type === `${family}_total`) : undefined;
  const n = Number(row?.value);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

const hasAppEvents = (actions: unknown): boolean =>
  Array.isArray(actions) &&
  actions.some((x) => typeof x?.action_type === 'string' && x.action_type.startsWith('app_custom_event.') && Number(x.value) > 0);

/**
 * Pure. An ad set that cannot be judged is `not_judged` with the reason and carries no
 * events_7d at all: "we could not count" must never read as "zero arrived".
 */
export function summarizeOptimizationEvents(adSets: any[]) {
  const rows = (Array.isArray(adSets) ? adSets : []).filter((a) => a && typeof a === 'object').map((a): OptimizationEventRow => {
    const promoted = a.promoted_object && typeof a.promoted_object === 'object' ? a.promoted_object : null;
    const resolved = resolveOptimisationEvent(promoted);
    // Meta may send the custom conversion's id with no event type, or beside a standard one (PURCHASE), whose count is of every purchase.
    const customConversion = !!promoted?.custom_conversion_id;
    const base = {
      ad_set_id: String(a.id ?? ''),
      name: a.name,
      campaign_id: a.campaign_id,
      effective_status: a.effective_status,
      ...(a.optimization_goal ? { optimization_goal: a.optimization_goal } : {}),
      ...(resolved.kind === 'resolved' && !customConversion ? { optimization_event: resolved.expectedEventName } : {}),
      ...(promoted?.pixel_id ? { pixel_id: String(promoted.pixel_id) } : {}),
    };
    const notJudged = (note: string): OptimizationEventRow => ({ ...base, verdict: 'not_judged', note });

    const goal = typeof a.optimization_goal === 'string' ? a.optimization_goal.toUpperCase() : '';
    if (goal && !CONVERSION_OPTIMIZATION_GOALS.has(goal) && (resolved.kind !== 'none' || customConversion)) {
      return notJudged(`Optimizes for ${goal}, not for its promoted conversion event, so that event's volume does not apply to this ad set.`);
    }
    if (customConversion || resolved.kind === 'ignored') {
      return notJudged('Optimizes for a custom conversion. Meta insights do not report it under a standard event, so it is not counted here; check it in Events Manager.');
    }
    if (resolved.kind === 'none') return notJudged('This ad set has no website or app conversion event set, so this check does not count its results.');
    if (resolved.kind === 'unrecognised') return notJudged(`Optimization event type ${resolved.key} is not one this check can count.`);
    const family = resolved.custom ? undefined : INSIGHTS_FAMILY_BY_OPTIMISATION[resolved.key];
    if (!family) {
      return notJudged(`This check does not count ${resolved.expectedEventName}; check it in Events Manager.`);
    }
    const row = Array.isArray(a.insights?.data) ? a.insights.data[0] : undefined;
    const spend = Number(row?.spend);
    if (!row || !Number.isFinite(spend) || spend <= 0) {
      return notJudged('No spend in the last 7 days, so there is nothing to judge yet.');
    }
    // The larger of the two lists, never their sum: an event in both is the same conversions.
    const events = Math.max(collapseActions(row.actions).get(family as ConversionFamily)?.total ?? 0, conversionsTotal(row.conversions, family));
    // Meta may report app conversions only as app_custom_event.* (for example fb_mobile_purchase),
    // which the shared family map does not count, so a low count here could be an undercount.
    if (events < LEARNING_EVENTS_PER_WEEK && hasAppEvents(row.actions)) {
      return notJudged(`Meta reported app events for this ad set, which this check does not count, so its ${resolved.expectedEventName} total may be incomplete; check it in Events Manager.`);
    }
    const counted = { ...base, spend_7d: spend, events_7d: events };
    const event = resolved.expectedEventName;
    if (events === 0) {
      return {
        ...counted,
        verdict: 'no_events',
        note: `Spent in the last 7 days with no ${event} conversions attributed to this ad set. Possible causes: too little delivery so far, reporting delay, ${event} not firing, or the wrong event to optimize for.`,
      };
    }
    if (events < LEARNING_EVENTS_PER_WEEK) {
      return {
        ...counted,
        verdict: 'low_volume',
        note: `${events} ${event} conversions in 7 days. Meta needs about ${LEARNING_EVENTS_PER_WEEK} per ad set per week to exit learning; consider a more frequent event, a larger budget or audience, or fewer ad sets.`,
      };
    }
    return { ...counted, verdict: 'ok', note: `${events} ${event} conversions in 7 days.` };
  });
  const count = (v: OptimizationVerdict) => rows.filter((r) => r.verdict === v).length;
  return {
    ad_sets: rows,
    summary: { total: rows.length, ok: count('ok'), low_volume: count('low_volume'), no_events: count('no_events'), not_judged: count('not_judged') },
    warnings: rows
      .filter((r) => r.verdict === 'no_events' || r.verdict === 'low_volume')
      .map((r) => `Ad set ${r.name ? `"${r.name}" (${r.ad_set_id})` : r.ad_set_id}: ${r.note}`),
  };
}

/**
 * ENG-3030. Meta "Opportunity Score and Recommendations":
 * https://developers.facebook.com/documentation/ads-commerce/marketing-api/overview/performance-recommendations
 *   act_<id>?fields=opportunity_score   "provided as a field of an ad account", 0-100
 *   act_<id>/recommendations            documented with no fields / limit parameter; answers
 *                                       { data: [{ recommendations: [...] }] }
 * The edge is called exactly as documented (no parameters) and `limit` is applied here.
 * recommendation_signature (the perishable handle for Meta's apply call) comes back in that
 * response and is deliberately not passed on: Zoma has no apply path, so it would be an
 * unusable write handle in a read result.
 */
export const OPPORTUNITY_SCORE_FIELDS = 'opportunity_score';
export const DEFAULT_RECOMMENDATIONS = 50;
export const MAX_RECOMMENDATIONS = 100;
const OPPORTUNITY_SCORE_ARGS = new Set(['account_id', 'limit']);

function finiteOrNull(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Throws before any Graph read when an argument is unknown or malformed; returns the limit. */
export function parseOpportunityScoreArgs(args: any): number {
  if (args !== undefined && args !== null && (typeof args !== 'object' || Array.isArray(args))) {
    throw new MetaToolkitRefusal('Arguments must be an object.');
  }
  const unknown = Object.keys(args ?? {}).filter((k) => !OPPORTUNITY_SCORE_ARGS.has(k));
  if (unknown.length) throw new MetaToolkitRefusal(`Unknown argument(s): ${unknown.join(', ')}. Allowed: account_id, limit.`);
  if (args?.limit === undefined) return DEFAULT_RECOMMENDATIONS;
  if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > MAX_RECOMMENDATIONS) {
    throw new MetaToolkitRefusal(`limit must be an integer from 1 to ${MAX_RECOMMENDATIONS}.`);
  }
  return args.limit;
}

export function summarizeOpportunityScore(accountId: string, account: any, edge: any, limit: number) {
  const data: any[] = Array.isArray(edge?.data) ? edge.data : [];
  // Documented shape is grouped ({ recommendations: [...] } per row; the business-level edge adds
  // opportunity_score to the row). A flat list is accepted too rather than silently dropped.
  const flat = data.flatMap((row) => (Array.isArray(row?.recommendations) ? row.recommendations : [row]))
    .filter((row) => row && typeof row === 'object' && !Array.isArray(row));
  const all = flat.map((r) => {
    const content = r.recommendation_content && typeof r.recommendation_content === 'object' ? r.recommendation_content : {};
    const lift = finiteOrNull(r.opportunity_score_lift ?? content.opportunity_score_lift);
    return {
      type: typeof r.type === 'string' ? r.type : 'UNKNOWN',
      object_ids: Array.isArray(r.object_ids) ? r.object_ids.map((id: unknown) => String(id)) : [],
      opportunity_score_lift: lift,
      ...(content.lift_estimate !== undefined && content.lift_estimate !== null ? { lift_estimate: String(content.lift_estimate) } : {}),
      ...(typeof content.body === 'string' && content.body ? { body: content.body } : {}),
      ...(typeof r.url === 'string' && r.url ? { url: r.url } : {}),
    };
  });
  const recommendations = all.slice(0, limit);
  const groupedScore = data.find((row) => row && typeof row === 'object' && row.opportunity_score !== undefined)?.opportunity_score;
  const score = finiteOrNull(account?.opportunity_score ?? groupedScore);
  const truncated = all.length > limit || Boolean(edge?.paging?.next);
  return {
    account_id: accountId,
    opportunity_score: score,
    recommendations,
    summary: { returned: recommendations.length },
    ...(score === null ? { note: 'Meta returned no opportunity score for this ad account (it is not available on every account).' } : {}),
    ...(truncated ? { truncated: true, truncated_note: `Only the first ${recommendations.length} recommendations are returned; Meta has more.` } : {}),
  };
}

export type MetaHealthEdge = '' | 'adsets' | 'recommendations';

export interface MetaHealthDeps {
  /** GET act_<accountId> (path '') or an act_<accountId>/<edge>, ownership-scoped by the account node. */
  readAccountGraph: (userId: string, accountId: string, edge: MetaHealthEdge, params: Record<string, string>) => Promise<any>;
}

const defaultDeps: MetaHealthDeps = {
  readAccountGraph: async (userId, accountId, edge, params) => {
    const { agentModeService } = await import('../services/agentModeService');
    return agentModeService.readToolkitMetaAccountGraph(userId, accountId, edge, params);
  },
};

const MAX_ADSETS = 200;
/** Meta leaves archived ad sets out of a list unless they are asked for by status, so include_inactive names every status but DELETED. */
const NOT_DELETED = ['ACTIVE', 'PAUSED', 'CAMPAIGN_PAUSED', 'ARCHIVED', 'IN_PROCESS', 'WITH_ISSUES'];

export async function runMetaHealthTool(
  name: MetaHealthToolName,
  userId: string,
  accountId: string,
  args: any,
  deps: MetaHealthDeps = defaultDeps,
) {
  // Graph errors are re-thrown as a refusal with Meta's own message only (never the request).
  const isList = (body: any) => Array.isArray(body?.data);
  const read = async (edge: MetaHealthEdge, params: Record<string, string>, readable: (body: any) => boolean = isList) => {
    try {
      const body = await deps.readAccountGraph(userId, accountId, edge, params);
      // ENG-3608: an answer without what was asked for is a failed read, not "cannot deliver" or "none".
      if (!readable(body)) {
        const message = body?.error?.message;
        throw new Error(typeof message === 'string' ? redactMetaToken(message) : '');
      }
      return body;
    } catch (error: any) {
      const what = edge === 'adsets' ? 'ad sets' : edge === 'recommendations' ? 'recommendations' : 'the ad account';
      throw new MetaToolkitRefusal(`Could not read ${what} from Meta: ${error?.metaError?.message || error?.message || 'Meta request failed'}.`, metaFailureReason(error));
    }
  };
  if (name === 'ads_get_opportunity_score') {
    const limit = parseOpportunityScoreArgs(args);
    const account = await read('', { fields: OPPORTUNITY_SCORE_FIELDS }, (b) => (b?.id ?? b?.opportunity_score) != null);
    const edge = await read('recommendations', {});
    return summarizeOpportunityScore(accountId, account, edge, limit);
  }
  if (name === 'meta_account_health') {
    return summarizeAccountHealth(await read('', { fields: ACCOUNT_FIELDS }, (b) => b?.account_status != null));
  }
  const filtering: any[] = [];
  if (args?.campaign_id !== undefined) {
    const campaignId = String(args.campaign_id);
    if (!/^\d+$/.test(campaignId)) throw new MetaToolkitRefusal('campaign_id must be a numeric Meta campaign id.');
    filtering.push({ field: 'campaign.id', operator: 'IN', value: [campaignId] });
  }
  filtering.push({ field: 'effective_status', operator: 'IN', value: args?.include_inactive === true ? NOT_DELETED : ['ACTIVE'] });
  const optimization = name === 'meta_optimization_event_check';
  const params: Record<string, string> = { fields: optimization ? OPTIMIZATION_ADSET_FIELDS : ADSET_FIELDS, limit: String(MAX_ADSETS), filtering: JSON.stringify(filtering) };
  const res = await read('adsets', params);
  return {
    account_id: accountId,
    ...(optimization
      ? {
          window: OPTIMIZATION_WINDOW,
          ...summarizeOptimizationEvents(res.data),
          counting: 'Conversions are those Meta attributed to the ad set; the most recent day can still be filling in.',
        }
      : summarizeLearningPhase(res.data)),
    ...(res?.paging?.next
      ? { truncated: true, note: `Only the first ${MAX_ADSETS} ad sets were read; the summary counts cover those only. Pass campaign_id to narrow it.` }
      : {}),
  };
}
