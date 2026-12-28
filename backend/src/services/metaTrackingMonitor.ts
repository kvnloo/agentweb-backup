/**
 * ENG-926 §F — continuous tracking-integrity monitoring.
 *
 * The card exists because RankAI's tracking broke, was reported fixed three times without
 * an end-to-end check, and nobody noticed until the client asked a question the data could
 * no longer answer. The reason nobody noticed is structural: the failure is an ABSENCE.
 * No request fails, no error is thrown, no user clicks anything — leads simply stop
 * arriving. An absence has no event to hang a listener on, which is why this is a clock
 * rather than a hook.
 *
 * This module holds the classification half: turning a day of Meta ad activity into
 * "did this spend produce any attributed conversion at all".
 *
 * ─── Two facts established against REAL production data, not docs ───────────────────
 *
 * Read 2026-08-15 from Haven (`act_1842363582956923`) and Every.io
 * (`act_1358071355944019`), 25 daily rows each, `time_increment=1`:
 *
 *   1. `actions` is NEVER EMPTY on a spending account. A live day carries ~20 action
 *      types and almost all of them are engagement — `link_click`, `post_reaction`,
 *      `landing_page_view`, `video_view`, `page_engagement`. Any check phrased as "did
 *      Meta report any actions" is therefore permanently green and can never fire once.
 *      That is the same shape of failure as the weekly report that read the broken pixel
 *      it was supposed to validate.
 *
 *   2. ONE conversion is reported under SEVERAL names. Haven 2026-06-08 carried
 *      `lead: 17`, `offsite_conversion.fb_pixel_lead: 17`, `onsite_web_lead: 17` and
 *      `offsite_lead_add_20_s_calls: 17` — one set of 17 leads, four names. Across all 50
 *      production days examined, the bare rollup equalled the maximum of its aliases in
 *      every single row, with zero exceptions. Hence: count each family ONCE, by its
 *      maximum. Summing the aliases reports 34 leads for 17 and would make a half-broken
 *      account read as healthier than a working one. (`businessFunnelService`'s
 *      action-type list sums three lead aliases and carries exactly that defect; it is
 *      dormant only because its insights call never requests the `actions` field.)
 */

import { createHash } from 'crypto';
import { META_GRAPH_TIMEOUT_MS } from '../utils/metaApiFetch';
import { metaErrorForLog } from '../utils/metaReadErrorClass';
import { isEvaluationUser } from './evaluationPolicy';


const TAG = '[Tracking Monitor]';

/** Meta's deduplicated conversion rollups. Each is a FAMILY: the bare name plus the
 *  alias spellings Meta reports the same conversion under. Objective determines which
 *  appear, so a customer optimising for registrations and one optimising for leads are
 *  both covered without configuration. */
const CONVERSION_FAMILIES = [
  'lead',
  'complete_registration',
  'purchase',
  'schedule',
  'submit_application',
  'start_trial',
  'subscribe',
  'contact',
  'initiate_checkout',
  'add_to_cart',
  'donate',
  'find_location',
] as const;

/**
 * Every spelling Meta has been observed to use for a family, plus the generated prefixes.
 * Exact matches first, then the two prefix forms — `offsite_lead_add_20_s_calls` and
 * `offsite_complete_registration_add_meta_leads` are both real, both from Haven, and both
 * carry an arbitrary suffix naming the ad-set rule that produced them.
 */
function familyOf(actionType: string): string | null {
  for (const family of CONVERSION_FAMILIES) {
    if (
      actionType === family ||
      actionType === `omni_${family}` ||
      actionType === `onsite_web_${family}` ||
      actionType === `offsite_conversion.fb_pixel_${family}` ||
      actionType === `onsite_conversion.${family}` ||
      actionType === `offsite_${family}` ||
      actionType.startsWith(`offsite_${family}_add_`)
    ) {
      return family;
    }
  }
  return null;
}

/**
 * Action types known to be engagement rather than conversion.
 *
 * This list exists so the "unrecognised" signal stays meaningful. Without it every
 * spending day would report ~20 unknown types, the signal would be pure noise on every
 * account every day, and it would be ignored inside a week — which is the same outcome as
 * not having it.
 *
 * Prefix families are handled separately below; these are the exact names observed on
 * real Haven and Every.io days.
 */
const ENGAGEMENT_EXACT = new Set([
  'link_click',
  'landing_page_view',
  'omni_landing_page_view',
  'comment',
  'like',
  'post',
  'rsvp',
  'photo_view',
  'checkin',
  'app_engagement',
]);

/** Whole families of engagement, matched by prefix — `post_*`, `page_*`, `video_*`, and
 *  the `onsite_conversion.post_*` reaction spellings. Deliberately NOT applied to
 *  `onsite_conversion.` as a whole: a genuine conversion can live under that prefix and
 *  must not be silently swallowed as engagement. */
const ENGAGEMENT_PREFIXES = [
  'post_',
  'page_',
  'video_',
  'onsite_conversion.post_',
  'onsite_conversion.messaging_',
  'onsite_conversion.total_messaging_',
];

function isKnownEngagement(actionType: string): boolean {
  if (ENGAGEMENT_EXACT.has(actionType)) return true;
  return ENGAGEMENT_PREFIXES.some((prefix) => actionType.startsWith(prefix));
}

/** How many unknown action types one day may report. A cap, because this is a diagnostic
 *  breadcrumb in a log line, not a dataset — one oddly-configured account must not be able
 *  to flood a cron's output. */
export const UNRECOGNIZED_SAMPLE_LIMIT = 10;

export interface AttributedConversionCount {
  /** Deduplicated attributed conversions across every family present. */
  conversions: number;
  /**
   * Action types that are neither a known conversion family nor known engagement.
   *
   * This is the THIRD state, and it exists because "zero conversions" and "conversions
   * reported under a name this code has never been taught" are indistinguishable from the
   * count alone — yet one of them is an alert and the other is a vocabulary gap in here.
   * Collapsing them would either fire a false blackout alert on a healthy customer or
   * hide a real one. Neither is acceptable, so the count stays honest and the unknown
   * names are surfaced for a human to add.
   */
  unrecognized: string[];
  /**
   * WHICH conversion families actually arrived, not just how many conversions in total.
   *
   * The total answers "is this account converting at all"; §G Tier 1 asks the narrower
   * question "is the specific event we are PAYING to optimise for arriving" — and Haven
   * proves those differ: its `lead` kept flowing all through the outage, so the total was
   * never zero while `complete_registration` was gone. This map was already being built
   * here and thrown away.
   */
  families: string[];
}

/**
 * Deduplicated conversion count for one day of insights `actions`.
 *
 * Counts each family by its MAXIMUM member rather than its sum — see the header. An alias
 * arriving without its bare rollup still counts: it is then the only evidence the
 * conversion happened, and dropping it would manufacture a blackout that is not real, on a
 * detector whose entire job is alerting about blackouts.
 */
export function countAttributedConversions(actions: any[] | undefined | null): AttributedConversionCount {
  const perFamily = new Map<string, number>();
  const unrecognized: string[] = [];
  const seenUnknown = new Set<string>();

  for (const entry of Array.isArray(actions) ? actions : []) {
    const actionType = entry?.action_type;
    // A row with no action type carries no information about anything. It is not an
    // unknown conversion — it is malformed — so it must not pollute the diagnostic.
    if (typeof actionType !== 'string' || !actionType) continue;

    const family = familyOf(actionType);
    if (family) {
      const value = Number.parseInt(entry?.value, 10);
      // A non-numeric value contributes nothing rather than NaN-poisoning the total.
      if (Number.isFinite(value)) {
        perFamily.set(family, Math.max(perFamily.get(family) ?? 0, value));
      } else if (!perFamily.has(family)) {
        perFamily.set(family, 0);
      }
      continue;
    }

    if (isKnownEngagement(actionType)) continue;

    if (!seenUnknown.has(actionType) && unrecognized.length < UNRECOGNIZED_SAMPLE_LIMIT) {
      seenUnknown.add(actionType);
      unrecognized.push(actionType);
    }
  }

  let conversions = 0;
  for (const value of perFamily.values()) conversions += value;

  // A family present with a count of ZERO is NOT "arrived". Meta reports the row when the
  // conversion is configured, not when it happened, so counting configuration as arrival
  // would make §G's absence check permanently green — the same shape of always-passing
  // check as "did Meta report any actions".
  const families = [...perFamily.entries()].filter(([, v]) => v > 0).map(([f]) => f);

  return { conversions, unrecognized, families };
}

/**
 * Campaign objectives that actually optimise for a conversion.
 *
 * Established on production 2026-08-16, and the reason this filter exists: of the three
 * accounts the blackout check flagged, TWO were running campaigns that were never trying
 * to convert.
 *
 *   Every.io      $557.39  OUTCOME_ENGAGEMENT — boosted posts, NO destination URL
 *   Kraftersland  $ 60.59  LINK_CLICKS + OUTCOME_ENGAGEMENT
 *   AgentWeb own  $175.57  OUTCOME_LEADS — a real blackout
 *
 * A boosted post with no link cannot produce an attributed conversion however perfect the
 * tracking is. Alerting on it trains people to ignore the channel, which is the outcome
 * §F exists to prevent — reached from the opposite direction.
 *
 * Both the outcome-era names and the legacy ones, because older campaigns still carry the
 * old values.
 */
export const CONVERSION_OBJECTIVES = new Set([
  'OUTCOME_LEADS',
  'OUTCOME_SALES',
  'CONVERSIONS',
  'LEAD_GENERATION',
  'PRODUCT_CATALOG_SALES',
  'APP_INSTALLS',
  'OUTCOME_APP_PROMOTION',
  'STORE_VISITS',
]);

