/**
 * ask_crm orchestrator service (G1)
 *
 * Takes a free-form question from the user, synthesises a structured answer
 * drawing on heat scores, lifecycle state, and open deals. Returns a compact
 * response object that Emma can narrate.
 *
 * This service is the orchestrator layer behind Emma's ask_crm tool. It does
 * not invoke an LLM — it assembles deterministic signals; the LLM (Emma)
 * decides how to phrase the answer.
 *
 * All data access is dependency-injected for testability. In production the
 * tool wires up crmDb + lead iteration.
 */

import { computeHeatScore, HeatScoreSignals } from './heatScoreService';
import { computeLifecycle, LifecycleSignals, LifecycleStage } from './lifecycleService';

/** Minimal shape we need from a Lead row for CRM answers. */
export interface AskCrmLead {
  leadId: string;
  listId: string;
  email?: string | null;
  /** ENG-2082: phone-only leads are contactable and must be findable and renderable. */
  phone?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  company?: string | null;
  title?: string | null;
  status?: string | null;
  dealValue?: number | null;
  lifecycle?: LifecycleStage | null;
  heatScore?: number | null;
  healthScore?: number | null;
  isICP?: boolean | null;
  lastEngagementAt?: string | null;
  hasUserRecord?: boolean | null;
  hasActiveSubscription?: boolean | null;
  subscriptionState?: 'active' | 'trialing' | 'past_due' | 'canceled' | 'none' | null;
  lastActivityAt?: string | null;
  lastUsageAt?: string | null;
  openDealStages?: string[] | null;
  /** Open stages from this read's live deal query ONLY (never the stored, stale-prone openDealStages). */
  liveOpenDealStages?: string[] | null;
  contactStatus?: 'active' | 'do-not-contact' | 'unsubscribed' | null;
  primaryPOCName?: string | null;
}

export interface AskCrmDeps {
  /** Stream or page through the user's leads. Callers cap to a reasonable window. */
  loadLeadsForUser: (userId: string, opts: { limit: number }) => Promise<AskCrmLead[]>;
  /** Clock. */
  now?: () => Date;
}

export type AskCrmIntent =
  | 'hot_leads'
  | 'at_risk'
  | 'deals_closing'
  | 'paying_customers'
  | 'specific_contact'
  | 'unknown';

export interface AskCrmAnswerItem {
  leadId: string;
  listId: string;
  name: string;
  company: string | null;
  email: string | null;
  phone: string | null;
  status: string | null;
  lifecycle: LifecycleStage;
  heatScore: number;
  dealValue: number | null;
  lastEngagementAt: string | null;
  citationUrl: string;
}

export interface AskCrmAnswer {
  intent: AskCrmIntent;
  summary: string;
  items: AskCrmAnswerItem[];
  totalConsidered: number;
}

/**
 * Heuristic intent classifier. Keep simple — LLM will handle the fuzzy cases,
 * we just need to pick the right shape of data to load.
 */
export function classifyIntent(question: string): AskCrmIntent {
  const q = question.toLowerCase().trim();
  if (!q) return 'unknown';

  // at_risk first so "who is at risk" doesn't collide with the specific_contact
  // regex ("is … at …").
  if (/\b(at.?risk|risk|churn|cancel|cancelled|canceled|leaving)\b/.test(q)) {
    return 'at_risk';
  }

  // "Is jane at acme paying us?" — explicit name mention. Check before the
  // paying_customers regex so a proper-noun question doesn't get routed to
  // the aggregate paying-customers list.
  if (/\b(is|does|has|show|find|look up)\b.+\b(at|from|with|of|@)\b/.test(q)) {
    return 'specific_contact';
  }

  if (/\b(paying|pays|paid|subscribed|customer|mrr|revenue)\b/.test(q)) {
    return 'paying_customers';
  }

  if (/\b(deal|close|closing|pipeline|won|pipeline|close date)\b/.test(q)) {
    return 'deals_closing';
  }

  if (/\b(hot|reach out|top|prospects?|best|today|follow.?up|outreach|warm|priority)\b/.test(q)) {
    return 'hot_leads';
  }

  // Fall through — "who should I reach out to" — default to hot_leads.
  return 'hot_leads';
}

