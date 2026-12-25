/**
 * Registers + runs the agent-mode tool-reliability loop (framework instance).
 *
 * AgentMode plugged into the SAME apparatus as the funnel loops:
 *   - The recorder writes run/decision/tool/outcome events into Dev-AW-LoopEvents.
 *   - This loop's sensor reads them, the policy clusters tool failures, the
 *     tools layer emits a cloud-dev fix spec, the gate DMs Harsha, and the
 *     learning store records the durable decision + (later) outcome.
 *   - The generic attribution cron grades shipped fixes; the health endpoint
 *     surfaces the loop's state — both with zero agent-mode-specific code.
 *
 * Registration is ALWAYS performed (so the loop is visible to health + the
 * ingestion route accepts agent-mode events). The recorder hook on the chat hot
 * path is gated by AGENT_RUNTIME_SPINE_ENABLED so staging can test shadow-mode
 * telemetry without enabling the daily learning loop. The daily analysis run is
 * gated separately by AGENT_MODE_LOOP_ENABLED.
 */

import { postLoopDigest, type LoopDigestTemplate } from '../../core/digest/loopDigest';
import { claimLoopDailyDigestPost } from '../../core/digest/dailyDigestClaim';
import { createInstanceRunner } from '../../core/instanceRunner';
import { DynamoLearningStore } from '../../core/learning/dynamoLearningStore';
import { EventTableEventSource } from '../../core/sensors/eventTableEventSource';
import { productionLoopPorts } from '../../adapters/awsAdapters';
import type { LoopRunResult } from '../../core/types';
import { ClusterIntakeTool } from './clusterIntakeTool';
import { AGENT_MODE_LOOP_ID } from './eventTypes';
import { AgentFailureRuleSet } from './failureRuleSet';
import { withLegacyToolCooldown } from './legacyToolCooldown';
import { agentModeManifest } from './manifest';
import { AgentRunRecorder } from './runRecorder';

let recorderSingleton: AgentRunRecorder | null = null;

const runner = createInstanceRunner({
  loopId: AGENT_MODE_LOOP_ID,
  ports: productionLoopPorts,
  implNames: {
    sensor: 'agentModeSensor',
    ruleSet: 'agentModeFailurePolicy',
    tools: 'agentModeSpecTool',
    learning: 'agentModeLearning',
  },
  buildLayers: (ports) => {
    const learning = new DynamoLearningStore(ports.dynamo);
    return {
      sensor: new EventTableEventSource(ports.dynamo, AGENT_MODE_LOOP_ID),
      ruleSet: withLegacyToolCooldown(new AgentFailureRuleSet(), learning),
      // ENG-589: fix spec + one canonical Linear issue per major cluster (ENG-240 rail).
      tools: new ClusterIntakeTool({}, ['cloud-dev', 'auto-loop', 'agent-mode']),
      learning,
    };
  },
  manifest: () => agentModeManifest,
  onRunComplete: async ({ result, mutations, ports, manifest }) => {
    // Chirp kill (2026-06-14): this loop was the only one scheduled+enabled in
    // prod (AGENT_MODE_LOOP_ENABLED), and unlike its siblings it DM'd Harsha a
    // digest on EVERY daily run — even empty/quiet windows. The recorder that
    // feeds it is gated separately (AGENT_RUNTIME_SPINE_ENABLED, off in prod),
    // so every run scanned 0 events and still fired the "healthy/empty" DM:
    // pure daily noise. Default to silent. See dev.md 2026-06-14.
    if (process.env.AGENT_MODE_LOOP_DIGEST !== 'true') return;
    await postLoopDigest(result, ports.slack, manifest.approval.slackUserId, agentModeDigestTemplate, mutations.length, {
      claimDailyDigest: (digestDate, slackUserId, runId) =>
        claimLoopDailyDigestPost(ports.dynamo, {
          loopId: AGENT_MODE_LOOP_ID,
          digestDate,
          slackUserId,
          runId,
        }),
    });
  },
});

/**
 * Register the loop. Idempotent. Does NOT reset the registry, so it coexists
 * with the funnel loops regardless of boot order.
 */
export function registerAgentModeLoop(): void {
  runner.register();
}

/**
 * Lazily build the singleton recorder used by the agent-mode hot path. Returns
 * null when the runtime spine is disabled, so the hook is a cheap no-op in that
 * case. AGENT_MODE_LOOP_ENABLED also enables the recorder for backwards
 * compatibility, but staging should prefer AGENT_RUNTIME_SPINE_ENABLED=true
 * when testing observability-only telemetry.
 */
export function getAgentRunRecorder(): AgentRunRecorder | null {
  if (!isAgentRuntimeSpineEnabled()) return null;
  if (!recorderSingleton) {
    const ports = productionLoopPorts();
    // Pass the logger so Dynamo write failures surface as a structured signal +
    // writeFailures counter rather than console-only (ENG-102).
    recorderSingleton = new AgentRunRecorder(ports.dynamo, ports.clock, undefined, ports.logger);
  }
  return recorderSingleton;
}