/**
 * Whether spend under this objective should be judged for conversions.
 *
 * An UNKNOWN objective counts as YES, deliberately. Meta adds objectives over time, and a
 * name this list has not caught up with must never silently suppress a real blackout — a
 * false alert is recoverable, silence is the failure this card exists to end. So the
 * filter can only ever REMOVE noise it positively recognises.
 */
export function isConversionOptimisedObjective(objective?: string | null): boolean {
  const name = typeof objective === 'string' ? objective.trim().toUpperCase() : '';
  if (!name) return true;
  if (CONVERSION_OBJECTIVES.has(name)) return true;
  return !NON_CONVERSION_OBJECTIVES.has(name);
}

/** Objectives positively known NOT to optimise for conversions. Everything here was seen
 *  on a real account that this check wrongly flagged, or is documented alongside them. */
const NON_CONVERSION_OBJECTIVES = new Set([
  'OUTCOME_ENGAGEMENT',
  'OUTCOME_AWARENESS',
  'OUTCOME_TRAFFIC',
  'LINK_CLICKS',
  'BRAND_AWARENESS',
  'REACH',
  'VIDEO_VIEWS',
  'POST_ENGAGEMENT',
  'PAGE_LIKES',
  'EVENT_RESPONSES',
  'MESSAGES',
  'OUTCOME_MESSAGES',
  'LOCAL_AWARENESS',
]);

export interface SpendByObjective {
  /** Spend under objectives that are trying to convert — the only spend a blackout judges. */
  conversionSpend: number;
  /** Spend explicitly excluded, reported so an operator can see WHY nothing alerted. */
  nonConversionSpend: number;
  excludedObjectives: string[];
  /** Objectives not in either list. Counted as conversion spend (fail loud) and surfaced
   *  so the catalogue can be extended rather than silently drifting. */
  unknownObjectives: string[];
}

/** Split a window's campaign rows into spend that was trying to convert and spend that
 *  never was. */
export function splitSpendByObjective(rows: any[]): SpendByObjective {
  let conversionSpend = 0;
  let nonConversionSpend = 0;
  const excluded = new Set<string>();
  const unknown = new Set<string>();

  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue;
    const spend = Number.parseFloat(row.spend);
    if (!Number.isFinite(spend)) continue;
    const raw = typeof row.objective === 'string' ? row.objective.trim().toUpperCase() : '';

    if (raw && NON_CONVERSION_OBJECTIVES.has(raw)) {
      nonConversionSpend += spend;
      excluded.add(raw);
      continue;
    }
    if (raw && !CONVERSION_OBJECTIVES.has(raw)) unknown.add(raw);
    conversionSpend += spend;
  }

  return {
    conversionSpend,
    nonConversionSpend,
    excludedObjectives: [...excluded],
    unknownObjectives: [...unknown],
  };
}

export interface MonitorFetchDeps {
  fetchImpl: typeof fetch;
}

export type AdAccountActivity = {
  /**
   * `token_error` exists as a separate status for a specific reason: an expired token
   * returns no rows, and no rows is indistinguishable from a dormant account. A monitor
   * that swallowed it would report healthy silence for an account it can no longer see —
   * rebuilding the exact failure the card exists to prevent, inside the fix for it.
   * Not hypothetical: one production ad account carried a dead token the day this shipped.
   */
  status: 'ok' | 'token_error' | 'fetch_error';
  days: AdAccountDay[];
  error?: string;
  /** Objectives whose spend was excluded from the judgement, so an operator can see WHY
   *  an account that is visibly spending did not alert. */
  excludedObjectives?: string[];
  /** Objectives in neither catalogue. Counted as in-scope (fail loud) and surfaced so the
   *  list can be extended rather than drifting silently. */
  unknownObjectives?: string[];
};

/**
 * One day of daily-granularity insights for an ad account.
 *
 * `time_increment=1` and an explicit `actions` field are BOTH required and neither is the
 * default. `metaService.getInsights` requests neither, which is why
 * `businessFunnelService`'s lead count reads `row.actions` that never arrives and is
 * therefore structurally always zero. That omission is silent — the call succeeds, the
 * number is simply always 0 — which is why the request shape is pinned by a test.
 */
export async function fetchDailyAdAccountActivity(
  adAccountId: string,
  accessToken: string,
  days: number,
  deps?: MonitorFetchDeps,
): Promise<AdAccountActivity> {
  const fetchImpl = deps?.fetchImpl ?? fetch;
  const apiVersion = process.env.META_API_VERSION || 'v25.0';
  // CAMPAIGN level, not account: `objective` is only available per campaign, and without
  // it the check cannot tell spend that was trying to convert from spend that never was.
  // Two of the three accounts this flagged on 2026-08-16 were running engagement campaigns
  // where zero attributed conversions is the CORRECT outcome (§28).
  const params = new URLSearchParams({
    fields: 'spend,actions,date_start,objective,campaign_name',
    level: 'campaign',
    time_increment: '1',
    date_preset: dayWindowToPreset(days),
  });
  // The token goes in a header-shaped query param only at call time and is never part of
  // the string retained for logging: this URL reaches error logs on failure, and a
  // credential in a log is a leak that outlives the incident.
  const baseUrl = `https://graph.facebook.com/${apiVersion}/act_${adAccountId}/insights?${params}`;

  // Campaign rows collapse into one row per DAY, counting only campaigns that were trying
  // to convert. A non-conversion campaign contributes neither its spend nor its
  // conversions: its spend would manufacture a blackout, and its conversions would let
  // engagement traffic mask a real one on the same account.
  const byDay = new Map<string, AdAccountDay>();
  const excluded = new Set<string>();
  const unknown = new Set<string>();

  // Campaign level multiplies rows by the campaign count, so a real account spills past
  // Meta's page size where the old account-level query (7 rows a week) never did. Reading
  // only the first page silently drops spend AND conversions — a wrong verdict in either
  // direction rather than a missing one (Greptile P1 on #2420).
  let url: string = `${baseUrl}&access_token=${encodeURIComponent(accessToken)}`;

  try {
    for (let page = 0; page < MAX_INSIGHTS_PAGES && url; page++) {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(META_GRAPH_TIMEOUT_MS) });
      const body: any = await response.json();

      if (!response.ok || body?.error) {
        const error = body?.error || {};
        // Code 190 is Meta's "this token is no longer usable" — expired, revoked, or
        // invalidated by a password change. Every other OAuthException (17 is the user
        // request limit) is transient and resolves without anyone re-authorising, so
        // reporting it as a dead token would send a human to fix nothing.
        const isDeadToken = error?.code === 190;
        return {
          status: isDeadToken ? 'token_error' : 'fetch_error',
          days: [],
          error: typeof error?.message === 'string' ? metaErrorForLog(error.message) : `HTTP ${response.status}`,
        };
      }

      for (const row of Array.isArray(body?.data) ? body.data : []) {
        const date = String(row?.date_start ?? '');
        if (!date) continue;
        const objective = typeof row?.objective === 'string' ? row.objective.trim().toUpperCase() : '';

        const day = byDay.get(date) || { date, spend: 0, conversions: 0, unrecognized: [], families: [] };
        byDay.set(date, day);

        if (objective && !isConversionOptimisedObjective(objective)) {
          excluded.add(objective);
          continue;
        }
        if (objective && !CONVERSION_OBJECTIVES.has(objective)) unknown.add(objective);

        const counted = countAttributedConversions(row?.actions);
        day.spend += Number.parseFloat(row?.spend ?? '0') || 0;
        day.conversions += counted.conversions;
        for (const u of counted.unrecognized) {
          if (!day.unrecognized.includes(u)) day.unrecognized.push(u);
        }
        for (const f of counted.families) {
          if (!day.families.includes(f)) day.families.push(f);
        }
      }

      url = typeof body?.paging?.next === 'string' ? body.paging.next : '';

      // Exhausting the cap with pages still outstanding is NOT a complete read. Returning
      // what we have would present a truncated window as a whole one — indistinguishable
      // from genuinely reduced spend, and able to produce either a false blackout or a
      // missed one. Same rule as a failure on a later page: no answer beats a partial one
      // dressed as complete (Greptile P1 on #2420, second pass).
      if (url && page === MAX_INSIGHTS_PAGES - 1) {
        console.warn(
          `${TAG} ${adAccountId}: campaign insights still paging after ${MAX_INSIGHTS_PAGES} ` +
          `pages — refusing to judge a truncated window`,
        );
        return {
          status: 'fetch_error',
          days: [],
          error: `insights exceeded ${MAX_INSIGHTS_PAGES} pages; window incomplete`,
        };
      }
    }
  } catch (error: any) {
    // A network failure must never abort the sweep — the next account still needs checking.
    return { status: 'fetch_error', days: [], error: metaErrorForLog(error?.message || 'request failed') };
  }

  return {
    status: 'ok',
    days: [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)),
    excludedObjectives: [...excluded],
    unknownObjectives: [...unknown],
  };
}

/** Bound on insight pages followed per account. Seven days across a normal campaign count
 *  is a handful of pages; the cap only exists so a pathological `paging.next` cannot loop. */
const MAX_INSIGHTS_PAGES = 20;

/** Meta accepts only a fixed set of presets; map the requested window onto the smallest
 *  one that covers it rather than computing explicit dates, which drift across timezones. */
function dayWindowToPreset(days: number): string {
  if (days <= 7) return 'last_7d';
  if (days <= 14) return 'last_14d';
  if (days <= 30) return 'last_30d';
  return 'last_90d';
}

