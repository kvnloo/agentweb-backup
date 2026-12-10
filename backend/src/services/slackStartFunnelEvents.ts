/**
 * Slack-start funnel events for AgentSuite (ENG-3296, scope ENG-2782 §3).
 *
 * Writes to the existing loop-events table (same path as landerLifecycleEvents)
 * — no new tables. Emission is best-effort: telemetry never breaks a request.
 *
 * `buildSlackStartDailyLine` is a pure function producing one internal ops
 * line (counts + median time to first agent reply). Internal channel only.
 */

import AWS from 'aws-sdk';
import { asLoopId, asSubjectId } from '../loops/core/types';
import type { NormalizedEvent } from '../loops/core/types';
import { eventToItem, LOOP_EVENTS_TABLE } from '../loops/core/sensors/eventTableEventSource';

export const SLACK_START_FUNNEL_LOOP_ID = asLoopId('slack-start-funnel');

export const SLACK_START_FUNNEL_STEPS = [
  'slack_start_submitted',
  'slack_start_wizard_completed',
  'slack_start_channel_created',
  'slack_start_invite_sent',
  'slack_start_invite_blocked',
  'slack_start_invite_accepted',
  'slack_start_first_agent_reply',
] as const;

export type SlackStartFunnelStep = (typeof SLACK_START_FUNNEL_STEPS)[number];

export interface SlackStartFunnelEvent {
  eventType: SlackStartFunnelStep;
  product: 'agentsuite';
  orgId: string;
  ts: Date;
  /** Milliseconds since this org's `slack_start_submitted`; 0 for submitted itself. */
  msSinceSubmitted: number;
}

export interface BuildSlackStartEventInput {
  step: SlackStartFunnelStep;
  orgId: string;
  submittedAt: Date;
  now?: Date;
}

/** Pure: build a typed funnel event. Throws on empty orgId or unknown step. */
export function buildSlackStartFunnelEvent(input: BuildSlackStartEventInput): SlackStartFunnelEvent {
  if (!SLACK_START_FUNNEL_STEPS.includes(input.step)) {
    throw new Error(`unknown slack-start funnel step: ${String(input.step)}`);
  }
  const orgId = (input.orgId || '').trim();
  if (!orgId) throw new Error('slack-start funnel event requires orgId');
  const ts = input.now ?? new Date();
  const ms = input.step === 'slack_start_submitted' ? 0 : Math.max(0, ts.getTime() - input.submittedAt.getTime());
  return { eventType: input.step, product: 'agentsuite', orgId, ts, msSinceSubmitted: ms };
}

/** Pure: map to the loop-events NormalizedEvent shape. */
export function toNormalizedEvent(e: SlackStartFunnelEvent): NormalizedEvent {
  return {
    eventType: e.eventType,
    subjectId: asSubjectId(e.orgId),
    ts: e.ts,
    dimensions: {
      product: e.product,
      orgId: e.orgId,
      msSinceSubmitted: String(e.msSinceSubmitted),
    },
  } as NormalizedEvent;
}

let dynamo: AWS.DynamoDB.DocumentClient | null = null;
function getDynamo(): AWS.DynamoDB.DocumentClient {
  if (!dynamo) dynamo = new AWS.DynamoDB.DocumentClient({ region: process.env.AWS_REGION || 'us-west-2' });
  return dynamo;
}

export interface EmitDeps {
  put?: (item: Record<string, unknown>) => Promise<void>;
}

/** Best-effort emit; never throws. Returns the event written, or null on failure. */
export async function emitSlackStartFunnel(
  input: BuildSlackStartEventInput,
  deps: EmitDeps = {},
): Promise<SlackStartFunnelEvent | null> {
  try {
    const event = buildSlackStartFunnelEvent(input);
    const item = eventToItem(SLACK_START_FUNNEL_LOOP_ID, toNormalizedEvent(event)) as unknown as Record<string, unknown>;
    const put = deps.put ?? (async (it) => { await getDynamo().put({ TableName: LOOP_EVENTS_TABLE, Item: it }).promise(); });
    await put(item);
    return event;
  } catch (err) {
    console.warn('[slack-start-funnel] event write failed (swallowed):', input.step, err instanceof Error ? err.message : err);
    return null;
  }
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function formatDuration(ms: number): string {
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  return `${h}h${String(min % 60).padStart(2, '0')}m`;
}

const SHORT: Record<SlackStartFunnelStep, string> = {
  slack_start_submitted: 'submitted',
  slack_start_wizard_completed: 'wizard',
  slack_start_channel_created: 'channel',
  slack_start_invite_sent: 'invited',
  slack_start_invite_blocked: 'blocked',
  slack_start_invite_accepted: 'accepted',
  slack_start_first_agent_reply: 'first_reply',
};

/**
 * Pure: one internal daily summary line. Counts are distinct orgs per step;
 * median time to first reply uses each org's first `first_agent_reply`.
 */
export function buildSlackStartDailyLine(events: SlackStartFunnelEvent[], day: string): string {
  const orgsByStep = new Map<SlackStartFunnelStep, Set<string>>();
  const firstReplyMs = new Map<string, number>();
  for (const e of events) {
    if (e.product !== 'agentsuite') continue;
    if (!orgsByStep.has(e.eventType)) orgsByStep.set(e.eventType, new Set());
    orgsByStep.get(e.eventType)!.add(e.orgId);
    if (e.eventType === 'slack_start_first_agent_reply') {
      const prev = firstReplyMs.get(e.orgId);
      if (prev === undefined || e.msSinceSubmitted < prev) firstReplyMs.set(e.orgId, e.msSinceSubmitted);
    }
  }
  const counts = SLACK_START_FUNNEL_STEPS.map((s) => `${SHORT[s]} ${orgsByStep.get(s)?.size ?? 0}`).join(' · ');
  const med = median([...firstReplyMs.values()]);
  return `AgentSuite slack-start ${day}: ${counts} · median to first reply ${med === null ? 'n/a' : formatDuration(med)}`;
}
