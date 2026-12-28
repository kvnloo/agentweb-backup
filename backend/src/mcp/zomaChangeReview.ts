/**
 * The review of a previewed change for the person who approves it (the Databricks approval page,
 * zomaDatabricksApproval.ts). A preview's text is written for the agent: it carries instructions, raw field
 * names and minor units. The review is written for the user: what changes, as a title, labelled rows and
 * plain notes. It never reaches an agent: the gateway seals it into the approval link and strips it from
 * every result (withoutPreviewInternals).
 */
import { formatMetaMinor } from '../utils/metaCurrency';

export interface ChangeReviewRow {
  label: string;
  value: string;
}

export interface ChangeReview {
  /** What the change does, e.g. "Raise the daily budget". */
  title: string;
  rows: ChangeReviewRow[];
  /** Warnings the user must see before approving, in plain words. */
  notes: string[];
}

const MAX_TITLE = 120;
const MAX_LABEL = 40;
// Capped so a full review still fits in the approval link (zomaDatabricksApproval.ts).
const MAX_VALUE = 160;
const MAX_ROWS = 10;
const MAX_NOTES = 3;
const MAX_NOTE = 220;

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const clean = (s: unknown) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');

/** A review with every part trimmed and capped (it travels inside the approval link). */
export function changeReview(title: string, rows: ChangeReviewRow[], notes: string[] = []): ChangeReview {
  return {
    title: cut(clean(title) || 'Change your ads', MAX_TITLE),
    rows: rows
      .map((r) => ({ label: cut(clean(r.label), MAX_LABEL), value: cut(clean(r.value), MAX_VALUE) }))
      .filter((r) => r.label && r.value)
      .slice(0, MAX_ROWS),
    notes: notes.map((n) => cut(clean(n), MAX_NOTE)).filter(Boolean).slice(0, MAX_NOTES),
  };
}

/** A review in the shape above, or null (anything else is never shown). */
export function asChangeReview(value: unknown): ChangeReview | null {
  const v = value as any;
  if (!v || typeof v !== 'object' || typeof v.title !== 'string' || !Array.isArray(v.rows) || !Array.isArray(v.notes)) return null;
  const rows = v.rows.filter((r: any) => r && typeof r.label === 'string' && typeof r.value === 'string');
  return changeReview(v.title, rows, v.notes.filter((n: unknown) => typeof n === 'string'));
}

/** Fields of a preview that are for Zoma itself (the approval page and the Databricks approval check), never for an agent. */
const PREVIEW_INTERNALS = ['review', 'spend_cannot_rise'];

/** The result without its internal fields: what an agent receives. */
export function withoutPreviewInternals<T>(result: T): T {
  const r = result as any;
  if (!r || typeof r !== 'object' || Array.isArray(r) || !PREVIEW_INTERNALS.some((k) => k in r)) return result;
  const rest = { ...r };
  for (const k of PREVIEW_INTERNALS) delete rest[k];
  return rest as T;
}

// ---------------------------------------------------------------------------------------------------------------
// From a provider's own preview lines
// ---------------------------------------------------------------------------------------------------------------