/**
 * How many CONSECUTIVE spending days with no attributed conversion constitute a blackout.
 *
 * Three, not one: a single quiet day is ordinary variance on a small account, and an alert
 * that fires on variance gets muted. Three days of real spend with nothing back is not
 * variance. Every.io ran 24 such days; RankAI's entire tracked lifetime was one.
 */
export const BLACKOUT_CONSECUTIVE_DAYS = 3;

export interface AdAccountDay {
  date: string;
  spend: number;
  conversions: number;
  unrecognized: string[];
  /** Conversion families that actually arrived that day. §G Tier 1 streaks on this;
   *  `evaluateAdAccountDays` ignores it entirely and still only looks at the total. */
  families: string[];
}

export type AdAccountVerdict = {
  /**
   * `idle` — nothing was spent, so there is nothing to conclude. Distinct from `ok` on
   *   purpose: most accounts are dormant, and a dormant account is neither healthy nor
   *   broken. Reporting it as `ok` would let a paused campaign read as a passing check.
   * `ok` — spend produced conversions.
   * `blackout` — sustained spend, nothing back. This is AC4.
   * `unclassifiable` — sustained spend, nothing back, BUT unknown action types were seen
   *   on the same days, so the zero may be our vocabulary rather than their tracking.
   */
  status: 'idle' | 'ok' | 'blackout' | 'unclassifiable';
  consecutiveBlackoutDays: number;
  spendInBlackout: number;
  unrecognized: string[];
};

/**
 * Decide whether a run of daily rows is a blackout.
 *
 * Two rules that look like details and are not:
 *
 * Zero-spend days are EXCLUDED from the evidence rather than counted as blackout days. A
 * paused campaign spends nothing and converts nothing; counting that would alert on every
 * dormant account, which today is nearly all of them, and the alert would be muted before
 * it ever caught a real one.
 *
 * Zero-spend days also do not BREAK a streak. An outage that happens to span a weekend
 * pause is still one outage, and letting the pause reset the counter would hide exactly
 * the long-running failures this exists to find.
 *
 * The streak is measured from the most recent day backwards. A gap earlier in the window
 * is history that may already be fixed; re-alerting on it every day forever is how an
 * alert channel becomes noise.
 */
export function evaluateAdAccountDays(days: AdAccountDay[]): AdAccountVerdict {
  const spendingDays = (Array.isArray(days) ? days : []).filter((d) => Number(d?.spend) > 0);
  if (spendingDays.length === 0) {
    return { status: 'idle', consecutiveBlackoutDays: 0, spendInBlackout: 0, unrecognized: [] };
  }

  const streak: AdAccountDay[] = [];
  for (let i = spendingDays.length - 1; i >= 0; i--) {
    if (spendingDays[i].conversions !== 0) break;
    streak.push(spendingDays[i]);
  }

  if (streak.length < BLACKOUT_CONSECUTIVE_DAYS) {
    return { status: 'ok', consecutiveBlackoutDays: streak.length, spendInBlackout: 0, unrecognized: [] };
  }

  const spendInBlackout = streak.reduce((sum, d) => sum + Number(d.spend || 0), 0);
  // Only the days being used as EVIDENCE can cast doubt on the verdict. An unknown action
  // type on a healthy day earlier in the window says nothing about this streak.
  const unrecognized = [...new Set(streak.flatMap((d) => d.unrecognized || []))];

  return {
    status: unrecognized.length > 0 ? 'unclassifiable' : 'blackout',
    consecutiveBlackoutDays: streak.length,
    spendInBlackout,
    unrecognized,
  };
}

// ── Alerting ─────────────────────────────────────────────────────────────────────────
//
// Alerts go to ONCALL, not to the customer, and that is a deliberate choice rather than
// the easy one. Almost every tracking failure traced so far was ours and on our own
// generated pages: RankAI's lander discarded `utm_*` and `fbclid` at the capture call;
// hireemma.ai fired eight conversions at a dead PixelFlow endpoint with no `window.fbq`
// on the site at all. Telling a customer "your tracking is broken" about a bug they
// cannot reach is noise to them and a lost signal for us.
//
// Some causes ARE the customer's — a dead token only they can re-authorise, a Business
// Manager with no pixel in it. Those deserve a customer-facing surface eventually, and
// ENG-1192's portal banner is the right home. Not here: this detector has never run
// against live data, and an unproven alarm shown to customers is how an alarm becomes
// something people learn to ignore.

/** Stable dedupe classes for the intake gate (ENG-358). Every occurrence carries one, so
 *  repeat firings cluster onto ONE canonical Linear issue instead of filing a fresh one
 *  per run — the failure that produced 14 near-identical v0 issues in 5 days. This job
 *  sees every account every day, so it is the same shape at greater volume. */
export const BLACKOUT_ALERT_CLASS = 'meta-attribution-blackout';
export const TOKEN_ALERT_CLASS = 'meta-token-invalid';
/** §G Tier 1. A SEPARATE class from the blackout on purpose: a blackout says "this account
 *  converts nothing", this says "this account converts, but not the thing it is paying for".
 *  Haven was healthy by the first measure throughout the outage. */
export const OPTIMISATION_ALERT_CLASS = 'meta-optimisation-event-missing';
/** §G destination coverage. A THIRD class, distinct from both above: those two ask whether a
 *  conversion arrived, this asks whether the page could ever have sent one. An account can be
 *  perfectly healthy on both other measures while one ad points at an uninstrumented lander. */
export const DESTINATION_ALERT_CLASS = 'meta-destination-unmeasured';
/** §G Tier 2. A FOURTH class, and the most general: the blackout says "this account converts
 *  nothing", Tier 1 says "not the thing it pays for", destinations say "this page could never
 *  send anything", and this says "something that used to arrive reliably has stopped" —
 *  including events nobody optimises for, which is the only one of the four that can catch a
 *  silently dropped event with no spend pointed at it. */
export const LANDING_PAGE_ALERT_CLASS = 'meta-landing-page-unmeasured';
export const EVENT_MIX_ALERT_CLASS = 'meta-event-mix-regression';
/** Mirrors OPTIMISATION_RECENCY_DAYS for the log line, without importing the module at
 *  top level — this file only pulls metaOptimisationCoverage in lazily. */
const OPTIMISATION_RECENCY_DAYS_LABEL = 2;

/** Re-alert at most once per account per class per day. A blackout that is still open
 *  tomorrow still matters, so this is a rate limit rather than a one-shot. */
export const ALERT_REALERT_WINDOW_MS = 24 * 60 * 60 * 1000;

export type AlertTransport = (
  subject: string,
  message: string,
  context?: Record<string, any>,
) => Promise<void>;

/**
 * Where an alert goes, plus whether this run is allowed to have side effects.
 *
 * This is an OBJECT rather than a bare transport so the compiler forces every raise() call
 * site to account for dry-run. A missed one would silently send a real oncall alert from a
 * dry run — exactly the "fixed one of a pair" defect §48 records three times.
 */
export interface AlertSink {
  transport: AlertTransport;
  /** Capture-only. Suppression is skipped ENTIRELY — see raise(). */
  dryRun: boolean;
}

/** Default transport: the canonical ops path — oncall email plus an auto-filed tracked
 *  issue, suppressed outside production by emailService itself. Lazily imported so this
 *  module's unit tests never pull in the email dependency graph. */
const defaultAlertTransport: AlertTransport = async (subject, message, context) => {
  const { emailService } = await import('./emailService');
  await emailService.sendOncallAlert(subject, message, context);
};

/** In-memory, per (account, class). A process restart re-alerting once is acceptable and
 *  is the same trade v0BillingService makes; persisting this would mean a table write per
 *  account per day to save one duplicate email after a deploy. */
const lastAlertAtByKey = new Map<string, number>();

export function __resetTrackingAlertStateForTests(): void {
  lastAlertAtByKey.clear();
}

function shouldSuppress(key: string, now: number): boolean {
  const last = lastAlertAtByKey.get(key);
  if (last !== undefined && now - last < ALERT_REALERT_WINDOW_MS) return true;
  lastAlertAtByKey.set(key, now);
  if (lastAlertAtByKey.size > 1000) {
    for (const [k, ts] of lastAlertAtByKey) {
      if (now - ts >= ALERT_REALERT_WINDOW_MS) lastAlertAtByKey.delete(k);
    }
  }
  return false;
}

