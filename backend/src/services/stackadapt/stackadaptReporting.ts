/**
 * StackAdapt read-only reporting (ENG-2491): the actions behind `call_stackadapt_reporting_api`.
 *
 * ASSUMED SCHEMA — UNVERIFIED UNTIL A REAL TOKEN. StackAdapt's GraphQL reference sits behind a login
 * (docs.stackadapt.com/graphql), so the documents below are written to the public API's documented shape as we
 * understand it (Relay-style connections, per-object delivery queries) and have NOT been run against the live API.
 * Assumed names, each to be confirmed by introspection with a real token:
 *   - auth:          `Authorization: Bearer <token>` header
 *   - pagination:    `first`, `after`; connection fields `nodes`, `pageInfo { hasNextPage endCursor }`
 *   - advertisers:   root `advertisers`; node `id`, `name`
 *   - campaigns:     root `campaigns(filterBy: { advertiserIds })`; node `id`, `name`, `campaignStatus { state }`,
 *                    `advertiser { id name }`
 *   - delivery:      roots `campaignDelivery`, `lineItemDelivery`, `adDelivery`, each taking
 *                    `date: { from, to }` (YYYY-MM-DD), `filterBy: { advertiserIds, campaignIds }`,
 *                    `granularity: TOTAL`, `dataType: TABLE`, and answering
 *                    `... on <X>DeliveryOutcome { records(first, after) { nodes { ... } pageInfo } }`
 *   - record keys:   `campaign { id name }`, `lineItem { id name }`, `ad { id name }`
 *   - metrics:       `metrics { cost impressions clicks ctr conversions cpa }`
 * Every name lives in this file only, so a correction after introspection is local. Normalization below accepts
 * numbers or numeric strings and recomputes ctr/cpa when they are missing, so a small shape drift degrades to
 * nulls rather than wrong numbers.
 */
import { StackAdaptError, stackAdaptQuery, StackAdaptQueryOptions } from './stackadaptGraphqlClient';

export const STACKADAPT_ACTIONS = ['list_advertisers', 'list_campaigns', 'campaign_stats', 'line_item_stats', 'creative_stats'] as const;
export type StackAdaptAction = (typeof STACKADAPT_ACTIONS)[number];

const DEFAULT_PAGE = 50;
const MAX_PAGE = 100;
const MAX_IDS = 50;
const MAX_RANGE_DAYS = 366;
// Stats records are read in pages of STATS_PAGE, at most MAX_STATS_PAGES pages per call; past that the answer says
// truncated: true (rows and totals then cover only what was read).
const STATS_PAGE = 100;
export const MAX_STATS_PAGES = 10;

const PAGE_INFO = 'pageInfo { hasNextPage endCursor }';
const METRICS = 'metrics { cost impressions clicks ctr conversions cpa }';

export const ADVERTISERS_QUERY = `query StackAdaptAdvertisers($first: Int, $after: String) {
  advertisers(first: $first, after: $after) { nodes { id name } ${PAGE_INFO} }
}`;

export const CAMPAIGNS_QUERY = `query StackAdaptCampaigns($first: Int, $after: String, $advertiserIds: [ID!]) {
  campaigns(first: $first, after: $after, filterBy: { advertiserIds: $advertiserIds }) {
    nodes { id name campaignStatus { state } advertiser { id name } }
    ${PAGE_INFO}
  }
}`;

function deliveryQuery(root: string, outcome: string, entity: string): string {
  return `query StackAdapt_${root}($from: Date!, $to: Date!, $advertiserIds: [ID!], $campaignIds: [ID!], $first: Int, $after: String) {
  ${root}(date: { from: $from, to: $to }, filterBy: { advertiserIds: $advertiserIds, campaignIds: $campaignIds }, granularity: TOTAL, dataType: TABLE) {
    ... on ${outcome} { records(first: $first, after: $after) { nodes { ${entity} { id name } ${METRICS} } ${PAGE_INFO} } }
  }
}`;
}

const STATS: Record<'campaign_stats' | 'line_item_stats' | 'creative_stats', { root: string; entity: string; query: string; label: string }> = {
  campaign_stats: { root: 'campaignDelivery', entity: 'campaign', label: 'campaigns', query: deliveryQuery('campaignDelivery', 'CampaignDeliveryOutcome', 'campaign') },
  line_item_stats: { root: 'lineItemDelivery', entity: 'lineItem', label: 'line items', query: deliveryQuery('lineItemDelivery', 'LineItemDeliveryOutcome', 'lineItem') },
  creative_stats: { root: 'adDelivery', entity: 'ad', label: 'creatives', query: deliveryQuery('adDelivery', 'AdDeliveryOutcome', 'ad') },
};

