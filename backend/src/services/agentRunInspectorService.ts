import {
  EVT_DECISION,
  EVT_RUN_COMPLETED,
  EVT_RUN_FAILED,
  EVT_RUN_STARTED,
  EVT_RUN_VERDICT,
  EVT_TOOL_DEFERRED,
  EVT_TOOL_FAILED,
  EVT_TOOL_INVOKED,
  EVT_TOOL_SUCCEEDED,
} from '../loops/instances/agent-mode/eventTypes';
import { isBrowserTypingTool, maskBrowserTypedValues } from '../utils/browserTypedValues';

export interface AgentRunEventRow {
  eventType: string;
  subjectId: string;
  ts: string;
  dimensions?: Record<string, string | number | boolean | null>;
}

export interface AgentRunDecisionSummary {
  ts: string;
  iteration?: number;
  toolNames: string[];
  toolArgKeys?: string;
  toolArgsPreview?: string;
  decisionExplanation?: string;
  explanationSource?: string;
  toolPolicyFlags?: string;
  toolPolicySummary?: string;
  argsRepairedCount?: number;
  schemaErrorCount?: number;
}

export interface AgentRunToolOutcomeSummary {
  ts: string;
  eventType: typeof EVT_TOOL_INVOKED | typeof EVT_TOOL_SUCCEEDED | typeof EVT_TOOL_FAILED | typeof EVT_TOOL_DEFERRED;
  iteration?: number;
  toolName?: string;
  durationMs?: number;
  errorClass?: string;
  errorMessage?: string;
  failureType?: string;
  /** Full args of a FAILED call (capped + redacted at write time) — root-cause material. */
  failedArgsJson?: string;
}

export interface AgentRunChatContext {
  found: boolean;
  sessionId: string;
  title?: string;
  portalType?: string;
  pageIdentifier?: string;
  sessionType?: string;
  createdAt?: string;
  updatedAt?: string;
  messageCount: number;
  firstUserMessage?: string;
  lastUserMessage?: string;
  lastAssistantMessage?: string;
  customerPortalUrl?: string;
}

export interface AgentRunChatSessionRow {
  sessionId?: string;
  title?: string;
  portalType?: string;
  pageIdentifier?: string;
  sessionType?: string;
  createdAt?: string;
  updatedAt?: string;
  messageCount?: number;
}

export interface AgentRunChatMessageRow {
  messageIndex?: number;
  message?: {
    role?: string;
    content?: unknown;
  };
  role?: string;
  content?: unknown;
}

export interface AgentRunSummary {
  runId: string;
  sessionId?: string;
  userId?: string;
  llmModel?: string;
  sessionType?: string;
  startedAt?: string;
  completedAt?: string;
  status: 'running' | 'completed' | 'failed' | 'unknown';
  toolCalls: number;
  failedToolCalls: number;
  /** Tool calls DEFERRED (skipped without executing, ENG-103) — counted
   * separately from success/failure: NOT part of toolCalls or failedToolCalls. */
  deferredToolCalls: number;
  durationMs?: number;
  /** Durable outcome verdict from the agent_run_verdict spine event. */
  outcomeVerdict?: 'ok' | 'degraded' | 'failed';
  outcomeReasons?: string;
  flags: AgentRunFlagSummary[];
  decisions: AgentRunDecisionSummary[];
  outcomes: AgentRunToolOutcomeSummary[];
  events: AgentRunEventRow[];
  chat?: AgentRunChatContext;
}

export interface AgentRunFlagSummary {
  code: string;
  severity: 'info' | 'warning' | 'critical';
  message: string;
  evidence?: string;
}

export function buildAgentRunSummaries(rows: AgentRunEventRow[]): AgentRunSummary[] {
  const byRun = new Map<string, AgentRunEventRow[]>();
  for (const row of rows) {
    if (!row.subjectId) continue;
    const bucket = byRun.get(row.subjectId) ?? [];
    bucket.push(row);
    byRun.set(row.subjectId, bucket);
  }

  return [...byRun.entries()]
    .map(([runId, events]) => buildOneRunSummary(runId, events))
    .sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')));
}