export interface MonitorDeps {
  fetchActivity?: (
    adAccountId: string,
    accessToken: string,
    days: number,
  ) => Promise<AdAccountActivity>;
  alertTransport?: AlertTransport;
  now?: number;
  fetchOptimisation?: (
    adAccountId: string,
    accessToken: string,
  ) => Promise<import('./metaOptimisationCoverage').OptimisationInputs>;
  fetchDestinations?: (
    adAccountId: string,
    accessToken: string,
  ) => Promise<import('./metaDestinationCoverage').DestinationInputs>;
  fetchEventMix?: (
    adAccountId: string,
    accessToken: string,
  ) => Promise<AdAccountActivity>;
  /**
   * ONE URL fetch cache for the whole sweep, shared by every check that reads a customer page.
   *
   * Destination coverage and landing-page coverage overlap heavily — a generated lander an ad
   * points at is in both sets — so without this the sweep fetches the same site twice a day.
   * #2456 had just removed the duplicate-account sweep for that exact cost; a second checker
   * would have reinstated it by another route.
   *
   * Omit it and each check falls back to the gate's own SSRF-guarded fetcher, i.e. the
   * behaviour before this existed. The cache WRAPS that same fetcher; it never replaces it.
   */
  urlCache?: import('./urlFetchCache').UrlFetchCache;
  /**
   * Owned pixel ids per ad account, remembered across the sweep.
   *
   * The account-read dedupe (#2456) skips an account another user record already swept — which
   * is right for the Meta reads, and WRONG for the landing-page check, because landing pages
   * belong to the USER, not the account. Without this, a customer whose only ad account is
   * shared with another user record has `anyAccountReadable === false` and their sites are
   * never checked at all. Production has six such records (§45).
   *
   * Storing the list lets the second user reuse the first's read: no repeat Graph calls, and
   * the user-level check still runs.
   */
  ownedPixelsByAccount?: Map<string, string[]>;
  fetchLandingPages?: (
    userId: string,
    ownedPixelIds: string[],
  ) => Promise<import('./metaLandingPageCoverage').LandingPageInputs>;
  /**
   * Capture alerts instead of sending them, and leave the suppression map untouched.
   * Set only by the admin dry-run trigger; the cron never sets it.
   */
  dryRun?: boolean;
  /**
   * Restrict the sweep to ONE ad account. Used by the dry-run trigger so a change can be
   * exercised against a single real account without reading the whole fleet.
   */
  onlyAdAccountId?: string;
  /**
   * Ad accounts already swept SUCCESSFULLY this run, shared across every user in the sweep.
   *
   * The same ad account is connected under several user records in production — 21 connection
   * rows resolve to 15 distinct accounts, two of them held by three user records each.
   * Without this, each duplicate is swept in full again: the Meta reads repeat, §G re-fetches
   * the customer's landing pages, and every per-user counter double-counts (the "2 blackout
   * but 1 card" discrepancy §40 left unexplained).
   *
   * Omit it and nothing dedupes, which is the previous behaviour.
   */
  sweptAccountIds?: Set<string>;
}

export interface MonitorSummary {
  accountsChecked: number;
  blackouts: number;
  tokenErrors: number;
  fetchErrors: number;
  unclassifiable: number;
  idle: number;
  healthy: number;
  unrecognizedActionTypes: string[];
  /** Objectives whose spend was excluded from judgement. Surfaced so an operator can see
   *  WHY an account that is visibly spending did not alert — a filter nobody can observe
   *  is indistinguishable from a detector that is broken. */
  excludedObjectives: string[];
  /** Objectives in neither catalogue, counted as in-scope. Surfaced so the list can be
   *  extended deliberately rather than drifting. */
  unknownObjectives: string[];
  /** §G Tier 1 — ACTIVE ad sets bidding toward an event that both signals agree is not
   *  arriving. The only §G state that alerts. */
  optimisationAlerts: number;
  /** PAUSED ad sets in the same condition. Logged, never alerted: they cost nothing until
   *  someone resumes them. Deliberate product decision, 2026-08-17. */
  optimisationDormant: number;
  /** ACTIVE and the pixel is silent, but the account's own conversion history contradicts
   *  it — the low-volume case a 24h pixel window cannot resolve. Logged only. */
  optimisationUnconfirmed: number;
  /** Held a full absence streak but stopped delivering. Real past waste, nothing left to
   *  stop, so it is reported without paging anyone. */
  optimisationStaleDelivery: number;
  /** No obtainable evidence: no pixel on the promoted object, or an optimisation §F cannot
   *  count. Logged only, and never allowed to look like a clean pass. */
  optimisationUnconfirmable: number;
  /** §G generated landing pages — deployed sites WE built whose served HTML carries no pixel
   *  this account owns. Distinct from destinationAlerts: those need an ACTIVE ad pointing at
   *  the page; these are the pages nothing points at yet. */
  landingPageAlerts: number;
  /** Sites that could not be read, or an account with no owned pixels to compare against. */
  landingPageUnverifiable: number;
  /** Sites confirmed carrying a pixel this account owns. Printed even at zero — "checked
   *  nothing" and "checked everything and found it healthy" both report zero alerts. */
  landingPageOk: number;
  /** Sites whose weekly rotation slot is not today (§G rotation). Not a failure. */
  landingPageDeferred: number;
  /** HTML read as bare, but the record says we installed an owned pixel. Logged, never paged. */
  landingPageUnconfirmed: number;
  /**
   * The findings themselves, carried up to the CRON rather than paged here.
   *
   * These are LOW priority and fleet-shaped: nothing is being wasted today, because no ad
   * points at these pages. Filing one alert per customer would put N tickets in the oncall
   * channel for a condition nobody has to act on this hour — which is precisely how §F's
   * history says a channel stops being read. The cron rolls them into ONE.
   */
  landingPageFindings: Array<{
    userId?: string;
    email?: string;
    sites: Array<{ name: string; url: string; reason: string; detectedPixelIds: string[] }>;
  }>;
  /** §G destinations — ACTIVE, conversion-optimised ads whose landing page carries no pixel,
   *  or carries one this ad account does not own. The only destination state that alerts. */
  destinationAlerts: number;
  /** Destinations that could not be read (403, timeout, non-2xx) or could not be compared
   *  (account owns no pixels). Logged only: a site that blocks our fetch is not a defect. */
  destinationUnverifiable: number;
  /** Ad+destination pairs confirmed carrying a pixel the account owns. Reported so a sweep
   *  that checked NOTHING is distinguishable from one that checked everything and found it
   *  healthy — those look identical in an alert count alone. */
  destinationOk: number;
  /** The page read as uninstrumented, but Meta is attributing conversions to that exact ad,
   *  so something IS reporting. Logged, never paged: our HTML read is an inference and
   *  Meta's attribution is direct evidence. Usually a client-side pixel injection. */
  destinationUnconfirmed: number;
  /** Connections skipped because another user record already swept that ad account
   *  successfully this run. Surfaced so the saving is visible and a dedupe that starts
   *  skipping too much cannot hide. */
  duplicateAccountsSkipped: number;
  /** §G Tier 2 — conversion families that were reliably arriving and have now stopped. */
  eventMixRegressions: number;
  /** Families reliably present AND still arriving. Reported so an account with nothing to
   *  watch is distinguishable from one being watched and found healthy. */
  eventMixWatched: number;
  /** Families absent so long they are the established state rather than a regression.
   *  Logged every sweep, never paged — the bound on an ambiguity we cannot resolve. */
  eventMixStale: number;
}

/** How many days of history each check reads. Comfortably more than the blackout
 *  threshold so a streak is visible in full rather than inferred from its tail. */
export const MONITOR_WINDOW_DAYS = 7;

/**
 * Check every Meta ad account this user has connected. Never throws: it runs inside a
 * cron sweep over every user, and one bad account must not abandon the rest.
 */