/** Sentences addressed to the agent (`PAUSE_AND_VERIFY: offer to …`), never to the user. */
const AGENT_SENTENCE = /[^.]*\b[A-Z][A-Z0-9]*_[A-Z0-9_]+:[^.]*(\.|$)/g;
const PREVIEW_HEADER = /^PREVIEW\b.*nothing has changed yet\.?$/i;
/** `Daily budget: $30.00 → $31.00`: a short label, then the value. */
const LABELLED = /^([A-Z][A-Za-z0-9 ()/'-]{0,38}):\s+(.+)$/;

const humanField = (field: string) => {
  const words = field.replace(/[_.]+/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : field;
};

/**
 * A review made from a provider's preview lines, for providers whose lines are already written for people
 * ("Change budget "Main": $30.00 → $31.00 a day", "Status: ENABLED — …"). The first action line is the title,
 * "Label: value" lines are rows, other lines are notes; agent-only sentences are dropped.
 */
export function reviewFromPreviewLines(lines: string[]): ChangeReview {
  const kept = lines
    .flatMap((l) => String(l ?? '').split('\n'))
    .map((l) => l.replace(AGENT_SENTENCE, '').trim())
    .filter((l) => l && !PREVIEW_HEADER.test(l));
  let title = '';
  const rows: ChangeReviewRow[] = [];
  const notes: string[] = [];
  let inChanges = false;
  for (const line of kept) {
    if (/^Changes \(current → proposed\):?$/i.test(line)) {
      inChanges = true;
      continue;
    }
    const bullet = /^-\s+([\w.]+):\s+(.+)$/.exec(line);
    if (inChanges && bullet) {
      rows.push({ label: humanField(bullet[1]), value: bullet[2] });
      continue;
    }
    inChanges = false;
    const stays = /^Status stays (\w+)\.?$/i.exec(line);
    if (stays) {
      rows.push({ label: 'Status', value: `Stays ${stays[1].toLowerCase()}` });
      continue;
    }
    const labelled = LABELLED.exec(line);
    if (labelled && !/^Warning$/i.test(labelled[1])) {
      rows.push({ label: labelled[1], value: labelled[2].replace(/\.$/, '') });
    } else if (!title) {
      title = line.replace(/\.$/, '');
    } else {
      notes.push(line.replace(/^Warning:\s*/i, ''));
    }
  }
  return changeReview(title || 'Change your ads', rows, notes);
}

// ---------------------------------------------------------------------------------------------------------------
// Meta ads writes (meta_ads_write), from the change itself
// ---------------------------------------------------------------------------------------------------------------

const META_NOUN: Record<string, string> = {
  CAMPAIGN: 'campaign',
  AD_SET: 'ad set',
  AD: 'ad',
  AD_CREATIVE: 'ad creative',
};

const META_LABEL: Record<string, string> = {
  daily_budget: 'Daily budget',
  lifetime_budget: 'Lifetime budget',
  spend_cap: 'Spend limit',
  bid_amount: 'Bid',
  bid_strategy: 'Bid strategy',
  start_time: 'Starts',
  end_time: 'Ends',
  name: 'Name',
  targeting: 'Targeting',
  creative_id: 'Creative',
  optimization_goal: 'Optimisation goal',
  billing_event: 'Billing event',
};

const META_MONEY = new Set(['daily_budget', 'lifetime_budget', 'spend_cap', 'bid_amount']);

function plain(v: unknown): string {
  if (v === undefined || v === null || v === '') return 'not set';
  return typeof v === 'object' ? 'set' : String(v);
}

export interface MetaChangeReviewInput {
  entity: string;
  action: string;
  accountId: string;
  /** The ad account's name, when known. */
  accountName?: string;
  /** Proposed params as the caller sent them (major units). */
  params: Record<string, any>;
  /** The same params with money in minor units (what is sent to Meta). */
  minorParams: Record<string, any>;
  currency?: string;
  /** The item as Meta has it now (UPDATE), or null when unread. */
  prior: Record<string, any> | null;
  /** A bid strategy the write adds (campaignBidStrategyDefault). */
  addedBidStrategy?: string;
  notes?: string[];
}

/** The review of one meta_ads_write call. */
export function metaChangeReview(input: MetaChangeReviewInput): ChangeReview {
  const { entity, action, prior, currency } = input;
  const noun = META_NOUN[entity] ?? entity.toLowerCase().replace(/_/g, ' ');
  const status = typeof input.params.status === 'string' ? input.params.status.toUpperCase() : '';
  const money = (minor: unknown) => (minor === undefined || minor === null || minor === '' ? 'not set' : formatMetaMinor(minor, currency) ?? `${minor} (minor units)`);

  const changed = Object.keys(input.params)
    .filter((k) => input.params[k] !== undefined && k !== 'status')
    .map((k) => (k === 'budget_amount' ? 'daily_budget' : k));

  const rows: ChangeReviewRow[] = [];
  const name = clean(prior?.name) || clean(input.params.name);
  if (name) rows.push({ label: noun[0].toUpperCase() + noun.slice(1), value: name });
  rows.push({ label: 'Ad account', value: input.accountName ? `${input.accountName} (${input.accountId})` : input.accountId });

  let direction: 'raise' | 'lower' | 'change' | null = null;
  for (const field of changed) {
    const label = META_LABEL[field] ?? humanField(field);
    if (META_MONEY.has(field)) {
      const after = input.minorParams[field] ?? input.params[field];
      const before = prior ? prior[field] : undefined;
      let value = action === 'CREATE' ? money(after) : prior ? `${money(before)} → ${money(after)}` : `${money(after)} (current amount could not be read)`;
      const delta = Number(after) - Number(before);
      if (prior && before !== undefined && before !== null && before !== '' && Number.isFinite(delta) && delta !== 0) {
        const step = formatMetaMinor(Math.abs(delta), currency);
        if (step) value += ` (${delta > 0 ? '+' : '−'}${step}${field === 'daily_budget' ? ' a day' : ''})`;
        if (changed.length === 1) direction = delta > 0 ? 'raise' : 'lower';
      }
      rows.push({ label, value });
    } else if (field === 'targeting' && action === 'UPDATE') {
      rows.push({ label, value: 'Replaced with the new targeting' });
    } else if (action === 'UPDATE') {
      rows.push({ label, value: `${prior ? plain(prior[field]) : 'current value unknown'} → ${plain(input.params[field])}` });
    } else {
      rows.push({ label, value: plain(input.params[field]) });
    }
  }
  if (input.addedBidStrategy) {
    rows.push({ label: 'Bid strategy', value: `${prior ? plain(prior.bid_strategy) : 'not set'} → ${input.addedBidStrategy}` });
  }

  const priorStatus = typeof prior?.status === 'string' ? prior.status.toUpperCase() : '';
  rows.push({
    label: 'Status',
    value: action === 'CREATE' || action === 'COPY' || action === 'BULK_CREATE'
      ? 'Created paused: nothing runs until you turn it on'
      : status === 'ACTIVE'
        ? 'Turns on: starts delivering and spending as soon as Meta applies it'
        : status === 'PAUSED'
          ? 'Pauses: stops delivering'
          : priorStatus === 'PAUSED'
            ? 'Stays paused'
            : priorStatus === 'ACTIVE'
              ? 'Stays on'
              : 'Unchanged',
  });

  const moneyField = changed.find((f) => META_MONEY.has(f));
  const title = action === 'UPDATE'
    ? status === 'ACTIVE'
      ? `Turn on this ${noun}`
      : direction && moneyField
        ? `${direction === 'raise' ? 'Raise' : 'Lower'} the ${(META_LABEL[moneyField] ?? humanField(moneyField)).toLowerCase()}`
        : moneyField && changed.length === 1
          ? `Change the ${(META_LABEL[moneyField] ?? humanField(moneyField)).toLowerCase()}`
          : `Change this ${noun}`
    : action === 'CREATE'
      ? `Create a ${noun}`
      : `${action.charAt(0)}${action.slice(1).toLowerCase().replace(/_/g, ' ')} ${noun}`;

  return changeReview(title, rows, input.notes ?? []);
}