export function buildAgentRunChatContext(input: {
  sessionId: string;
  session?: AgentRunChatSessionRow | null;
  messages?: AgentRunChatMessageRow[];
  customerPortalBaseUrl?: string;
}): AgentRunChatContext {
  const messages = [...(input.messages ?? [])].sort((a, b) => (a.messageIndex ?? 0) - (b.messageIndex ?? 0));
  const normalized = messages
    .map((row) => {
      const message = row.message ?? row;
      return {
        role: typeof message.role === 'string' ? message.role : undefined,
        content: summarizeMessageContent(message.content),
      };
    })
    .filter((message) => message.role && message.content);

  const userMessages = normalized.filter((message) => message.role === 'user');
  const assistantMessages = normalized.filter((message) => message.role === 'assistant');
  const messageCount = input.session?.messageCount ?? messages.length;
  const baseUrl = trimTrailingSlash(input.customerPortalBaseUrl);

  return {
    found: Boolean(input.session || messages.length),
    sessionId: input.sessionId,
    title: cleanSessionTitle(input.session?.title),
    portalType: input.session?.portalType,
    pageIdentifier: input.session?.pageIdentifier,
    sessionType: input.session?.sessionType,
    createdAt: input.session?.createdAt,
    updatedAt: input.session?.updatedAt,
    messageCount,
    firstUserMessage: userMessages[0]?.content,
    lastUserMessage: userMessages[userMessages.length - 1]?.content,
    lastAssistantMessage: assistantMessages[assistantMessages.length - 1]?.content,
    customerPortalUrl: baseUrl ? `${baseUrl}/agent-mode/${encodeURIComponent(input.sessionId)}` : undefined,
  };
}

const REDACTED = '[redacted]';
/** The recorder cuts an error message here, which can leave the first part of a typed value at the end. */
const STORED_ERROR_CHARS = 300;

/**
 * ENG-3576: rows saved before typed text was masked at write time still hold it. This hides it when they are read.
 * Text whose typed part can't be told from the row is hidden whole.
 */
function withoutTypedText(event: AgentRunEventRow): AgentRunEventRow {
  const dims = event.dimensions;
  if (!dims) return event;
  if (event.eventType === EVT_DECISION) {
    const preview = asString(dims.toolArgsPreview);
    if (!preview || !splitToolNames(dims.toolNames).some(isBrowserTypingTool)) return event;
    return { ...event, dimensions: { ...dims, toolArgsPreview: maskArgsPreview(preview) } };
  }
  const toolName = asString(dims.toolName);
  if (!toolName || !isBrowserTypingTool(toolName)) return event;
  const argsJson = asString(dims.failedArgsJson);
  const message = asString(dims.errorMessage);
  if (!argsJson && !message) return event;
  let shownArgs = REDACTED;
  let shownMessage = REDACTED;
  try {
    const { args, maskText } = maskBrowserTypedValues(toolName, argsJson ? JSON.parse(argsJson) : undefined);
    const isCut = (message?.length ?? 0) >= STORED_ERROR_CHARS;
    const masked = maskText(message ?? '', isCut);
    shownArgs = JSON.stringify(args) ?? REDACTED;
    // Without arguments only the parser's quote can be found, so any other message stays hidden.
    // The last word of a cut message can be typed text in another form (other case, URL-encoded), so it is hidden too.
    if (argsJson || masked.includes(REDACTED)) shownMessage = isCut && !masked.endsWith(REDACTED) ? masked.replace(/\S+\s*$/, '…') : masked;
  } catch {
    // Cut, or nested too deeply to mask: both stay hidden.
  }
  return {
    ...event,
    dimensions: { ...dims, ...(argsJson ? { failedArgsJson: shownArgs } : {}), ...(message ? { errorMessage: shownMessage } : {}) },
  };
}

/** The preview is a JSON list of `{ tool, args }`, cut at a fixed length. */
function maskArgsPreview(preview: string): string {
  try {
    const calls: unknown = JSON.parse(preview);
    if (!Array.isArray(calls)) return REDACTED;
    return JSON.stringify(calls.map((call) => ({ ...call, args: maskBrowserTypedValues(String(call?.tool), call?.args).args })));
  } catch {
    return REDACTED;
  }
}