export async function monitorUserTracking(user: any, deps?: MonitorDeps): Promise<MonitorSummary> {
  const summary: MonitorSummary = {
    accountsChecked: 0,
    blackouts: 0,
    tokenErrors: 0,
    fetchErrors: 0,
    unclassifiable: 0,
    idle: 0,
    healthy: 0,
    unrecognizedActionTypes: [],
    excludedObjectives: [],
    unknownObjectives: [],
    optimisationAlerts: 0,
    optimisationDormant: 0,
    optimisationUnconfirmed: 0,
    optimisationUnconfirmable: 0,
    optimisationStaleDelivery: 0,
    landingPageAlerts: 0,
    landingPageUnverifiable: 0,
    landingPageOk: 0,
    landingPageDeferred: 0,
    landingPageUnconfirmed: 0,
    landingPageFindings: [],
    destinationAlerts: 0,
    destinationUnverifiable: 0,
    destinationOk: 0,
    destinationUnconfirmed: 0,
    duplicateAccountsSkipped: 0,
    eventMixRegressions: 0,
    eventMixWatched: 0,
    eventMixStale: 0,
  };

  // ENG-1907: a sandbox principal's Meta connection is simulated. Reading it with a sentinel
  // token would raise token/blackout alerts about an account that does not exist.
  if (isEvaluationUser(user?.userId)) return summary;

  const fetchActivity =
    deps?.fetchActivity ??
    ((id: string, token: string, days: number) => fetchDailyAdAccountActivity(id, token, days));
  const dryRun = deps?.dryRun === true;
  // A dry run NEVER falls back to the real transport. Defaulting to `defaultAlertTransport`
  // here made the whole no-side-effects contract depend on every caller remembering to inject
  // a capture transport — and because a dry run also skips suppression, a caller who forgot
  // would have sent real oncall email UNSUPPRESSED, on every account, which is worse than the
  // behaviour before dry-run existed. The cron does inject one, so production was never
  // exposed; the contract was, and a contract that only holds when callers are careful is not
  // a contract. Capture-only is now the floor, and an injected transport merely observes.
  const captured: Array<{ subject: string; message: string; context?: Record<string, any> }> = [];
  const alertSink: AlertSink = {
    transport:
      deps?.alertTransport ??
      (dryRun
        ? async (subject, message, context) => {
            captured.push({ subject, message, context });
          }
        : defaultAlertTransport),
    dryRun,
  };
  const now = deps?.now ?? Date.now();

  const accounts = (Array.isArray(user?.connected_accounts) ? user.connected_accounts : []).filter(
    // 'facebook' is checked alongside 'meta' by three other modules; production carries
    // zero such rows today (all 21 Meta connections are 'meta'), but matching the wider
    // predicate costs nothing and avoids this being the one place that disagrees.
    (acc: any) =>
      (acc?.platform === 'meta' || acc?.platform === 'facebook') &&
      acc?.config?.account_type === 'ad_account',
  );

  const unknownTypes = new Set<string>();
  const excludedObjectives = new Set<string>();
  const unknownObjectives = new Set<string>();
  // Union across every readable ad account this user has. §G's landing-page check asks
  // "can ANY of this customer's accounts report a conversion from this page?", which is the
  // right question and the only one that does not depend on which account we happened to be
  // looping over when we asked.
  const ownedPixelIdsAcrossAccounts: string[] = [];
  let anyAccountReadable = false;

  for (const account of accounts) {
    const adAccountId = account?.account_id;
    const accessToken = account?.config?.access_token;
    // No token is not a monitoring finding — the account was never fully connected.
    // Calling Meta with `undefined` would return a token error and alert a human about a
    // connection that does not exist.
    if (!adAccountId || !accessToken) continue;

    // Dry-run scoping. Deliberately BEFORE the duplicate check so a scoped run reports
    // nothing about the accounts it never looked at — counting them as "skipped duplicates"
    // would make a one-account probe read like a fleet sweep that deduped heavily.
    if (deps?.onlyAdAccountId && String(adAccountId) !== String(deps.onlyAdAccountId)) continue;

    // Another user record already swept this exact ad account, successfully, this run. The
    // second pass would read the same Meta data, re-fetch the same landing pages, and file
    // findings under a different owner email for the same underlying account.
    if (deps?.sweptAccountIds?.has(String(adAccountId))) {
      summary.duplicateAccountsSkipped++;
      // The ACCOUNT is already covered, but this USER's landing pages are not — those belong
      // to the user, not the account. Reuse the earlier read's owned-pixel list so the
      // user-level check below still runs, without repeating a single Graph call.
      const remembered = deps?.ownedPixelsByAccount?.get(String(adAccountId));
      if (remembered) {
        anyAccountReadable = true;
        ownedPixelIdsAcrossAccounts.push(...remembered);
      }
      continue;
    }

    summary.accountsChecked++;

    let activity: AdAccountActivity;
    try {
      activity = await fetchActivity(adAccountId, accessToken, MONITOR_WINDOW_DAYS);
    } catch (error: any) {
      summary.fetchErrors++;
      console.error(`${TAG} ${adAccountId}: activity fetch threw — ${error?.message}`);
      continue;
    }

    if (activity.status === 'token_error') {
      summary.tokenErrors++;
      // Harsha 2026-11-07: a dead token on a connection that existed is the one Meta alert we
      // keep — facts only, to the Meta connection list (not oncall/founders), deduped weekly.
      if (alertSink.dryRun || deps?.alertTransport) {
        // Dry run / injected sink (diagnostics, tests): route through the sink as before.
        await raise(alertSink, `${TOKEN_ALERT_CLASS}:${adAccountId}`, now,
          `Meta connection expired: ad account ${adAccountId}`,
          `Meta error: ${activity.error}`,
          { 'Alert Class': TOKEN_ALERT_CLASS, 'Ad Account': adAccountId, 'Owner Email': user?.email });
      } else {
        const { sendMetaConnectionExpiredAlert } = await import('./metaConnectionExpiredAlert');
        await sendMetaConnectionExpiredAlert({
          accountId: String(adAccountId),
          customerEmail: user?.email,
          userId: user?.userId,
          error: activity.error,
          now,
        });
      }
      continue;
    }

    if (activity.status === 'fetch_error') {
      // Transient by definition — a rate limit or a network blip. Alerting here would
      // train people to ignore this channel before it ever caught a real blackout.
      summary.fetchErrors++;
      console.warn(`${TAG} ${adAccountId}: insights unavailable — ${activity.error}`);
      continue;
    }

    // Marked only once the read SUCCEEDED. Marking on sight would let the first connection
    // encountered claim the account even when its token is dead — and production has exactly
    // that shape: one ad account is connected under a user record whose token lacks
    // `ads_read` AND under another whose token works. Claiming it on the broken connection
    // would hide the account from the working one and take it dark, which is strictly worse
    // than the duplication being removed.
    deps?.sweptAccountIds?.add(String(adAccountId));

    (activity.excludedObjectives || []).forEach((o) => excludedObjectives.add(o));
    (activity.unknownObjectives || []).forEach((o) => unknownObjectives.add(o));

    // §G Tier 1 runs BEFORE the blackout verdict's early returns, and independently of it.
    // Haven's account was `ok` by the blackout measure every single day of its outage —
    // `lead` never stopped — so gating this behind a blackout would reproduce the exact
    // blind spot it exists to close.
    // `activity.days` is passed for §G day-1 detection and costs NOTHING extra — §F already
    // fetched this account's per-day history for the blackout check, so day-1 rides an
    // existing read rather than adding a Graph call per account.
    await checkOptimisationCoverage(
      adAccountId, accessToken, user, summary, alertSink, now, deps, activity.days,
    );

    // Also before the blackout early returns, and for the same reason as Tier 1: an account
    // whose OTHER landers convert fine is `ok` by the blackout measure while one ad quietly
    // sends paid traffic to a page that cannot report anything. Gating this behind a blackout
    // verdict would hide exactly the case it exists to find.
    const ownedPixelIds = await checkDestinationCoverage(
      adAccountId, accessToken, user, summary, alertSink, now, deps,
    );

    // Landing pages belong to the USER, not to an ad account, so their check runs ONCE after
    // this loop — see below. Here we only accumulate what each account can receive.
    if (ownedPixelIds) {
      anyAccountReadable = true;
      ownedPixelIdsAcrossAccounts.push(...ownedPixelIds);
      deps?.ownedPixelsByAccount?.set(String(adAccountId), ownedPixelIds);
    }

    // Also before the blackout early returns. Tier 2's whole point is the event that stops
    // while the account's OTHER conversions keep flowing — which reads as perfectly healthy
    // to the blackout check, exactly as the August outage did for eight days.
    await checkEventMixCoverage(
      adAccountId, accessToken, user, summary, alertSink, now, deps,
    );

    const verdict = evaluateAdAccountDays(activity.days);
    verdict.unrecognized.forEach((t) => unknownTypes.add(t));

    // An account whose spend was ENTIRELY excluded is worth saying out loud. It looks
    // identical to a dormant account in the summary, and someone checking why a visibly
    // spending customer never alerts needs to find the answer without reading this code.
    if (verdict.status === 'idle' && (activity.excludedObjectives || []).length > 0) {
      console.log(
        `${TAG} ${adAccountId}: spending, but only on non-converting objectives ` +
        `(${activity.excludedObjectives!.join(', ')}) — not judged for conversions`,
      );
    }

    if (verdict.status === 'idle') {
      summary.idle++;
      continue;
    }
    if (verdict.status === 'ok') {
      summary.healthy++;
      continue;
    }
    if (verdict.status === 'unclassifiable') {
      summary.unclassifiable++;
      console.warn(
        `${TAG} ${adAccountId}: ${verdict.consecutiveBlackoutDays} spending day(s) with no ` +
        `recognised conversion, but unknown action types were present — NOT alerting. ` +
        `Add these if they are conversions: ${verdict.unrecognized.join(', ')}`,
      );
      continue;
    }

    summary.blackouts++;

    // Enrichment is deliberately gathered HERE — only for an account that is actually
    // alerting — rather than for every account on every sweep. It costs a lead walk and
    // two Graph calls, which is trivial once a day for a handful of broken accounts and
    // wasteful across a healthy fleet. It is also best-effort: buildAlertContext swallows
    // its own failures, so a lookup problem drops a field and never the alert.
    const enriched = await buildAccountAlertContext(
      user, adAccountId, accessToken, activity.days, activity.excludedObjectives,
    );

    await raise(
      alertSink,
      `${BLACKOUT_ALERT_CLASS}:${adAccountId}`,
      now,
      `Meta ad account ${adAccountId} spent with zero attributed conversions`,
      [
        `Ad account ${adAccountId} has spent for ${verdict.consecutiveBlackoutDays} consecutive`,
        `day(s) and Meta has attributed no conversions at all over that period.`,
        '',
        `Spend during the blackout: ${verdict.spendInBlackout.toFixed(2)}`,
        '',
        'This is either a genuinely non-converting campaign or a broken tracking path.',
        'It is worth telling apart quickly: the same pattern ran on a real account for 24',
        'consecutive days before anyone noticed, and the customer churned.',
      ].join('\n'),
      {
        'Alert Class': BLACKOUT_ALERT_CLASS,
        // ENG-2267: one canonical per ad account, not one per class fleet-wide.
        'Alert Scope': `meta-ad-account:${adAccountId}`,
        'Alert Priority': 'high',
        'Consecutive Days': verdict.consecutiveBlackoutDays,
        'Spend In Blackout': verdict.spendInBlackout.toFixed(2),
        // Identity, click-ID coverage, the account's pixels and Meta's match keys. The
        // first real alert of this kind took ~10 API calls to interpret; all of it was
        // available at the moment it fired.
        ...enriched,
      },
    );
  }

  // §G's sixth check, ONCE per user rather than once per ad account.
  //
  // Landing pages are owned by the USER; a customer with two connected ad accounts has one
  // set of sites, not two. Running this inside the account loop listed and counted the same
  // sites twice and would have filed one alert per account for a single fault — the
  // per-user/per-account double-count §45 already diagnosed once, in a new place.
  //
  // Judged against the UNION of pixels across the user's readable accounts, because the
  // question is "can ANY of this customer's accounts report a conversion from this page?".
  // Judging per account would call a page "foreign" merely because we happened to be looking
  // at the customer's OTHER ad account at the time.
  //
  // Skipped entirely when no account was readable: with no owned-pixel list, every site looks
  // foreign, and that is our failed read manufacturing alerts (#2448's second defect).
  if (anyAccountReadable) {
    await checkLandingPageCoverage(
      [...new Set(ownedPixelIdsAcrossAccounts)], user, summary, alertSink, now, deps,
    );
  }

  summary.unrecognizedActionTypes = [...unknownTypes];
  summary.excludedObjectives = [...excludedObjectives];
  summary.unknownObjectives = [...unknownObjectives];
  return summary;
}

