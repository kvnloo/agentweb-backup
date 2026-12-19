/**
 * ENG-2747 / ENG-2781 decision 4 (Harsha, 2026-11-03, option B) made Zoma read-only on Databricks,
 * because an agent running inside a Databricks workflow can confirm its own previews.
 *
 * Stage 1 of Databricks write access (Harsha, 2026-12-16): writes that cannot raise spend are open
 * to Databricks callers. Everything that could raise spend or destroy something stays refused until
 * stage 2 puts a server-enforced human approval in front of it:
 *   - turning anything on (isZomaPublishWrite: Meta status ACTIVE, Google ENABLED, X / LinkedIn ACTIVATE),
 *   - any budget, bid, cost, spend cap or schedule field on an UPDATE (a raise cannot be told from a cut
 *     without a read, so neither is allowed here),
 *   - deletes and removals, boosting a post, experiments, catalogs and pixel connections.
 * Creates stay allowed with their budgets: every create on the guarded paths is PAUSED or DRAFT and
 * spends nothing until a separate activation, which is refused above.
 *
 * How a Databricks caller is recognised: Databricks connects to Zoma over OAuth, registering a
 * client whose redirect URI is on the customer's workspace host (documented as
 * https://<workspace-hostname>/login/oauth/http.html). Any OAuth client with a redirect URI on a
 * Databricks host is treated as Databricks-origin. `aw_` keys and Zoma device tokens carry no
 * client, so the Databricks listing must offer OAuth only.
 *
 * What a Databricks caller may call (deny-by-default):
 *   - the stage-1 writes described above (isDatabricksStage1Write),
 *   - tools in READ_ONLY_TOOLKIT_TOOLS (verified reads),
 *   - zoma_status, zoma_usage, ads_get_errors, ads_get_help_article (onboarding / local reads),
 *     (including meta_ads_read and google_ads_read, ENG-3193),
 *   - the legacy call_meta_marketing_api (still callable, no longer listed) with a read action
 *     (LIST, GET, PREVIEW, SEARCH, GET_MATCH_QUALITY) and no confirm / preview_token.
 * Everything else, including tools added later, is refused and hidden from tools/list.
 * Tools that cannot work for any customer (ZOMA_UNAVAILABLE_TOOLS, zomaUnavailableTools.ts) are left off every list.
 */
import { READ_ONLY_TOOLKIT_TOOLS } from './toolkitToolAnnotations';
import { ZOMA_UNAVAILABLE_TOOLS } from './zomaUnavailableTools';
import { isZomaPublishWrite } from './zomaBilling';

/** Hosts Databricks serves workspaces from (AWS, Azure, GCP). Matched as a dot-boundary suffix. */
const DATABRICKS_HOST_SUFFIXES = [
  'databricks.com', // AWS and GCP workspaces
  'azuredatabricks.net', // Azure
  'databricks.azure.cn', // Azure China
  'cloud.databricks.us', // AWS GovCloud
  'databricksapps.com', // Databricks Apps
];

const DATABRICKS_EXTRA_ALLOWED = new Set(['zoma_status', 'zoma_usage', 'ads_get_errors', 'ads_get_help_article']);

/** Same list as META_TOOLKIT_V1_ACTIONS in metaToolkitManifest.ts (kept local to avoid an import cycle). */
const MARKETING_API_READ_ACTIONS = new Set(['LIST', 'GET', 'PREVIEW', 'SEARCH', 'GET_MATCH_QUALITY']);

export function isDatabricksRedirectUri(uri: string): boolean {
  let host: string;
  try {
    host = new URL(uri).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return false;
  }
  return DATABRICKS_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
}

export function isDatabricksClient(redirectUris: readonly string[] | null | undefined): boolean {
  return Array.isArray(redirectUris) && redirectUris.some((u) => typeof u === 'string' && isDatabricksRedirectUri(u));
}

/** The write tools a Databricks caller sees; which of their calls run is decided by isDatabricksStage1Write. */
export const DATABRICKS_STAGE1_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'meta_ads_write',
  'google_ads_write',
  'x_ads_write',
  'linkedin_ads_write',
  'zoma_audiences_write',
  'zoma_prepare_upload',
]);

/**
 * Field names that can raise what an existing item spends: budgets, bids, costs, spend caps, amounts
 * and schedules. Matched on any key of an UPDATE, case-insensitively, so a field added later is refused
 * rather than let through.
 */