function buildOneRunSummary(runId: string, events: AgentRunEventRow[]): AgentRunSummary {
  const sorted = events.map(withoutTypedText).sort((a, b) => a.ts.localeCompare(b.ts));
  const runStarted = sorted.find((e) => e.eventType === EVT_RUN_STARTED);
  const runCompleted = [...sorted].reverse().find((e) => e.eventType === EVT_RUN_COMPLETED);
  const runFailed = [...sorted].reverse().find((e) => e.eventType === EVT_RUN_FAILED);
  const firstWithDims = sorted.find((e) => e.dimensions?.sessionId || e.dimensions?.userId || e.dimensions?.llmModel);
  const terminal = runFailed ?? runCompleted;
  const verdictEvent = [...sorted].reverse().find((e) => e.eventType === EVT_RUN_VERDICT);
  const outcomeVerdict = asVerdict(verdictEvent?.dimensions?.verdict);
  const outcomeReasons = asString(verdictEvent?.dimensions?.reasons);

  const decisions: AgentRunDecisionSummary[] = sorted
    .filter((e) => e.eventType === EVT_DECISION)
    .map((e) => ({
      ts: e.ts,
      iteration: asNumber(e.dimensions?.iteration),
      toolNames: splitToolNames(e.dimensions?.toolNames),
      toolArgKeys: asString(e.dimensions?.toolArgKeys),
      toolArgsPreview: asString(e.dimensions?.toolArgsPreview),
      decisionExplanation: asString(e.dimensions?.decisionExplanation),
      explanationSource: asString(e.dimensions?.explanationSource),
      toolPolicyFlags: asString(e.dimensions?.toolPolicyFlags),
      toolPolicySummary: asString(e.dimensions?.toolPolicySummary),
      argsRepairedCount: asNumber(e.dimensions?.argsRepairedCount),
      schemaErrorCount: asNumber(e.dimensions?.schemaErrorCount),
    }));

  const outcomes: AgentRunToolOutcomeSummary[] = sorted
    .filter((e) =>
      e.eventType === EVT_TOOL_INVOKED ||
      e.eventType === EVT_TOOL_SUCCEEDED ||
      e.eventType === EVT_TOOL_FAILED ||
      e.eventType === EVT_TOOL_DEFERRED
    )
    .map((e) => ({
      ts: e.ts,
      eventType: e.eventType as AgentRunToolOutcomeSummary['eventType'],
      iteration: asNumber(e.dimensions?.iteration),
      toolName: asString(e.dimensions?.toolName),
      durationMs: asNumber(e.dimensions?.durationMs),
      errorClass: asString(e.dimensions?.errorClass),
      errorMessage: asString(e.dimensions?.errorMessage),
      failureType: asString(e.dimensions?.failureType),
      failedArgsJson: asString(e.dimensions?.failedArgsJson),
    }));

  const startedAt = runStarted?.ts ?? sorted[0]?.ts;
  const completedAt = terminal?.ts;
  const toolCalls = asNumber(terminal?.dimensions?.toolCalls) ?? outcomes.filter((o) => o.eventType === EVT_TOOL_INVOKED).length;
  const failedToolCalls = asNumber(terminal?.dimensions?.failedToolCalls) ?? outcomes.filter((o) => o.eventType === EVT_TOOL_FAILED).length;
  // Deferred calls are accounted separately — never folded into toolCalls or
  // failedToolCalls, and they never feed the run_failed/degraded verdict logic.
  const deferredToolCalls = outcomes.filter((o) => o.eventType === EVT_TOOL_DEFERRED).length;
  const status = runFailed ? 'failed' : runCompleted ? 'completed' : runStarted ? 'running' : 'unknown';
  const durationMs = durationBetween(startedAt, completedAt);

  return {
    runId,
    sessionId: asString(firstWithDims?.dimensions?.sessionId),
    userId: asString(runStarted?.dimensions?.userId ?? firstWithDims?.dimensions?.userId),
    llmModel: asString(runStarted?.dimensions?.llmModel ?? firstWithDims?.dimensions?.llmModel),
    sessionType: asString(runStarted?.dimensions?.sessionType),
    startedAt,
    completedAt,
    status,
    toolCalls,
    failedToolCalls,
    deferredToolCalls,
    durationMs,
    outcomeVerdict,
    outcomeReasons,
    flags: buildRunFlags({ status, toolCalls, failedToolCalls, durationMs, decisions, outcomes, outcomeVerdict, outcomeReasons }),
    decisions,
    outcomes,
    events: sorted,
  };
}