/** Best-effort enrichment for an alerting account. Isolated behind its own try/catch as
 *  well as the builder's, because nothing about a richer ticket is worth risking the
 *  ticket itself. */
async function buildAccountAlertContext(
  user: any,
  adAccountId: string,
  accessToken: string,
  days: AdAccountDay[],
  excludedObjectives?: string[],
): Promise<Record<string, any>> {
  try {
    const { buildAlertContextForAccount } = await import('./metaAlertContext');
    return await buildAlertContextForAccount(user, adAccountId, accessToken, days, excludedObjectives);
  } catch (error: any) {
    console.warn(`${TAG} alert enrichment failed for ${adAccountId}: ${metaErrorForLog(error?.message)}`);
    return { 'Ad Account': adAccountId, 'Owner User Id': user?.userId, 'Owner Email': user?.email };
  }
}

/** Send an alert unless one for this key already went out inside the window. A transport
 *  failure is logged and swallowed: a broken mail server must not stop the sweep from
 *  checking the remaining accounts. */
async function raise(
  sink: AlertSink,
  dedupeKey: string,
  now: number,
  subject: string,
  message: string,
  context: Record<string, any>,
): Promise<void> {
  // A dry run neither READS nor WRITES the suppression map, and both halves matter.
  //
  // Not reading: if the real sweep alerted on this account three hours ago, consulting the
  // map would return "suppressed" and the dry run would report nothing wrong — the operator
  // would read a clean result for an account that is actively alerting.
  //
  // Not writing: recording here would mark the alert as delivered, and the next REAL sweep
  // would suppress it. A diagnostic run would have silenced the thing it was run to inspect.
  if (!sink.dryRun && shouldSuppress(dedupeKey, now)) return;
  try {
    await sink.transport(subject, message, context);
  } catch (error: any) {
    console.error(`${TAG} failed to send alert "${subject}": ${error?.message}`);
  }
}

/**
 * ENG-926 §G Tier 1 — is this account PAYING to optimise toward an event that is not
 * arriving?
 *
 * Runs for every readable account on every sweep, independently of the blackout verdict,
 * because the failure it looks for is invisible to that verdict by construction: Haven kept
 * producing `lead` throughout its `complete_registration` outage, so it never had a
 * blackout day and §F was silent for the entire eight days.
 *
 * Never throws and never alerts on anything but the confirmed case. Everything else — the
 * paused, the contradicted, the unprovable — is logged, because a check whose reduced
 * coverage is invisible reads exactly like a check that passed.
 */
async function checkOptimisationCoverage(
  adAccountId: string,
  accessToken: string,
  user: any,
  summary: MonitorSummary,
  alertSink: AlertSink,
  now: number,
  deps?: MonitorDeps,
  /** The ACCOUNT's per-day history, already fetched by §F. Used only by day-1 detection;
   *  omitted, the check behaves exactly as before. */
  accountDays?: Array<{ date: string; spend: number; families: string[] }>,
): Promise<void> {
  try {
    const {
      fetchOptimisationInputs, evaluateAccountOptimisationCoverage,
    } = await import('./metaOptimisationCoverage');

    const fetchOptimisation =
      deps?.fetchOptimisation ?? ((id: string, token: string) => fetchOptimisationInputs(id, token));
    const inputs = await fetchOptimisation(adAccountId, accessToken);
    if (inputs.status !== 'ok') {
      // Transient by definition. Alerting here would train people to ignore the channel
      // before it ever caught a real one — the same call §F makes on insights failures.
      console.warn(`${TAG} ${adAccountId}: ad sets unavailable for §G — ${inputs.error}`);
      return;
    }

    // The sweep's own date, so "is this ad set still delivering" is judged against now
    // rather than against the newest row Meta happened to return.
    const asOf = new Date(now).toISOString().slice(0, 10);
    const verdict = evaluateAccountOptimisationCoverage(
      inputs.adSets, inputs.receivedEventsByPixel, inputs.spendingDaysByAdSet, asOf, accountDays,
    );

    summary.optimisationDormant += verdict.dormant.length;
    summary.optimisationStaleDelivery += verdict.staleDelivery.length;
    summary.optimisationUnconfirmed += verdict.unconfirmed.length;
    summary.optimisationUnconfirmable += verdict.unconfirmable.length;

    const describe = (m: { adSetName?: string; adSetId?: string; optimisationEvent: string; pixelId?: string }) =>
      `"${m.adSetName || m.adSetId}" → ${m.optimisationEvent} (pixel ${m.pixelId})`;

    // PAUSED mismatches are logged and never alerted. Decided deliberately on 2026-08-17:
    // they cost nothing today, and §F's own history is that alerting on things nobody can
    // act on is how the channel stops being read. They are one click from costing money,
    // which is why they stay visible here rather than being dropped.
    if (verdict.dormant.length) {
      console.log(
        `${TAG} ${adAccountId}: ${verdict.dormant.length} PAUSED ad set(s) optimise for an event ` +
        `their pixel is not receiving — latent, no spend at risk: ` +
        verdict.dormant.map(describe).join('; '),
      );
    }
    if (verdict.staleDelivery.length) {
      console.log(
        `${TAG} ${adAccountId}: ${verdict.staleDelivery.length} ad set(s) held a full absence ` +
        `streak but stopped delivering over ${OPTIMISATION_RECENCY_DAYS_LABEL} days ago — the waste ` +
        `already happened, no spend left to stop: ` +
        verdict.staleDelivery.map(describe).join('; '),
      );
    }
    if (verdict.unconfirmed.length) {
      console.log(
        `${TAG} ${adAccountId}: ${verdict.unconfirmed.length} ad set(s) whose pixel is quiet but ` +
        `whose conversion history contradicts it — low volume, not alerting: ` +
        verdict.unconfirmed.map(describe).join('; '),
      );
    }
    if (verdict.unconfirmable.length || verdict.inconclusivePixels.length || inputs.pixelsNotChecked?.length) {
      console.log(
        `${TAG} ${adAccountId}: §G could not judge — ${verdict.unconfirmable.length} ad set(s) ` +
        `without usable evidence, ${verdict.inconclusivePixels.length} silent pixel(s), ` +
        `${inputs.pixelsNotChecked?.length || 0} pixel(s) past the cap`,
      );
    }
    if (verdict.unrecognisedOptimisations.length) {
      console.warn(
        `${TAG} ${adAccountId}: unrecognised optimisation event(s) — add if real: ` +
        verdict.unrecognisedOptimisations.join(', '),
      );
    }

    if (!verdict.alerting.length) return;
    summary.optimisationAlerts += verdict.alerting.length;

    const worst = verdict.alerting.reduce((a, b) =>
      b.consecutiveAbsentSpendingDays > a.consecutiveAbsentSpendingDays ? b : a);

    await raise(
      alertSink,
      // One alert per ACCOUNT per day, not per ad set: several ad sets on one pixel are one
      // fault with one fix, and filing each separately is how a detector becomes a flood.
      `${OPTIMISATION_ALERT_CLASS}:${adAccountId}`,
      now,
      `Meta ad account ${adAccountId} is paying to optimise for an event it is not receiving`,
      [
        `${verdict.alerting.length} ACTIVE ad set(s) on ad account ${adAccountId} are bidding toward`,
        `a conversion event that two independent signals agree is not arriving:`,
        '',
        // Day-1 findings rest on DIFFERENT evidence and must say so. Reporting them with the
        // streak wording would read "0 consecutive spending day(s)" — a confidently wrong
        // diagnosis, which costs more than an honestly incomplete one because it sends the
        // reader looking for a streak that was never the basis of the alert.
        ...verdict.alerting.map((m) =>
          m.day1
            ? `  • ${describe(m)} — FIRST spending day: no "${m.expectedEventName}" on the pixel ` +
              `in the last 24h (the pixel IS live — it reported PageView), and this account has ` +
              `never produced an attributed ${m.insightsFamily} across its whole insights window`
            : `  • ${describe(m)} — no "${m.expectedEventName}" on the pixel in the last 24h, and no ` +
              `attributed ${m.insightsFamily} on ${m.consecutiveAbsentSpendingDays} consecutive spending day(s)`),
        '',
        'This is the failure that cost a managed client 8+ days of spend in August 2026: a',
        'tracking wrapper was removed, the event it had been firing stopped arriving, nothing',
        'errored, and the ad sets kept optimising toward it. Ordinary conversion monitoring',
        'stays silent throughout, because the account\'s OTHER events keep flowing.',
        '',
        'Check first whether the event still fires on the site at all, then whether the ad',
        'set should be repointed. Repointing what an ad set optimises for is an advertising',
        'decision, not an engineering one.',
      ].join('\n'),
      {
        'Alert Class': OPTIMISATION_ALERT_CLASS,
        // ENG-2267: one canonical per ad account, not one per class fleet-wide.
        'Alert Scope': `meta-ad-account:${adAccountId}`,
        'Alert Priority': 'high',
        'Ad Account': adAccountId,
        'Owner User Id': user?.userId,
        'Owner Email': user?.email,
        'Ad Sets Affected': verdict.alerting.length,
        'Optimisation Events': [...new Set(verdict.alerting.map((m) => m.optimisationEvent))].join(', '),
        'Pixels': [...new Set(verdict.alerting.map((m) => m.pixelId).filter(Boolean))].join(', '),
        'Longest Absence (spending days)': worst.consecutiveAbsentSpendingDays,
        'Events Manager': `https://business.facebook.com/events_manager2/list/pixel/${worst.pixelId}/overview`,
        'Ads Manager': `https://business.facebook.com/adsmanager/manage/adsets?act=${adAccountId}`,
      },
    );
  } catch (error: any) {
    // §G is an ADDITION to an existing sweep. Nothing it can do is worth aborting the
    // blackout check that was already working.
    console.warn(`${TAG} ${adAccountId}: §G optimisation check failed — ${error?.message}`);
  }
}