const SPEND_FIELD = /budget|bid|cost|spend|amount|micro|cap|start_time|end_time|schedule/i;

function hasSpendField(value: Record<string, unknown>): boolean {
  return Object.keys(value).some((k) => SPEND_FIELD.test(k));
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.toUpperCase() : '';
}

/**
 * Stage 1: true when this write cannot raise spend (and is not a delete). Pure: decided from the
 * arguments alone, before any upstream call. Anything it does not recognise is refused.
 */
export function isDatabricksStage1Write(toolName: string, args: unknown): boolean {
  if (!DATABRICKS_STAGE1_WRITE_TOOLS.has(toolName)) return false;
  try {
    return stage1Decision(toolName, args);
  } catch {
    return false; // unreadable arguments are refused, never let through
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stage1Decision(toolName: string, args: unknown): boolean {
  const a: Record<string, any> = isPlainObject(args) ? args : {};
  const action = text(a.action);
  switch (toolName) {
    case 'zoma_prepare_upload':
      return true; // a signed upload slot: nothing reaches an ad account
    case 'zoma_audiences_write':
      return ['CREATE', 'UPDATE', 'ADD_USERS', 'REMOVE_USERS', 'EXCLUDE_CUSTOMERS'].includes(action);
    case 'meta_ads_write': {
      const params: Record<string, any> = isPlainObject(a.params) ? a.params : {};
      if (isZomaPublishWrite('meta', a) || text(params.status) === 'ACTIVE') return false;
      if (['CREATE', 'COPY', 'BULK_CREATE', 'UPLOAD_IMAGE', 'UPLOAD_VIDEO'].includes(action)) return true;
      // An UPDATE's changes must be readable here: params that are not a plain object are refused.
      return action === 'UPDATE' && isPlainObject(a.params) && !hasSpendField(params);
    }
    case 'google_ads_write':
      if (isZomaPublishWrite('google_ads', a) || text(a.status) === 'ENABLED') return false;
      if (['CREATE', 'ADD', 'ADD_NEGATIVE', 'UPLOAD'].includes(action)) return true;
      return action === 'UPDATE' && !hasSpendField(a);
    case 'x_ads_write':
    case 'linkedin_ads_write':
      if (isZomaPublishWrite(toolName === 'x_ads_write' ? 'x_ads' : 'linkedin_ads', a)) return false;
      if (action === 'CREATE' || action === 'PAUSE') return true;
      return action === 'UPDATE' && !hasSpendField(a);
    default:
      return false;
  }
}

/** True when a Databricks-origin caller may make this call. */
export function isDatabricksAllowedCall(toolName: string, args: unknown): boolean {
  if (READ_ONLY_TOOLKIT_TOOLS.has(toolName) || DATABRICKS_EXTRA_ALLOWED.has(toolName)) return true;
  if (isDatabricksStage1Write(toolName, args)) return true;
  if (toolName === 'call_meta_marketing_api') {
    const a = (args ?? {}) as Record<string, unknown>;
    return MARKETING_API_READ_ACTIONS.has(String(a.action ?? '')) && a.confirm === undefined && a.preview_token === undefined;
  }
  return false;
}

export const DATABRICKS_READ_ONLY_MESSAGE =
  'Not available from Databricks yet: this call could raise spend or delete something (turning ads on, changing a budget, bid or schedule, ' +
  'deleting, boosting a post, experiments, catalogs or pixel connections). From Databricks, Zoma can read and report, and make changes ' +
  'that cannot raise spend: create paused or draft items, pause, edit names, targeting and ads, and manage audiences. ' +
  'To make this change, connect Zoma directly from Claude, ChatGPT, Codex or Cursor (https://api.agentweb.pro/api/meta-toolkit/skill.md).';

/**
 * The tools a Databricks-origin caller sees: allowed tools that can work today. Meta and Google reads are
 * their own read-only tools (meta_ads_read, google_ads_read — ENG-3193), so nothing needs narrowing here.
 */
export function databricksToolView<T extends { name: string }>(tools: T[]): T[] {
  return tools.filter(
    (tool) =>
      (READ_ONLY_TOOLKIT_TOOLS.has(tool.name) || DATABRICKS_EXTRA_ALLOWED.has(tool.name) || DATABRICKS_STAGE1_WRITE_TOOLS.has(tool.name)) &&
      !ZOMA_UNAVAILABLE_TOOLS.has(tool.name),
  );
}