export function isAgentRuntimeSpineEnabled(): boolean {
  const spineFlag = process.env.AGENT_RUNTIME_SPINE_ENABLED;
  return spineFlag === 'true'
    || process.env.AGENT_MODE_LOOP_ENABLED === 'true'
    // Opslane's test environment runs on a local DynamoDB and passes DYNAMODB_ENDPOINT, but none of our own
    // settings (ENG-3585). Production has no DYNAMODB_ENDPOINT. An explicit flag, "false" included, wins.
    || (spineFlag === undefined && Boolean(process.env.DYNAMODB_ENDPOINT));
}

/**
 * Foot-gun check (ENG-143, found by live-testing on env1): AGENT_FINALIZE_GUARD
 * gates the finalize guard itself, but claim_mismatch verdicts only reach
 * Dev-AW-LoopEvents (and therefore the 17:30 UTC cron) through the recorder,
 * which is a no-op unless the runtime spine is SEPARATELY enabled. Flipping
 * only AGENT_FINALIZE_GUARD gives you working correction behavior in chat
 * with zero telemetry and zero error — this makes that silent gap loud.
 *
 * AGENT_FINALIZE_GUARD_SHADOW (detect + telemetry only, never rewrites the
 * message — see agentModeService.ts) has the SAME dependency, but the
 * consequence is worse: shadow mode's entire purpose is collecting
 * claim_mismatch telemetry, so without the spine it does nothing at all
 * except pay for judge-call latency/cost on every flagged reply.
 *
 * Enforce mode takes precedence in the returned message when both are set,
 * since AGENT_FINALIZE_GUARD alone already implies shadow's checks are also
 * running (runFinalizeGuard is the same call either way).
 *
 * Returns a warning string to log, or null when correctly configured (or when
 * neither guard mode is on, in which case the spine is irrelevant to this).
 */
export function checkFinalizeGuardMisconfiguration(): string | null {
  const enforceOn = process.env.AGENT_FINALIZE_GUARD === 'true';
  const shadowOn = process.env.AGENT_FINALIZE_GUARD_SHADOW === 'true';
  if (!enforceOn && !shadowOn) return null;
  if (isAgentRuntimeSpineEnabled()) return null;

  if (enforceOn) {
    return (
      'AGENT_FINALIZE_GUARD is enabled but the runtime spine is not '
      + '(AGENT_RUNTIME_SPINE_ENABLED / AGENT_MODE_LOOP_ENABLED are both unset/false). '
      + 'The finalize guard will still correct replies in chat, but claim_mismatch '
      + 'verdicts will never be recorded, so the 17:30 UTC agent-mode cron will never '
      + 'see them. Set AGENT_RUNTIME_SPINE_ENABLED=true to get truthfulness telemetry.'
    );
  }
  return (
    'AGENT_FINALIZE_GUARD_SHADOW is enabled but the runtime spine is not '
    + '(AGENT_RUNTIME_SPINE_ENABLED / AGENT_MODE_LOOP_ENABLED are both unset/false). '
    + 'Shadow mode NEVER rewrites the message it sees — its only output is '
    + 'claim_mismatch telemetry — so with the spine off it is doing nothing but '
    + 'paying judge-call latency/cost on every flagged reply for zero benefit. '
    + 'Set AGENT_RUNTIME_SPINE_ENABLED=true or turn AGENT_FINALIZE_GUARD_SHADOW off.'
  );
}

/**
 * Run one analysis tick: register, run the orchestrator over the 7d window,
 * drain the gate, and DM the failing-tool fix specs. Never throws — errors are
 * logged. Scheduled from server.ts behind AGENT_MODE_LOOP_ENABLED.
 */
export async function runAgentModeLoopOnce(): Promise<LoopRunResult> {
  // Never null: this instance has no env gate, so register() always succeeds.
  return (await runner.runOnce()) as LoopRunResult;
}

/** TExtra = the count of fix-spec mutations produced this tick. */
const agentModeDigestTemplate: LoopDigestTemplate<number> = {
  logTag: '[agent-mode-loop]',
  header: (date) => `*🤖 Agent Mode — tool reliability ${date}*`,
  counts: (result) => {
    const toolCount = (proposals: LoopRunResult['proposals']) => new Set(proposals.flatMap((p) => {
      const name = (p.payload as { toolName?: unknown })?.toolName;
      return typeof name === 'string' ? [name] : [];
    })).size;
    const shown = toolCount(result.proposals);
    const total = toolCount(result.uncappedProposals ?? result.proposals);
    const failing = shown < total
      ? `Failing tools: showing ${shown} of ${total}`
      : `Failing tools: ${shown}`;
    return `Tool events scanned: ${result.eventsScanned}  |  ${failing}`;
  },
  emptyBody: () => [
    `_No agent-mode tool events in the 7d window — recorder off, or no tool use. Not "healthy", just empty._`,
  ],
  quietBody: () => [
    `_No tool crossed the failure threshold this window. Keep watching the trend; this is not a dispatchable finding._`,
  ],
  findingsBody: (result, mutationCount) => [
    `*Failing tools (fix specs prepared: ${mutationCount})*`,
    ...result.proposals.flatMap((p, i) => [
      `${i + 1}. ${p.hypothesis}`,
      `   Proposal ID: \`${p.proposalId}\``,
    ]),
  ],
};

/** Test seam. */
export const _internal = {
  /** ENG-820: exposed so the rendered counts line is assertable. */
  digestTemplate: () => agentModeDigestTemplate,
  resetForTesting() {
    runner.resetForTesting();
    recorderSingleton = null;
  },
};