/**
 * §G destination coverage — is an ACTIVE ad paying to send traffic to a page that cannot
 * measure it, or to one wired to somebody else's pixel?
 *
 * ENG-941 asks this once at launch. The card says that is not enough: a pixel that breaks in
 * week three, or a lander swapped after approval, is invisible to a launch-time gate.
 */
/** Returns the ad account's owned pixel ids so the landing-page check can reuse them —
 *  re-fetching would repeat this account's whole ads+pixels+insights read, which is the
 *  duplicate-work cost #2456 removed and an existing dedupe test correctly catches. */
async function checkDestinationCoverage(
  adAccountId: string,
  accessToken: string,
  user: any,
  summary: MonitorSummary,
  alertSink: AlertSink,
  now: number,
  deps?: MonitorDeps,
): Promise<string[] | null> {
  try {
    const {
      fetchDestinationInputs, evaluateDestinationCoverage,
    } = await import('./metaDestinationCoverage');

    const fetchDestinations =
      deps?.fetchDestinations ??
      ((id: string, token: string) =>
        fetchDestinationInputs(
          id, token,
          // Routed through the sweep's shared cache so a page already read by another check
          // (or another account sharing a destination) is not fetched again. The cache wraps
          // the gate's own SSRF-guarded fetcher, so the guard stays in the path.
          deps?.urlCache ? { fetchHtml: deps.urlCache.fetchHtml } : undefined,
        ));
    const inputs = await fetchDestinations(adAccountId, accessToken);
    if (inputs.status !== 'ok') {
      // Transient by definition — the same call §F makes on every other read failure.
      console.warn(`${TAG} ${adAccountId}: destinations unavailable for §G — ${inputs.error}`);
      return null;
    }

    const verdict = evaluateDestinationCoverage(
      inputs.ads, inputs.observations, inputs.ownedPixelIds, inputs.attributedConversionsByAd,
    );

    summary.destinationOk += verdict.okCount;
    summary.destinationUnverifiable += verdict.unverifiable.length;
    summary.destinationUnconfirmed += verdict.unconfirmed.length;
    const ownedForLandingPages = inputs.ownedPixelIds ?? [];

    if (verdict.unconfirmed.length) {
      console.log(
        `${TAG} ${adAccountId}: ${verdict.unconfirmed.length} destination(s) read as ` +
        `uninstrumented but their ads ARE being credited with conversions — most likely a ` +
        `client-side pixel our HTML read cannot see, not alerting: ` +
        verdict.unconfirmed.map((f) => `"${f.adName || f.adId}" -> ${f.url}`).join('; '),
      );
    }

    if (verdict.unverifiable.length || inputs.urlsNotChecked.length) {
      console.log(
        `${TAG} ${adAccountId}: §G could not judge ${verdict.unverifiable.length} destination(s)` +
        `${inputs.urlsNotChecked.length ? `, ${inputs.urlsNotChecked.length} past the cap` : ''}` +
        // Only append the detail list when there IS one. The two halves of the condition are
        // independent, so a cap-only case would otherwise log a trailing "— " with nothing after it.
        `${verdict.unverifiable.length
          ? ` — ${verdict.unverifiable.map((u) => `${u.url} (${u.error})`).join('; ')}`
          : ''}`,
      );
    }

    if (!verdict.alerting.length) return ownedForLandingPages;
    summary.destinationAlerts += verdict.alerting.length;

    const describe = (f: { adName?: string; adId: string; url: string; reason: string; detectedPixelIds: string[] }) =>
      `"${f.adName || f.adId}" → ${f.url} — ` +
      (f.reason === 'no_pixel'
        ? 'no Meta pixel in the served page'
        : `pixel ${f.detectedPixelIds.join(', ')}, which this ad account does not own`);

    const foreign = verdict.alerting.filter((f) => f.reason === 'foreign_pixel');

    await raise(
      alertSink,
      // One alert per ACCOUNT per day. Several ads on one bad lander are one fault with one
      // fix, and filing each separately is how a detector becomes a flood.
      `${DESTINATION_ALERT_CLASS}:${adAccountId}`,
      now,
      `Meta ad account ${adAccountId} is paying for traffic to ${verdict.alerting.length} destination(s) that cannot report conversions`,
      [
        `${verdict.alerting.length} ACTIVE, conversion-optimised ad(s) on ad account ${adAccountId}`,
        'send paid traffic to a page that cannot report a conversion back to this account:',
        '',
        ...verdict.alerting.map((f) => `  • ${describe(f)}`),
        '',
        'This is the failure that cost RankAI ~$5,202 and the account: spend left, clicks',
        'arrived, and the conversion column stayed empty for a reason nothing reported.',
        foreign.length
          ? 'At least one page IS instrumented — with a pixel this account does not own, so the\n' +
            'conversions are being reported to somebody else. A "is there any tracking?" check\n' +
            'passes this, which is why ownership is the test.'
          : 'Every page named above served no Meta pixel at all.',
        '',
        'Checked by reading the page HTML this account\'s ads actually point at. A page that',
        'installs its pixel only via client-side JavaScript can read as uninstrumented here —',
        'confirm in a browser before changing a campaign.',
      ].join('\n'),
      {
        'Alert Class': DESTINATION_ALERT_CLASS,
        // ENG-2267: one canonical per ad account, not one per class fleet-wide.
        'Alert Scope': `meta-ad-account:${adAccountId}`,
        'Alert Priority': 'high',
        'Ad Account': adAccountId,
        'Owner User Id': user?.userId,
        'Owner Email': user?.email,
        'Destinations Affected': verdict.alerting.length,
        'Reasons': [...new Set(verdict.alerting.map((f) => f.reason))].join(', '),
        'Account Pixels': inputs.ownedPixelIds.join(', ') || 'none',
        'Ads Manager': `https://business.facebook.com/adsmanager/manage/ads?act=${adAccountId}`,
      },
    );
    return ownedForLandingPages;
  } catch (error: any) {
    // Same containment as Tier 1: this is an addition to a sweep that already works.
    console.warn(`${TAG} ${adAccountId}: §G destination check failed — ${error?.message}`);
  }
  // Reached only on a thrown read: no trustworthy owned-pixel list, so the landing-page
  // check must skip rather than judge every site against an empty set.
  return null;
}

/**
 * §G Tier 2 — has a conversion family that used to arrive reliably stopped arriving?
 *
 * The one check of the four that can see an event dropped with NOBODY optimising for it.
 * Tier 1 reads `promoted_object`, so it is structurally blind to that; the blackout check
 * reads totals, so an account whose other conversions keep flowing looks healthy throughout.
 * That is exactly how a managed client's `CompleteRegistration` ran dark for 8+ days.
 *
 * Its own 30-day read, separate from the blackout's 7-day one. Widening the shared window
 * instead would silently change what `evaluateAdAccountDays` streaks over, and that function
 * decides whether a customer gets paged.
 */
/** Internal AgentWeb accounts (ENG-2124): excluded from the customer landing-page rollup. */
function isInternalAgentWebEmail(email?: string | null): boolean {
  return /@agentweb\.pro$/i.test(String(email ?? '').trim());
}

/**
 * ONE alert for every generated landing page across the whole fleet that cannot report a
 * conversion — not one per customer.
 *
 * This is §51's undecided "middle option", built. The findings are real but LOW priority: no
 * ad points at these pages, so nothing is being wasted this hour. Filing one ticket per
 * affected customer would drop N tickets into oncall at once on the first run and teach
 * people to skim the channel — §F's own history, and the reason PAUSED optimisation
 * mismatches were made log-only in the first place.
 *
 * Rolled up, the volume is ONE regardless of whether two customers are affected or twenty,
 * and the list is the payload.
 */
export async function raiseLandingPageRollup(
  findings: MonitorSummary['landingPageFindings'],
  opts: { transport?: AlertTransport; dryRun?: boolean; now?: number } = {},
): Promise<void> {
  // ENG-2124: AgentWeb's own accounts (test/verification and internal webinar sites) are not
  // customers. With no ad pointing at them this alert is pure noise that recurs weekly, so they
  // are dropped here; real customers still roll up exactly as before.
  findings = (findings ?? []).filter((f) => !isInternalAgentWebEmail(f.email));
  if (!findings.length) return;
  const now = opts.now ?? Date.now();
  const dryRun = opts.dryRun === true;
  const sink: AlertSink = {
    transport:
      opts.transport ?? (dryRun ? async () => {} : defaultAlertTransport),
    dryRun,
  };

  const totalSites = findings.reduce((n, f) => n + f.sites.length, 0);
  const body: string[] = [
    `${totalSites} landing page(s) generated by this platform, across ${findings.length}`,
    'customer(s), serve HTML carrying no Meta pixel their own ad accounts can receive',
    'conversions from.',
    '',
    'NOTHING IS BEING WASTED RIGHT NOW — no ad points at these pages. That is exactly what',
    'makes this the cheapest moment to fix: the alternative is finding out after a launch.',
    '',
  ];
  for (const f of findings) {
    body.push(`${f.email ?? f.userId}:`);
    for (const s of f.sites) {
      body.push(
        `  - ${s.name} (${s.url}) - ` +
        (s.reason === 'no_pixel'
          ? 'no Meta pixel in the served page'
          : `carries pixel ${s.detectedPixelIds.join(', ')}, which none of their accounts owns`),
      );
    }
    body.push('');
  }
  body.push('A pixel is one per SITE (the shared layout), so one fix covers every page on it.');
  body.push('Pages are re-checked on a weekly rotation, so this list moves slowly by design.');

  // Keyed on a FINGERPRINT of the findings, not the bare class.
  //
  // A bare class key suppresses for 24h, which is right while the picture is unchanged — one
  // ticket a day however many customers appear in it. But `POST /api/admin/tracking-monitor/run`
  // accepts `dryRun: false`, so a real sweep can legitimately run again inside that window; if
  // it finds MORE customers or MORE sites, a bare key would suppress the WORSE picture and the
  // operator would never see it. The fingerprint changes exactly when the finding set changes,
  // so an unchanged set stays quiet and a grown one gets through.
  const fingerprint = createHash('sha256')
    .update(
      findings
        .map((f) => `${f.userId ?? f.email ?? ''}:${f.sites.map((s) => s.url).sort().join('|')}`)
        .sort()
        .join('\n'),
    )
    .digest('hex')
    .slice(0, 12);

  await raise(
    sink,
    `${LANDING_PAGE_ALERT_CLASS}:${fingerprint}`,
    now,
    `${totalSites} generated landing page(s) cannot report conversions, across ${findings.length} customer(s)`,
    body.join('\n'),
    {
      'Alert Class': LANDING_PAGE_ALERT_CLASS,
      'Alert Priority': 'low',
      'Customers Affected': findings.length,
      'Sites Affected': totalSites,
    },
  );
}