/** ENG-3836: words that belong to the question or to a company's legal form. They would match contacts who have nothing to do with it. */
const NOT_A_NAME =
  /^(customers?|clients?|contacts?|leads?|prospects?|deals?|sales|active|paying|there|here|yet|still|today|now|who|has|show|inc|llc|ltd|corp|gmbh)$/;

/** Before "of the", these make it a part of a group and not a company: "is Bob one of the leads?". */
const SOME_OF = /^(one|two|three|any|some|all|each|every|many|most|none|which|who)$/;

/** Only this much of a question is read: a long run of punctuation or digits is slow. */
const MAX_READ = 500;

/**
 * Words without the punctuation around them and without a final 's: "acme?" and "Acme's" are "acme". An accent typed as a character of
 * its own (macOS does this in file names) is joined with its letter, so both ways of writing "Études" are the same word.
 */
function cleanWords(text: string): string[] {
  return text.slice(0, MAX_READ).normalize('NFC').split(/\s+/).map(w => w.replace(/^[^\p{L}\p{N}+]+|[^\p{L}\p{N}]+$/gu, '').replace(/['’]s$/, '')).filter(Boolean);
}

/**
 * ENG-3836: the words to look for. Emails and phone numbers stay whole. A NOT_A_NAME word is only a name directly after "at", "from",
 * "with" or "of", also with "the" between ("a customer of the Sales team"), but not in "some of the leads"; a few that companies are
 * called also after "is", "our", "named" or "called".
 * "our" and "ours" never are: "one of our customers", "a customer of ours".
 * `named` is the word after "at" or "from", else the one after "with" or "of": who the question is about.
 */
function searchWords(all: string[]): { words: string[]; named: string[] } {
  const found = all
    .map((word, i) => {
      const beforeThe = all[i - 1] === 'the' && !(all[i - 2] === 'of' && SOME_OF.test(all[i - 3] ?? ''));
      return { word, before: all[beforeThe ? i - 2 : i - 1] ?? '' };
    })
    .filter(({ word, before }) =>
      word.length > 2 && !/^(the|does|ours?|yours?|mine)$/.test(word) &&
      (!NOT_A_NAME.test(word) || /^(at|from|with|of)$/.test(before) || (/^(is|our|named|called)$/.test(before) && /^(sales|deals?|active|today|show)$/.test(word))));
  const after = (prepositions: RegExp) => found.filter(f => prepositions.test(f.before)).map(f => f.word);
  const place = after(/^(at|from)$/);
  return { words: found.map(f => f.word), named: place.length > 0 ? place : after(/^(with|of)$/) };
}

/**
 * The company's whole name stands in the question, so it is found even when all its words are NOT_A_NAME words: "is Sales Inc a customer
 * of ours?". A name of one word must stand where a name does: "is Sales a customer of ours?", not "is anyone at Acme in sales?".
 */
function namesCompany(asked: string[], company: string): boolean {
  const text = ` ${asked.join(' ')} `;
  const name = cleanWords(company.toLowerCase());
  if (name.length > 1 && text.includes(` ${name.join(' ')} `)) return true;
  const short = name.filter(w => !/^(inc|llc|ltd|corp|gmbh)$/.test(w)).join(' ');
  return short.length > 2 && ['is', 'does', 'has', 'at', 'from', 'with', 'of'].some(before => text.includes(` ${before} ${short} `));
}

/** Any part of the text is enough, but a word of three letters must start one: "ben" finds Benjamin, "any" doesn't find Tiffany. */
function hasWord(text: string, word: string): boolean {
  if (word.length > 3) return text.includes(word);
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}`, 'u').test(text);
}

/**
 * How many digits one number has in front of the other, or null when they are different numbers. The country code or the leading zero may
 * be missing from one: "212 555 9876" is +1 212 555 9876, with 1 digit more.
 */
function phoneGap(a: string, b: string): number | null {
  const [short, long] = [a, b].map(n => n.replace(/\D/g, '').replace(/^0+/, '')).sort((x, y) => x.length - y.length);
  if (!short) return null;
  if (short === long) return 0;
  // Both have a country code, so a difference is a different number: +1 202 555 0123 is not the end of +91 20 2555 0123.
  if ([a, b].every(n => /^\D*(\+|00)/.test(n))) return null;
  const gap = long.length - short.length;
  return short.length >= 9 && gap <= 3 && long.endsWith(short) ? gap : null;
}

/**
 * The phone numbers in the question. Another number can follow after a space ("2125557391 2nd floor"), so when the whole run is nobody's
 * number, groups are left out from its end until it is somebody's. What is left out can be the next contact's number.
 */
function askedPhones(question: string, leads: AskCrmLead[]): string[] {
  const runs = question.slice(0, MAX_READ).match(/\+?\d[\d\s().-]{5,}\d/g) ?? [];
  const digits = (text: string) => text.replace(/\D/g, '').length;
  return runs.flatMap(run => {
    const groups = run.split(/\s+/);
    const phones: string[] = [];
    let start = 0;
    while (start < groups.length) {
      // No phone number is longer than 20 digits, so longer candidates are not tried.
      let end = start + 1;
      while (end < groups.length && digits(groups.slice(start, end + 1).join('')) <= 20) end++;
      const isSomebodys = () => leads.some(l => phoneGap(groups.slice(start, end).join(' '), l.phone ?? '') !== null);
      while (end > start && !isSomebodys()) end--;
      if (end > start) phones.push(groups.slice(start, end).join(' '));
      // Nobody's: only a group that is a whole number by itself is passed over. A short one may be the country code of the next.
      else if (digits(groups[start]) < 9) break;
      start = Math.max(end, start + 1);
    }
    return phones.length > 0 ? phones : [run];
  });
}

function fullName(lead: AskCrmLead): string {
  const parts = [lead.firstName, lead.lastName].filter(Boolean);
  // phone before '(unnamed)': a phone-only lead has a real handle, and answering
  // "(unnamed)" makes a contactable person look like an empty row.
  return parts.join(' ').trim() || lead.email || lead.phone || '(unnamed)';
}

function toItem(lead: AskCrmLead, heatScore: number, lifecycle: LifecycleStage): AskCrmAnswerItem {
  return {
    leadId: lead.leadId,
    listId: lead.listId,
    name: fullName(lead),
    company: lead.company || null,
    email: lead.email || null,
    phone: lead.phone || null,
    status: lead.status || null,
    lifecycle,
    heatScore,
    dealValue: lead.dealValue || null,
    lastEngagementAt: lead.lastEngagementAt || null,
    citationUrl: `/crm/lists/${encodeURIComponent(lead.listId)}/leads/${encodeURIComponent(lead.leadId)}`,
  };
}

/**
 * Compute heat + lifecycle for one lead.
 *
 * Stored lifecycle is a compatibility fallback. Positive live signals may
 * advance it, but partial/negative snapshots must never silently downgrade a
 * stronger stored state.
 */
function deriveScores(lead: AskCrmLead, now: Date): { heat: number; lifecycle: LifecycleStage } {
  const heat = typeof lead.heatScore === 'number'
    ? lead.heatScore
    : computeHeatScore(
        {
          hasUserRecord: lead.hasUserRecord ?? undefined,
          hasActiveSubscription: lead.hasActiveSubscription ?? undefined,
          status: lead.status ?? undefined,
          openDealStages: lead.openDealStages ?? undefined,
          lastEngagementAt: lead.lastEngagementAt ?? undefined,
          isICP: lead.isICP ?? undefined,
          contactStatus: lead.contactStatus ?? undefined,
        } as HeatScoreSignals,
        now
      );

  const nowMs = now.getTime();
  const ageDays = (value: string | null | undefined): number | null => {
    if (!value) return null;
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed) || parsed > nowMs) return null;
    return (nowMs - parsed) / (24 * 60 * 60 * 1000);
  };
  // past_due is only a meaningful transition when computeLifecycle's own Rule 2
  // would actually act on it (isOrWasPaying — see lifecycleService.ts). Treating it
  // as definitive from a colder stored state (inbox/signed_up) fires this gate for
  // no effect: computeLifecycle drops the signal and falls through to signed_up,
  // the same answer a plain "no subscription signal at all" would have produced.
  const subscriptionIsDefinitive =
    lead.subscriptionState === 'active' ||
    lead.subscriptionState === 'trialing' ||
    lead.subscriptionState === 'canceled' ||
    (lead.subscriptionState === 'past_due' && (lead.lifecycle === 'paying' || lead.lifecycle === 'at_risk'));
  // An open deal only PROMOTES a cold lead. Against a stored paying/trialing/at_risk/churned
  // state it is weak evidence (the deal's contact may simply not be linked to the account that
  // holds the subscription, e.g. an upsell on a differently-addressed contact), and letting it
  // win would downgrade a real customer to in_deal. Mirrors routes/sequences.ts's gate.
  const hasCurrentOpenDeal =
    Array.isArray(lead.openDealStages) &&
    lead.openDealStages.some((stage) => !['won', 'lost'].includes(String(stage).toLowerCase())) &&
    (lead.lifecycle === 'unknown' || lead.lifecycle === 'inbox' || lead.lifecycle === 'signed_up');
  const provesSignup =
    lead.hasUserRecord === true &&
    (lead.lifecycle === 'unknown' || lead.lifecycle === 'inbox');
  const hasLiveSubscription =
    lead.subscriptionState === 'active' || lead.subscriptionState === 'trialing';
  const provesChurn = !hasLiveSubscription && (ageDays(lead.lastActivityAt) ?? 0) > 60;
  // No provesRisk gate: healthScore/lastUsageAt are NOT live signals today.
  // askCrmLeadLoader.ts never merges either one — healthScore is written once,
  // historic-only, by scripts/backfill-crm-scores.ts (never refreshed after;
  // contactSyncService's would-be live recompute hooks, loadSignals/
  // persistScores, are never wired with real deps anywhere in production —
  // see stripeController.ts's own "once D2 ships" comment), and lastUsageAt is
  // never persisted onto a lead row at all outside that same one-time script.
  // Letting a gate branch here recompute off those fields would authorize
  // exactly the failure this whole gate exists to prevent: a stale,
  // potentially years-old snapshot silently downgrading a stronger stored
  // lifecycle, with zero live evidence behind it. Revisit once the loader
  // actually live-merges a health/usage signal.

  const computedLifecycle = computeLifecycle(
    {
      email: lead.email ?? undefined,
      phone: lead.phone ?? undefined,
      hasUserRecord: lead.hasUserRecord ?? undefined,
      subscriptionState: lead.subscriptionState ?? undefined,
      // Deliberate deviation from computeLifecycle's Rule 1 ordering, ask_crm only: a live
      // active/trialing subscription outranks "no login in 60 days". lastActivityAt is built
      // from login/engagement timestamps, which an annual or API-only subscriber may never
      // produce, so honoring the inactivity rule would report a paying customer as churned.
      // A canceled subscription still churns via Rule 1's subscription check.
      lastActivityAt: hasLiveSubscription ? undefined : lead.lastActivityAt ?? undefined,
      // lastUsageAt/healthScore deliberately NOT passed: computeLifecycle's Rule 2 would
      // turn a stale stored value into at_risk whenever ANY other gate branch fires
      // (e.g. a live active subscription), re-opening the hole the removed provesRisk
      // branch closed. See the comment above on why they are not live signals.
      currentLifecycle: lead.lifecycle ?? undefined,
      openDealStages: lead.openDealStages ?? undefined,
    } as LifecycleSignals,
    now
  );

  const gated =
    !lead.lifecycle ||
    subscriptionIsDefinitive ||
    hasCurrentOpenDeal ||
    provesSignup ||
    provesChurn
      ? computedLifecycle
      : lead.lifecycle;

  // Win-back: a lead that reads as churned (stored, or computed from a canceled subscription /
  // 60+ days idle) but has an open deal in THIS read's live deal query is being actively
  // worked, so report in_deal. Only liveOpenDealStages counts: the stored openDealStages can be
  // stale, and an open deal never overrides a live active/trialing subscription. If the deal
  // query misses the deal (it is bounded, and deals without a heatScore are invisible to it,
  // ENG-2340) this simply does not fire and the lead stays churned.
  const hasLiveOpenDeal =
    Array.isArray(lead.liveOpenDealStages) &&
    lead.liveOpenDealStages.some((stage) => !['won', 'lost'].includes(String(stage).toLowerCase()));
  const winBack =
    hasLiveOpenDeal && !hasLiveSubscription && (lead.lifecycle === 'churned' || gated === 'churned');
  const lifecycle: LifecycleStage = winBack ? 'in_deal' : gated;

  return { heat, lifecycle };
}

export interface AskCrmOptions {
  /** Max leads to load from the user. Default 500 — enough for founders@agentweb.pro. */
  loadLimit?: number;
  /** Max items in the returned list. Default 10. */
  resultLimit?: number;
}

/** Main entry point. */
export async function askCrm(
  question: string,
  userId: string,
  deps: AskCrmDeps,
  opts: AskCrmOptions = {}
): Promise<AskCrmAnswer> {
  const intent = classifyIntent(question);
  const resultLimit = opts.resultLimit ?? 10;
  const loadLimit = opts.loadLimit ?? 500;
  const now = deps.now ? deps.now() : new Date();

  const leads = await deps.loadLeadsForUser(userId, { limit: loadLimit });
  const enriched = leads.map(lead => ({ lead, ...deriveScores(lead, now) }));

  let filtered = enriched;
  let summary = '';

  switch (intent) {
    case 'hot_leads': {
      filtered = enriched
        .filter(e => e.lifecycle !== 'churned' && (e.lead.contactStatus || 'active') === 'active')
        .sort((a, b) => b.heat - a.heat);
      summary = `Top ${Math.min(resultLimit, filtered.length)} prospects ranked by heat score.`;
      break;
    }
    case 'at_risk': {
      filtered = enriched
        .filter(e => e.lifecycle === 'at_risk')
        .sort((a, b) => (a.lead.healthScore ?? 100) - (b.lead.healthScore ?? 100));
      summary = `${filtered.length} at-risk customers, sorted by health score (lowest first).`;
      break;
    }
    case 'deals_closing': {
      filtered = enriched
        .filter(e => e.lifecycle === 'in_deal')
        .sort((a, b) => (b.lead.dealValue ?? 0) - (a.lead.dealValue ?? 0));
      summary = `${filtered.length} open deals, sorted by deal value.`;
      break;
    }
    case 'paying_customers': {
      filtered = enriched
        .filter(e => e.lifecycle === 'paying' || e.lifecycle === 'trialing');
      summary = `${filtered.length} paying + trialing customers.`;
      break;
    }
    case 'specific_contact': {
      const asked = cleanWords(question.toLowerCase().replace(/\bone of (our|your|my|the)\b/g, ' '));
      const { words, named } = searchWords(asked);
      const phones = askedPhones(question, leads);
      const matches = (e: (typeof enriched)[number]) => {
        const hay = [
          e.lead.email,
          // ENG-2082: without this, asking about a phone-only lead by their number
          // answered "No contacts matched the question" for a lead that exists.
          e.lead.phone,
          e.lead.firstName,
          e.lead.lastName,
          e.lead.company,
        ]
          .filter(Boolean)
          .join(' ')
          .normalize('NFC')
          .toLowerCase();
        const company = namesCompany(asked, e.lead.company ?? '');
        const gaps = phones.map(p => phoneGap(p, e.lead.phone ?? '')).filter((gap): gap is number => gap !== null);
        // The exact email or phone number comes first (of two phone numbers, the one with the fewest digits added), then the company or
        // person after "at", then the number of words that match.
        const rank = words.some(w => w === e.lead.email?.toLowerCase()) ? 5
          : gaps.length > 0 ? 5 - Math.min(...gaps)
          : (named.length > 0 ? named.some(w => hasWord(hay, w)) : company) ? 1 : 0;
        // Between equal matches, whole words come before parts of words, and a word of the company before one of the email address.
        const whole = new Set(hay.split(/[^\p{L}\p{N}\p{M}]+/u));
        const inCompany = new Set(cleanWords((e.lead.company ?? '').toLowerCase()));
        return {
          n: words.filter(w => hasWord(hay, w)).length + (company ? 1 : 0) + rank * (words.length + 2),
          whole: words.filter(w => whole.has(w)).length * 2 + (words.some(w => inCompany.has(w)) ? 1 : 0),
        };
      };
      // Very loose: any word is enough. The best match comes first, so "Jane at Acme" is not cut off behind ten others at Acme.
      filtered = enriched
        .map(e => ({ e, ...matches(e) }))
        .filter(m => m.n > 0)
        .sort((a, b) => b.n - a.n || b.whole - a.whole)
        .map(m => m.e);
      summary = filtered.length === 0
        ? 'No contacts matched the question.'
        : `${filtered.length} contact(s) matched.`;
      break;
    }
    default: {
      summary = 'Unable to classify the question — showing a generic heat-ranked list.';
      filtered = enriched.sort((a, b) => b.heat - a.heat);
    }
  }

  const items = filtered
    .slice(0, resultLimit)
    .map(e => toItem(e.lead, e.heat, e.lifecycle));

  return {
    intent,
    summary,
    items,
    totalConsidered: enriched.length,
  };
}