function buildRunFlags(input: {
  status: AgentRunSummary['status'];
  toolCalls: number;
  failedToolCalls: number;
  durationMs?: number;
  decisions: AgentRunDecisionSummary[];
  outcomes: AgentRunToolOutcomeSummary[];
  outcomeVerdict?: AgentRunSummary['outcomeVerdict'];
  outcomeReasons?: string;
}): AgentRunFlagSummary[] {
  const flags: AgentRunFlagSummary[] = [];

  if (input.outcomeVerdict === 'degraded') {
    flags.push({
      code: 'degraded_run',
      severity: 'warning',
      message: `Run completed but degraded: ${input.outcomeReasons || 'see verdict event'}.`,
    });
  }

  if (input.status === 'failed') {
    flags.push({
      code: 'run_failed',
      severity: 'critical',
      message: 'The AgentRun ended in a failed terminal state.',
    });
  }

  if (input.failedToolCalls > 0) {
    flags.push({
      code: 'failed_tool_calls',
      severity: 'critical',
      message: `${input.failedToolCalls} tool call(s) failed during this run.`,
    });
  }

  for (const outcome of input.outcomes) {
    if (outcome.errorClass !== 'repeated_failure') continue;
    if (!outcome.errorMessage?.toLowerCase().includes('retry budget')) continue;
    flags.push({
      code: 'tool_retry_budget_exceeded',
      severity: 'warning',
      message: `${outcome.toolName ?? 'A tool'} hit its per-run retry budget.`,
      evidence: outcome.toolName,
    });
  }

  if (input.toolCalls >= 12) {
    flags.push({
      code: 'high_tool_volume',
      severity: 'warning',
      message: `This run used ${input.toolCalls} tool calls. Review whether planning or batching can be tightened.`,
    });
  }

  if (input.durationMs != null && input.durationMs >= 90_000) {
    flags.push({
      code: 'long_run',
      severity: input.durationMs >= 180_000 ? 'warning' : 'info',
      message: `This run took ${Math.round(input.durationMs / 1000)} seconds.`,
    });
  }

  for (const [toolName, count] of toolInvocationCounts(input.outcomes)) {
    if (count >= 5) {
      flags.push({
        code: 'repeated_tool',
        severity: 'warning',
        message: `${toolName} was invoked ${count} times in this run.`,
        evidence: toolName,
      });
    }
  }

  for (const decision of input.decisions) {
    for (const policyFlag of parsePolicyFlags(decision.toolPolicyFlags)) {
      if (policyFlag.severity === 'info') continue;
      flags.push({
        code: policyFlag.code,
        severity: policyFlag.severity,
        message: `Tool Gateway flagged ${policyFlag.toolName}: ${policyFlag.code}.`,
        evidence: policyFlag.toolName,
      });
    }
  }

  return dedupeFlags(flags);
}

function toolInvocationCounts(outcomes: AgentRunToolOutcomeSummary[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const outcome of outcomes) {
    if (outcome.eventType !== EVT_TOOL_INVOKED || !outcome.toolName) continue;
    counts.set(outcome.toolName, (counts.get(outcome.toolName) ?? 0) + 1);
  }
  return counts;
}

function parsePolicyFlags(raw: string | undefined): Array<{ toolName: string; code: string; severity: AgentRunFlagSummary['severity'] }> {
  if (!raw) return [];
  return raw.split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [toolName = 'unknown', code = 'policy_flag', severity = 'warning'] = entry.split(':');
      return {
        toolName,
        code,
        severity: severity === 'critical' || severity === 'warning' || severity === 'info' ? severity : 'warning',
      };
    });
}

function asVerdict(v: unknown): AgentRunSummary['outcomeVerdict'] {
  return v === 'ok' || v === 'degraded' || v === 'failed' ? v : undefined;
}

