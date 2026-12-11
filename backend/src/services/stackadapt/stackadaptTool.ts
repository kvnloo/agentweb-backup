/**
 * `call_stackadapt_reporting_api` (ENG-2491): one read-only tool, registered with both Emma's registry
 * (emma/stackadaptTools.ts) and the public MCP registry (mcp/server/stackadaptReportingTool.ts).
 *
 * Ships dark: it is offered only when the caller's org has a StackAdapt token connected (agentModeService
 * getFilteredTools for Emma; toolDiscovery for MCP tools/list and emma_search_tools). Execution resolves the token
 * from the caller's own org every time, so naming the tool without a connection only returns "not connected".
 */
import { resolveStackAdapt } from './stackadaptConnection';
import { runStackAdaptAction, STACKADAPT_ACTIONS, StackAdaptToolArgs } from './stackadaptReporting';
import { scrubStackAdaptSecrets, StackAdaptError, StackAdaptQueryOptions } from './stackadaptGraphqlClient';

export const STACKADAPT_TOOL_NAME = 'call_stackadapt_reporting_api';

export const STACKADAPT_TOOL_DEFINITION = {
  name: STACKADAPT_TOOL_NAME,
  description:
    "Read-only reporting from the organization's connected StackAdapt account. Nothing in StackAdapt is changed. " +
    'Actions: list_advertisers; list_campaigns (optionally for one advertiser_id); campaign_stats, line_item_stats and ' +
    'creative_stats for a start_date..end_date range (YYYY-MM-DD), optionally narrowed by advertiser_id or campaign_ids. ' +
    'Stats return spend, impressions, clicks, ctr (a fraction), conversions and cpa per row plus totals; truncated: true ' +
    'means only the first rows were read, so narrow the range or filters. ' +
    'Lists page with first and the returned next_cursor (pass it as after).',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: [...STACKADAPT_ACTIONS], description: 'Which report to read.' },
      advertiser_id: { type: 'string', description: 'A StackAdapt advertiser id (from list_advertisers).' },
      campaign_ids: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'StackAdapt campaign ids (from list_campaigns).' },
      start_date: { type: 'string', description: 'First day of the range, YYYY-MM-DD. Required for the *_stats actions.' },
      end_date: { type: 'string', description: 'Last day of the range, YYYY-MM-DD, inclusive. Required for the *_stats actions.' },
      first: { type: 'number', description: 'Page size for the list actions (default 50, max 100).' },
      after: { type: 'string', description: 'next_cursor from the previous page of a list action.' },
    },
    required: ['action'],
    additionalProperties: false,
  },
};

function userIdOf(context: any): string {
  const id = context?.userId ?? context?.agentUserId;
  return typeof id === 'string' ? id : '';
}

/**
 * The tool body. Errors come back as `{ success: false, error_type, error }` with plain wording; neither the token nor
 * any raw StackAdapt response that could echo it is ever included.
 */
export async function executeStackAdaptReportingTool(args: unknown, context?: any, opts: StackAdaptQueryOptions = {}): Promise<Record<string, unknown>> {
  const resolved = await resolveStackAdapt(userIdOf(context));
  if (!resolved.ok) return { success: false, error_type: resolved.reason, error: resolved.message };
  try {
    const result = await runStackAdaptAction(resolved.token, (args ?? {}) as StackAdaptToolArgs, opts);
    return { success: true, ...result };
  } catch (error) {
    if (error instanceof StackAdaptError) {
      if (error.kind === 'unauthorized') {
        return {
          success: false,
          error_type: 'unauthorized',
          error: 'StackAdapt rejected the saved API token (revoked or expired). Reconnect StackAdapt in Settings.',
        };
      }
      if (error.kind === 'rate_limited') {
        return {
          success: false,
          error_type: 'rate_limited',
          error: `StackAdapt is rate-limiting requests. Try again ${error.retryAfterSeconds ? `in ${error.retryAfterSeconds} seconds` : 'in a minute'}.`,
          ...(error.retryAfterSeconds ? { retry_after_seconds: error.retryAfterSeconds } : {}),
        };
      }
      return { success: false, error_type: error.kind, error: scrubStackAdaptSecrets(error.message, resolved.token) };
    }
    console.error('[StackAdapt] reporting call failed:', scrubStackAdaptSecrets(error instanceof Error ? error.message : String(error), resolved.token));
    return { success: false, error_type: 'api_error', error: 'The StackAdapt report could not be read. Try again shortly.' };
  }
}