export interface StackAdaptToolArgs {
  action?: unknown;
  advertiser_id?: unknown;
  campaign_ids?: unknown;
  start_date?: unknown;
  end_date?: unknown;
  first?: unknown;
  after?: unknown;
}

export interface NormalizedMetrics {
  spend: number | null;
  impressions: number | null;
  clicks: number | null;
  ctr: number | null;
  conversions: number | null;
  cpa: number | null;
}

function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

const round = (v: number | null, places: number) => (v == null ? null : Number(v.toFixed(places)));

/** StackAdapt's metric names to ours. ctr is a fraction (0.0123 = 1.23%); recomputed from clicks/impressions when absent. */
export function normalizeMetrics(raw: any): NormalizedMetrics {
  const spend = num(raw?.cost ?? raw?.spend);
  const impressions = num(raw?.impressions);
  const clicks = num(raw?.clicks);
  const conversions = num(raw?.conversions);
  let ctr = num(raw?.ctr);
  if (ctr == null && impressions != null && clicks != null) ctr = impressions > 0 ? clicks / impressions : null;
  let cpa = num(raw?.cpa);
  if (cpa == null && spend != null && conversions != null) cpa = conversions > 0 ? spend / conversions : null;
  return {
    spend: round(spend, 2),
    impressions,
    clicks,
    ctr: round(ctr, 6),
    conversions,
    cpa: round(cpa, 2),
  };
}

function totals(rows: NormalizedMetrics[]): NormalizedMetrics {
  const sum = (k: keyof NormalizedMetrics) => {
    const vals = rows.map((r) => r[k]).filter((v): v is number => v != null);
    return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
  };
  return normalizeMetrics({ cost: sum('spend'), impressions: sum('impressions'), clicks: sum('clicks'), conversions: sum('conversions') });
}

function idArg(v: unknown, name: string): string {
  const s = typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : typeof v === 'string' ? v.trim() : '';
  if (!s || s.length > 64 || !/^[A-Za-z0-9_\-:=]+$/.test(s)) throw new StackAdaptError(`${name} must be a StackAdapt id.`, 'refused');
  return s;
}

function idsArg(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length === 0) throw new StackAdaptError('campaign_ids must be a non-empty list of ids.', 'refused');
  if (v.length > MAX_IDS) throw new StackAdaptError(`campaign_ids takes at most ${MAX_IDS} ids.`, 'refused');
  return v.map((x) => idArg(x, 'campaign_ids'));
}

function pageArg(v: unknown): number {
  if (v === undefined || v === null) return DEFAULT_PAGE;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new StackAdaptError('first must be a whole number of at least 1.', 'refused');
  return Math.min(n, MAX_PAGE);
}

function cursorArg(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || v.length > 512) throw new StackAdaptError('after must be the next_cursor from a previous page.', 'refused');
  return v;
}

function dateArg(v: unknown, name: string): string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) {
    throw new StackAdaptError(`${name} is required as YYYY-MM-DD.`, 'refused');
  }
  return v;
}

function dateRange(args: StackAdaptToolArgs): { from: string; to: string } {
  const from = dateArg(args.start_date, 'start_date');
  const to = dateArg(args.end_date, 'end_date');
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  if (days < 0) throw new StackAdaptError('start_date must be on or before end_date.', 'refused');
  if (days >= MAX_RANGE_DAYS) throw new StackAdaptError(`The date range can be at most ${MAX_RANGE_DAYS} days.`, 'refused');
  return { from, to };
}

// A connection without a nodes list is a response we don't understand, not an empty result.
const nodesOf = (conn: any, strict = false, preserveMalformed = false): any[] => {
  if (strict && (typeof conn?.pageInfo?.hasNextPage !== 'boolean')) throw new StackAdaptError('Missing pagination evidence.', 'api_error');
  if (!Array.isArray(conn?.nodes)) throw new StackAdaptError('StackAdapt answered without a list of results.', 'api_error');
  // Row-shape and page-size checks are dashboard-only (strict): Emma's own StackAdapt tool keeps its earlier tolerance.
  if (strict && (conn.nodes.length > 100 || (!preserveMalformed && conn.nodes.some((node: any) => !node || typeof node !== 'object' || Array.isArray(node))))) throw new StackAdaptError('Invalid result row.', 'api_error');
  return conn.nodes;
};
const nextCursor = (conn: any): string | null =>
  conn?.pageInfo?.hasNextPage && typeof conn.pageInfo.endCursor === 'string' ? conn.pageInfo.endCursor : null;