async function checkLandingPageCoverage(
  ownedPixelIds: string[],
  user: any,
  summary: MonitorSummary,
  alertSink: AlertSink,
  now: number,
  deps?: MonitorDeps,
): Promise<void> {
  try {
    const {
      fetchLandingPageInputs, evaluateLandingPageCoverage,
    } = await import('./metaLandingPageCoverage');

    const fetchPages =
      deps?.fetchLandingPages ??
      ((uid: string, owned: string[]) =>
        fetchLandingPageInputs(
          uid, owned,
          deps?.urlCache ? { fetchHtml: deps.urlCache.fetchHtml } : undefined,
        ));

    const userId = String(user?.userId ?? '');
    const inputs = await fetchPages(userId, ownedPixelIds);
    if (inputs.status !== 'ok') {
      console.warn(`${TAG} user ${userId}: landing pages unavailable for §G — ${inputs.error}`);
      return;
    }

    const verdict = evaluateLandingPageCoverage(
      inputs.sites, inputs.observations, ownedPixelIds, inputs.sitesNotChecked,
    );

    summary.landingPageOk += verdict.okCount;
    summary.landingPageUnverifiable += verdict.unverifiable.length;
    summary.landingPageUnconfirmed += verdict.unconfirmed.length;
    summary.landingPageDeferred += inputs.sitesDeferred ?? 0;
    summary.landingPageAlerts += verdict.alerting.length;

    if (verdict.sitesNotChecked > 0) {
      console.log(
        `${TAG} user ${userId}: §G checked ${inputs.sites.length} site(s), ` +
        `${verdict.sitesNotChecked} beyond the cap`,
      );
    }
    if (verdict.alerting.length === 0) return;

    // Carried up, NOT paged here. See MonitorSummary.landingPageFindings for why.
    summary.landingPageFindings.push({
      userId: user?.userId,
      email: user?.email,
      sites: verdict.alerting.map((f) => ({
        name: f.pageName ?? f.pageId,
        url: f.url,
        reason: f.reason,
        detectedPixelIds: f.detectedPixelIds,
      })),
    });
  } catch (error: any) {
    // Never allowed to break the sweep. §G is additive to §F, not a precondition for it.
    console.warn(`${TAG} user ${user?.userId}: §G landing-page check failed - ${error?.message ?? error}`);
  }
}

async function checkEventMixCoverage(
  adAccountId: string,
  accessToken: string,
  user: any,
  summary: MonitorSummary,
  alertSink: AlertSink,
  now: number,
  deps?: MonitorDeps,
): Promise<void> {
  try {
    const { evaluateEventMix, EVENT_MIX_WINDOW_DAYS, EVENT_MIX_ABSENCE_DAYS } =
      await import('./metaEventMixCoverage');

    const fetchEventMix =
      deps?.fetchEventMix ??
      ((id: string, token: string) => fetchDailyAdAccountActivity(id, token, EVENT_MIX_WINDOW_DAYS));
    const activity = await fetchEventMix(adAccountId, accessToken);
    if (activity.status !== 'ok') {
      // Transient by definition — the same call every other read failure in this file makes.
      console.warn(`${TAG} ${adAccountId}: event-mix history unavailable — ${activity.error}`);
      return;
    }

    // The sweep's own date, so "has it stopped" is judged against today rather than against
    // whatever the newest row Meta happened to return is.
    const asOf = new Date(now).toISOString().slice(0, 10);
    const verdict = evaluateEventMix(activity.days, asOf);

    summary.eventMixWatched += verdict.healthy.length;

    if (verdict.insufficientHistory) {
      // Said out loud rather than passed over in silence: "no history to judge" and "judged
      // and healthy" are different states, and only one of them is reassuring.
      console.log(
        `${TAG} ${adAccountId}: §G Tier 2 has too little spending history to judge ` +
        `(${verdict.spendingDaysConsidered} spending day(s) in the window)`,
      );
      return;
    }
    if (verdict.tooSparse.length) {
      console.log(
        `${TAG} ${adAccountId}: §G Tier 2 not watching ${verdict.tooSparse.length} family(ies) — ` +
        `too sparse to have a baseline: ${verdict.tooSparse.join(', ')}`,
      );
    }
    if (verdict.stale.length) {
      // Long-dead families. Reported on EVERY sweep so they never quietly disappear, and
      // never paged: past the cap this is the established state rather than a regression,
      // and most often a deliberately retired funnel we cannot distinguish from a break.
      summary.eventMixStale += verdict.stale.length;
      console.log(
        `${TAG} ${adAccountId}: §G Tier 2 — ${verdict.stale.length} family(ies) absent too long ` +
        `to still be a regression, not alerting: ` +
        verdict.stale.map((f) => `${f.family} (last seen ${f.lastSeen})`).join('; '),
      );
    }

    if (!verdict.alerting.length) return;
    summary.eventMixRegressions += verdict.alerting.length;

    const worst = verdict.alerting.reduce((a, b) =>
      b.spendDuringAbsence > a.spendDuringAbsence ? b : a);

    await raise(
      alertSink,
      // One alert per ACCOUNT per day. Several families stopping together is almost always
      // ONE cause — a removed snippet, a broken deploy — and filing each separately is how a
      // detector becomes a flood.
      `${EVENT_MIX_ALERT_CLASS}:${adAccountId}`,
      now,
      `Meta ad account ${adAccountId} has stopped receiving ${verdict.alerting.length} conversion event(s) it used to receive reliably`,
      [
        `${verdict.alerting.length} conversion family(ies) that arrived reliably on this account`,
        `have now been absent for ${EVENT_MIX_ABSENCE_DAYS}+ consecutive SPENDING days:`,
        '',
        ...verdict.alerting.map((f) =>
          `  • ${f.family} — present on ${f.presentDays} of ${f.spendingDays} spending day(s), ` +
          `last seen ${f.lastSeen}, absent ${f.consecutiveAbsentSpendingDays} spending day(s) since, ` +
          `$${f.spendDuringAbsence} spent meanwhile`),
        '',
        'This is the failure that ran for 8+ days on a managed client in August 2026: a',
        'tracking wrapper was removed, one event stopped arriving, and NOTHING could see it —',
        'the account kept converting on its other events, so the blackout check stayed green,',
        'and no ad set optimised for the dropped one, so §G Tier 1 stayed silent too.',
        '',
        'Check whether the event still fires on the site at all. A deploy, a tag-manager',
        'change, or a removed snippet are the usual causes. NOTE: this is measured from',
        'ad-ATTRIBUTED conversions, so an event that still fires for organic visitors but has',
        'stopped for ad traffic looks identical here.',
      ].join('\n'),
      {
        'Alert Class': EVENT_MIX_ALERT_CLASS,
        // ENG-2267: one canonical per ad account, not one per class fleet-wide.
        'Alert Scope': `meta-ad-account:${adAccountId}`,
        'Alert Priority': 'high',
        'Ad Account': adAccountId,
        'Owner User Id': user?.userId,
        'Owner Email': user?.email,
        'Families Affected': verdict.alerting.map((f) => f.family).join(', '),
        'Longest Absence (spending days)': worst.consecutiveAbsentSpendingDays,
        // The UNION across families, not the sum. Each finding's own figure is account spend
        // over ITS absent days, so adding them counts the same days once per family — three
        // families absent on the same five days would report triple what the account spent.
        'Spend During Absence': `$${verdict.combinedSpendDuringAbsence.toFixed(2)}`,
        'Still Watching': verdict.healthy.join(', ') || 'none',
        // If Meta RENAMES an action type, the old family vanishes on every account at once and
        // each looks like a regression. Putting the unknown names next to the missing one makes
        // that obvious at a glance instead of after an investigation.
        'Unrecognised Action Types Seen': summary.unrecognizedActionTypes.join(', ') || 'none',
        'Events Manager': 'https://business.facebook.com/events_manager2/list/dataset',
        'Ads Manager': `https://business.facebook.com/adsmanager/manage/campaigns?act=${adAccountId}`,
      },
    );
  } catch (error: any) {
    // Same containment as the other three: an addition must never abort a sweep that works.
    console.warn(`${TAG} ${adAccountId}: §G Tier 2 check failed — ${error?.message}`);
  }
}
