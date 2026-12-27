/**
 * Agent-mode loop wiring tests.
 *
 * Pins the audit's "plug AgentMode into the same apparatus" rule: the agent-mode
 * loop registers as a first-class instance using the SAME durable learning store
 * + cooldown read-back as the funnel loops, coexists with them regardless of
 * boot order, and its hot-path recorder can be enabled separately from the
 * daily learning loop for observability-only staging tests.
 */

import {
  _resetRegistryForTesting,
  getLearningStore,
  getRegisteredLoopIds,
  getRuleSet,
} from '../loops';
import { DynamoLearningStore } from '../loops/core/learning/dynamoLearningStore';
import { AGENT_MODE_LOOP_ID } from '../loops/instances/agent-mode/eventTypes';
import {
  checkFinalizeGuardMisconfiguration,
  getAgentRunRecorder,
  isAgentRuntimeSpineEnabled,
  registerAgentModeLoop,
  _internal,
} from '../loops/instances/agent-mode';
import { AgentRunRecorder } from '../loops/instances/agent-mode/runRecorder';

describe('agent-mode loop wiring', () => {
  const OLD_FLAG = process.env.AGENT_MODE_LOOP_ENABLED;
  const OLD_SPINE_FLAG = process.env.AGENT_RUNTIME_SPINE_ENABLED;
  const OLD_GUARD_FLAG = process.env.AGENT_FINALIZE_GUARD;
  const OLD_DYNAMODB_ENDPOINT = process.env.DYNAMODB_ENDPOINT;

  beforeEach(() => {
    _resetRegistryForTesting();
    _internal.resetForTesting();
  });

  afterEach(() => {
    _resetRegistryForTesting();
    _internal.resetForTesting();
    if (OLD_FLAG === undefined) delete process.env.AGENT_MODE_LOOP_ENABLED;
    else process.env.AGENT_MODE_LOOP_ENABLED = OLD_FLAG;
    if (OLD_SPINE_FLAG === undefined) delete process.env.AGENT_RUNTIME_SPINE_ENABLED;
    else process.env.AGENT_RUNTIME_SPINE_ENABLED = OLD_SPINE_FLAG;
    if (OLD_GUARD_FLAG === undefined) delete process.env.AGENT_FINALIZE_GUARD;
    else process.env.AGENT_FINALIZE_GUARD = OLD_GUARD_FLAG;
    if (OLD_DYNAMODB_ENDPOINT === undefined) delete process.env.DYNAMODB_ENDPOINT;
    else process.env.DYNAMODB_ENDPOINT = OLD_DYNAMODB_ENDPOINT;
  });

  it('registers the agent-mode loop with durable learning + cooldown read-back', () => {
    registerAgentModeLoop();

    expect(getRegisteredLoopIds()).toContain(AGENT_MODE_LOOP_ID);
    expect(getLearningStore('agentModeLearning')).toBeInstanceOf(DynamoLearningStore);
    expect(getRuleSet('agentModeFailurePolicy')).toEqual(
      expect.objectContaining({ evaluate: expect.any(Function) }),
    );
  });

  it('registration is idempotent (safe to call from app boot + cron)', () => {
    registerAgentModeLoop();
    registerAgentModeLoop();
    expect(getRegisteredLoopIds().filter((id) => id === AGENT_MODE_LOOP_ID)).toHaveLength(1);
  });

  it('coexists with the funnel loops regardless of boot order', async () => {
    const { registerAiReadinessFunnel } = await import('../loops/instances/ai-readiness-funnel');
    registerAgentModeLoop();
    registerAiReadinessFunnel();

    expect(getRegisteredLoopIds()).toContain(AGENT_MODE_LOOP_ID);
    expect(getRegisteredLoopIds()).toContain('ai-readiness-funnel');
  });

  it('the hot-path recorder is a no-op (null) unless the runtime spine flag is enabled', () => {
    delete process.env.AGENT_MODE_LOOP_ENABLED;
    delete process.env.AGENT_RUNTIME_SPINE_ENABLED;
    expect(getAgentRunRecorder()).toBeNull();

    process.env.AGENT_RUNTIME_SPINE_ENABLED = 'true';
    expect(getAgentRunRecorder()).toBeInstanceOf(AgentRunRecorder);
  });

  it('turns the recorder on with a local DynamoDB, unless the flag is set to something else (ENG-3585)', () => {
    delete process.env.AGENT_MODE_LOOP_ENABLED;
    delete process.env.AGENT_RUNTIME_SPINE_ENABLED;
    process.env.DYNAMODB_ENDPOINT = 'http://dynamodb:8000';
    expect(getAgentRunRecorder()).toBeInstanceOf(AgentRunRecorder);

    process.env.AGENT_RUNTIME_SPINE_ENABLED = 'false';
    expect(isAgentRuntimeSpineEnabled()).toBe(false);

    delete process.env.AGENT_RUNTIME_SPINE_ENABLED;
    delete process.env.DYNAMODB_ENDPOINT;
    expect(isAgentRuntimeSpineEnabled()).toBe(false);
  });

  it('keeps AGENT_MODE_LOOP_ENABLED as a backwards-compatible recorder switch', () => {
    delete process.env.AGENT_RUNTIME_SPINE_ENABLED;
    process.env.AGENT_MODE_LOOP_ENABLED = 'true';

    expect(isAgentRuntimeSpineEnabled()).toBe(true);
    expect(getAgentRunRecorder()).toBeInstanceOf(AgentRunRecorder);
  });

  it('allows shadow telemetry without enabling the daily learning loop flag', () => {
    delete process.env.AGENT_MODE_LOOP_ENABLED;
    process.env.AGENT_RUNTIME_SPINE_ENABLED = 'true';

    expect(isAgentRuntimeSpineEnabled()).toBe(true);
    expect(process.env.AGENT_MODE_LOOP_ENABLED).toBeUndefined();
    expect(getAgentRunRecorder()).toBeInstanceOf(AgentRunRecorder);
  });

  /**
   * Foot-gun found by live-testing on env1 (ENG-143): AGENT_FINALIZE_GUARD=true
   * alone does NOT get you claim_mismatch telemetry — computeRunVerdict's
   * reasons only reach Dev-AW-LoopEvents through the recorder, which is null
   * unless the spine is ALSO enabled. Someone flipping only the guard flag
   * would silently get zero cron visibility with no error anywhere.
   */
  describe('checkFinalizeGuardMisconfiguration', () => {
    it('warns when the guard is on but the runtime spine is off', () => {
      process.env.AGENT_FINALIZE_GUARD = 'true';
      delete process.env.AGENT_RUNTIME_SPINE_ENABLED;
      delete process.env.AGENT_MODE_LOOP_ENABLED;

      const warning = checkFinalizeGuardMisconfiguration();
      expect(warning).toContain('AGENT_FINALIZE_GUARD');
      expect(warning).toContain('AGENT_RUNTIME_SPINE_ENABLED');
    });

    it('returns null when the guard is on and the spine is also on', () => {
      process.env.AGENT_FINALIZE_GUARD = 'true';
      process.env.AGENT_RUNTIME_SPINE_ENABLED = 'true';

      expect(checkFinalizeGuardMisconfiguration()).toBeNull();
    });

    it('returns null when the guard is on and AGENT_MODE_LOOP_ENABLED covers the spine', () => {
      process.env.AGENT_FINALIZE_GUARD = 'true';
      delete process.env.AGENT_RUNTIME_SPINE_ENABLED;
      process.env.AGENT_MODE_LOOP_ENABLED = 'true';

      expect(checkFinalizeGuardMisconfiguration()).toBeNull();
    });

    it('returns null when the guard itself is off, regardless of the spine', () => {
      delete process.env.AGENT_FINALIZE_GUARD;
      delete process.env.AGENT_RUNTIME_SPINE_ENABLED;
      delete process.env.AGENT_MODE_LOOP_ENABLED;

      expect(checkFinalizeGuardMisconfiguration()).toBeNull();
    });

    // Shadow mode's ENTIRE purpose is telemetry (it never rewrites the
    // message) — without the spine it does nothing but burn judge-call cost
    // for zero benefit, which is worse than the enforce-mode gap above.
    it('warns (urgently) when shadow mode is on but the runtime spine is off', () => {
      delete process.env.AGENT_FINALIZE_GUARD;
      process.env.AGENT_FINALIZE_GUARD_SHADOW = 'true';
      delete process.env.AGENT_RUNTIME_SPINE_ENABLED;
      delete process.env.AGENT_MODE_LOOP_ENABLED;

      const warning = checkFinalizeGuardMisconfiguration();
      expect(warning).toContain('AGENT_FINALIZE_GUARD_SHADOW');
      expect(warning).toContain('AGENT_RUNTIME_SPINE_ENABLED');
      delete process.env.AGENT_FINALIZE_GUARD_SHADOW;
    });

    it('returns null when shadow mode is on and the spine is also on', () => {
      process.env.AGENT_FINALIZE_GUARD_SHADOW = 'true';
      process.env.AGENT_RUNTIME_SPINE_ENABLED = 'true';

      expect(checkFinalizeGuardMisconfiguration()).toBeNull();
      delete process.env.AGENT_FINALIZE_GUARD_SHADOW;
    });

    it('enforce mode takes precedence over shadow mode for the warning message', () => {
      process.env.AGENT_FINALIZE_GUARD = 'true';
      process.env.AGENT_FINALIZE_GUARD_SHADOW = 'true';
      delete process.env.AGENT_RUNTIME_SPINE_ENABLED;
      delete process.env.AGENT_MODE_LOOP_ENABLED;

      const warning = checkFinalizeGuardMisconfiguration();
      expect(warning).toContain('AGENT_FINALIZE_GUARD');
      delete process.env.AGENT_FINALIZE_GUARD_SHADOW;
    });
  });
});