/** Runs one action with an already-resolved token. Never returns or embeds the token. */
export async function runStackAdaptAction(token: string, args: StackAdaptToolArgs, opts: StackAdaptQueryOptions = {}): Promise<Record<string, unknown>> {
  const action = args?.action;
  if (typeof action !== 'string' || !(STACKADAPT_ACTIONS as readonly string[]).includes(action)) {
    throw new StackAdaptError(`action must be one of: ${STACKADAPT_ACTIONS.join(', ')}.`, 'refused');
  }

  if (action === 'list_advertisers') {
    const data = await stackAdaptQuery(token, ADVERTISERS_QUERY, { first: pageArg(args.first), after: cursorArg(args.after) ?? null }, opts);
    const advertisers = nodesOf(data?.advertisers, opts.requireCompletePageInfo).map((n) => ({ id: String(n?.id ?? ''), name: n?.name ?? null }));
    return {
      action,
      advertisers,
      next_cursor: nextCursor(data?.advertisers),
      ...(data?.advertisers?.pageInfo?.hasNextPage && !nextCursor(data.advertisers) ? { truncated: true } : {}),
      ...(advertisers.length === 0 ? { note: 'No advertisers are visible to this StackAdapt token.' } : {}),
    };
  }

  if (action === 'list_campaigns') {
    const advertiserIds = args.advertiser_id === undefined || args.advertiser_id === null ? null : [idArg(args.advertiser_id, 'advertiser_id')];
    const data = await stackAdaptQuery(token, CAMPAIGNS_QUERY, { first: pageArg(args.first), after: cursorArg(args.after) ?? null, advertiserIds }, opts);
    const campaigns = nodesOf(data?.campaigns, opts.requireCompletePageInfo).map((n) => ({
      id: String(n?.id ?? ''),
      name: n?.name ?? null,
      status: n?.campaignStatus?.state ?? null,
      advertiser_id: n?.advertiser?.id != null ? String(n.advertiser.id) : null,
      advertiser_name: n?.advertiser?.name ?? null,
    }));
    return {
      action,
      campaigns,
      next_cursor: nextCursor(data?.campaigns),
      ...(data?.campaigns?.pageInfo?.hasNextPage && !nextCursor(data.campaigns) ? { truncated: true } : {}),
      ...(campaigns.length === 0 ? { note: advertiserIds ? 'No campaigns found for that advertiser.' : 'No campaigns are visible to this StackAdapt token.' } : {}),
    };
  }

  const spec = STATS[action as keyof typeof STATS];
  const { from, to } = dateRange(args);
  const campaignIds = idsArg(args.campaign_ids) ?? null;
  const advertiserIds = args.advertiser_id === undefined || args.advertiser_id === null ? null : [idArg(args.advertiser_id, 'advertiser_id')];
  const records: any[] = [];
  let after: string | null = null;
  let truncated = false;
  let cursorMissing = false;
  for (let page = 0; ; page++) {
    if (page === MAX_STATS_PAGES) { truncated = true; break; }
    const data: any = await stackAdaptQuery(token, spec.query, { from, to, advertiserIds, campaignIds, first: STATS_PAGE, after }, opts);
    const conn = data?.[spec.root]?.records;
    // Dashboard stats keep malformed rows as invalid-id sentinels so its row
    // normalizer can mark partial without dropping valid neighbors. Discovery
    // keeps rejecting malformed nodes: advertiser selection must fail closed.
    records.push(...nodesOf(conn, opts.requireCompletePageInfo, opts.requireCompletePageInfo));
    after = nextCursor(conn);
    // More records exist but StackAdapt gave no way to read them: what was read is partial.
    if (!after && conn?.pageInfo?.hasNextPage) { truncated = true; cursorMissing = true; }
    if (!after) break;
  }
  const rows = records.map((r) => {
    const entity = r?.[spec.entity] ?? {};
    const id = typeof entity.id === 'string' || (typeof entity.id === 'number' && Number.isSafeInteger(entity.id)) ? String(entity.id) : null;
    return { id, name: entity?.name ?? null, ...normalizeMetrics(r?.metrics) };
  });
  // totals / truncated / truncation_note come before rows: Emma sees only the first 20,000 chars of a tool result (toolDispatch.ts).
  return {
    action,
    date_range: { start_date: from, end_date: to },
    metric_notes: 'spend is in the account currency; ctr is a fraction (0.01 = 1%); cpa = spend / conversions, null when there are no conversions.',
    totals: totals(rows),
    ...(truncated
      ? {
        truncated: true,
        truncation_note: `${cursorMissing
          ? `StackAdapt reported more ${spec.label} but gave no cursor to read them`
          : `Only the first ${MAX_STATS_PAGES * STATS_PAGE} ${spec.label} were read`}; rows and totals cover those only. Narrow the range or filter by advertiser_id or campaign_ids for complete numbers.`,
      }
      : {}),
    rows,
    ...(rows.length === 0 ? { note: `No delivery for these ${spec.label} between ${from} and ${to}.` } : {}),
  };
}