function dedupeFlags(flags: AgentRunFlagSummary[]): AgentRunFlagSummary[] {
  const seen = new Set<string>();
  return flags.filter((flag) => {
    const key = `${flag.code}:${flag.severity}:${flag.evidence ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function durationBetween(startedAt: string | undefined, completedAt: string | undefined): number | undefined {
  if (!startedAt || !completedAt) return undefined;
  const start = Date.parse(startedAt);
  const end = Date.parse(completedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  return end - start;
}

function splitToolNames(value: unknown): string[] {
  if (typeof value !== 'string' || !value) return [];
  return value.split(',').map((name) => name.trim()).filter(Boolean);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function cleanSessionTitle(value: string | undefined): string | undefined {
  const title = compactWhitespace(value);
  if (!title || title === 'New Chat Session') return undefined;
  return truncate(title, 140);
}

function summarizeMessageContent(value: unknown): string | undefined {
  if (typeof value === 'string') return truncate(compactWhitespace(value), 360);
  if (Array.isArray(value)) {
    const text = value
      .map((block) => {
        if (typeof block === 'string') return block;
        if (!block || typeof block !== 'object') return '';
        const record = block as Record<string, unknown>;
        if (typeof record.text === 'string') return record.text;
        if (typeof record.content === 'string') return record.content;
        if (typeof record.input === 'string') return record.input;
        return '';
      })
      .filter(Boolean)
      .join(' ');
    return truncate(compactWhitespace(text), 360);
  }
  return undefined;
}

function compactWhitespace(value: string | undefined): string | undefined {
  const compacted = value?.replace(/\s+/g, ' ').trim();
  return compacted || undefined;
}

function truncate(value: string | undefined, maxLength: number): string | undefined {
  if (!value) return undefined;
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 3))}...`;
}

function trimTrailingSlash(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed.replace(/\/+$/, '') : undefined;
}

/**
 * Query the runtime-spine events and build run summaries — the single query
 * seam shared by the admin inspector route and the report_product_issues
 * enrichment. Pagination is by RUNS collected, not events scanned (one chatty
 * run emits hundreds of events).
 */
import AWS from 'aws-sdk';
import { AGENT_MODE_LOOP_ID } from '../loops/instances/agent-mode/eventTypes';
import { LOOP_EVENTS_TABLE } from '../loops/core/sensors/eventTableEventSource';

const PAGE_EVENT_LIMIT = 1000;
const MAX_SCANNED_EVENTS = 20000;

let inspectorDynamo: AWS.DynamoDB.DocumentClient | null = null;
function getInspectorDynamo(): AWS.DynamoDB.DocumentClient {
  if (!inspectorDynamo) {
    inspectorDynamo = new AWS.DynamoDB.DocumentClient({ region: process.env.AWS_REGION || 'us-west-2' });
  }
  return inspectorDynamo;
}

export interface FetchAgentRunSummariesParams {
  runId?: string;
  sessionId?: string;
  userId?: string;
  /** Max RUNS returned. */
  limit: number;
}

export interface FetchAgentRunSummariesResult {
  runs: AgentRunSummary[];
  scannedEvents: number;
  truncated: boolean;
}

export async function fetchAgentRunSummaries(
  params: FetchAgentRunSummariesParams,
): Promise<FetchAgentRunSummariesResult> {
  const { runId, sessionId, userId, limit } = params;
  const dynamo = getInspectorDynamo();

  const matchesFilters = (run: AgentRunSummary) =>
    (!runId || run.runId === runId)
    && (!sessionId || run.sessionId === sessionId)
    && (!userId || run.userId === userId);

  const rows: AgentRunEventRow[] = [];
  let runs: AgentRunSummary[] = [];
  let lastKey: AWS.DynamoDB.DocumentClient.Key | undefined;
  let scannedEvents = 0;
  let truncated = false;

  do {
    const result = await dynamo.query({
      TableName: LOOP_EVENTS_TABLE,
      KeyConditionExpression: 'loopId = :loopId',
      ExpressionAttributeValues: {
        ':loopId': AGENT_MODE_LOOP_ID,
        ...(runId ? { ':runId': runId } : {}),
      },
      ...(runId ? { FilterExpression: 'subjectId = :runId' } : {}),
      ScanIndexForward: false,
      Limit: PAGE_EVENT_LIMIT,
      ExclusiveStartKey: lastKey,
    }).promise();

    const items = (result.Items ?? []) as AgentRunEventRow[];
    scannedEvents += result.ScannedCount ?? items.length;
    rows.push(...items.filter((row) => row.eventType && row.subjectId && row.ts));
    lastKey = result.LastEvaluatedKey;

    runs = buildAgentRunSummaries(rows).filter(matchesFilters);

    // Collect one run beyond the limit: the oldest collected run may still be
    // missing events on the next page, and the caller's slice drops it anyway.
    if (lastKey && runs.length > limit) break;
    if (lastKey && scannedEvents >= MAX_SCANNED_EVENTS) {
      truncated = true;
      break;
    }
  } while (lastKey);

  return { runs: runs.slice(0, limit), scannedEvents, truncated };
}
