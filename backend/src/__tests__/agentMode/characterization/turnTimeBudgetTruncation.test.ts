/**
 * ENG-907 — live-loop proof that the REAL `generateMarketingResponse` wraps up on
 * its own before the controller's whole-turn wall-clock cap kills it.
 *
 * Repro of the production failure: a broad multi-part research turn (10 posts +
 * 10 more posts + 5 accounts + an ordering) kept issuing discovery tool calls for
 * the full 10 minutes. The step budget (40 iterations) was never reached, so
 * nothing stopped the loop; `withGenerationTimeout` guillotined the run and the
 * user got a bare "please try again" after 34 messages and real spend — 100% of
 * the cost, 0% of the deliverable.
 *
 * The loop is driven with a controlled clock (each scripted LLM call advances
 * `Date.now`), so the whole scenario runs instantly and deterministically.
 */

import { AgentModeService } from '../../../services/agentModeService';
import { buildLLMResponse, installStandardMockDeps } from './harness';
import * as plainSynthesis from '../../../services/agentMode/core/plainSynthesis';

// Standard agentMode mock block (module-hoisted — must live in the test file).
jest.mock('openai');
jest.mock('../../../services/settingsService');
jest.mock('../../../services/db');
jest.mock('../../../services/chatbotService');
jest.mock('../../../utils/secretsManager');
jest.mock('../../../services/skillService', () => ({
  skillService: {
    getPublishedSkills: jest.fn().mockResolvedValue([]),
    getSkillsByIds: jest.fn().mockResolvedValue([]),
  },
}));
jest.mock('../../../services/subscriptionService', () => ({
  getAllowedSkills: jest.fn().mockResolvedValue(['*']),
  resolveSkillsToToolNames: jest.fn().mockResolvedValue(['*']),
  filterFunctionCalls: jest.fn().mockImplementation((tools: any) => tools),
}));

const CAP_MS = 600_000; // the production AGENT_MODE_GENERATION_TIMEOUT_MS default

describe('ENG-907 — real loop wraps up before the whole-turn wall-clock cap', () => {
  let service: AgentModeService;
  let nowMs: number;
  let realNow: () => number;
  const originalTimeout = process.env.AGENT_MODE_GENERATION_TIMEOUT_MS;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.AGENT_MODE_GENERATION_TIMEOUT_MS = String(CAP_MS);
    service = new AgentModeService();
    installStandardMockDeps();
    realNow = Date.now;
    nowMs = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => nowMs);
  });

  afterEach(() => {
    (Date.now as any).mockRestore?.();
    Date.now = realNow;
    if (originalTimeout === undefined) delete process.env.AGENT_MODE_GENERATION_TIMEOUT_MS;
    else process.env.AGENT_MODE_GENERATION_TIMEOUT_MS = originalTimeout;
  });

  /**
   * Drive the REAL loop. `makeTurn` receives the call index and whether this call is
   * the forced final synthesis; every call burns `msPerCall` of the wall clock.
   *
   * The synthesis turn is detected the way production detects it — by the
   * `[SYSTEM WARNING] ... time limit` nudge in the outgoing messages — NOT by the
   * tool list. The loop deliberately keeps sending tools on that turn (dropping them
   * would make Bedrock reject a history containing toolUse/toolResult blocks) and
   * discards whatever the model calls instead.
   */
  async function runRealLoop(
    makeTurn: (call: number, isFinalSynthesis: boolean) => any,
    msPerCall = 60_000,
    /**
     * The caller's whole-turn deadline stamp (ENG-907). The controller takes it right
     * before it starts `withGenerationTimeout`, i.e. BEFORE the session/message reads,
     * the title LLM call and the fork IPC hop — so by the time the loop runs it is
     * already in the past.
     *
     * It is also the ONLY signal that a deadline exists at all: only the two capped
     * endpoints stamp it. Pass `null` to model an UNCAPPED caller (a scheduled run,
     * Slack, GTM) — the budget must then stay completely out of the way. Defaults to
     * "stamped at the moment the loop starts", the capped-caller case.
     */
    turnStartMs: number | null | undefined = undefined,
    isCancelled: (() => boolean) | undefined = undefined,
    requireWorkPlanDisposition = false,
  ) {
    let call = 0;
    const toolsOfferedPerCall: boolean[] = [];
    const finalSynthesisPerCall: boolean[] = [];
    const executedTools: string[] = [];
    jest.spyOn(service as any, 'callLLM').mockImplementation(async (...args: any[]) => {
      const messages = args[1] || [];
      const options = args[2] || {};
      toolsOfferedPerCall.push(options.tools !== undefined && options.tools !== null);
      const isFinalSynthesis = messages.some(
        (m: any) =>
          m?.role === 'system' &&  // Opslane 2026-10-13: budget nudges are system-role
          typeof m.content === 'string' &&
          /\[SYSTEM WARNING\][^\n]*time limit/i.test(m.content),
      );
      finalSynthesisPerCall.push(isFinalSynthesis);
      nowMs += msPerCall;
      return buildLLMResponse(makeTurn(call++, isFinalSynthesis));
    });
    jest.spyOn(service as any, 'executeTool').mockImplementation(async (...args: any[]) => {
      const toolName: string = args[1];
      executedTools.push(toolName);
      return JSON.stringify({ success: true, data: `mock:${toolName}` });
    });
    jest.spyOn(service as any, 'generateSuggestedReplies').mockResolvedValue([]);

    const startedAt = nowMs;
    // `undefined` here means "the test did not choose" → behave like a capped caller and
    // stamp now. `null` means "the caller genuinely has no deadline" → pass nothing.
    const effectiveTurnStartMs = turnStartMs === undefined ? nowMs : (turnStartMs ?? undefined);
    const result = (await service.generateMarketingResponse(
      'Find me the 10 best X posts about agentic wallets, 10 more to reply to, 5 accounts to monitor, and the order to reply in.',
      [] as any,
      'test-user',
      service.default_model,
      'test-session',
      false, // mockMode
      undefined, // onProgress
      undefined, // socketEmit
      false, // isInteractiveShare
      isCancelled,
      undefined, // excludeTools
      undefined, // screenshotUrl
      false, // isDelegatedAccess
      false, // persistIncrementally
      effectiveTurnStartMs,
      undefined, // publishAuthorizationOverride
      undefined, // approvedRevisionImageSources
      requireWorkPlanDisposition,
    )) as any;
    return {
      result,
      elapsedMs: nowMs - startedAt,
      endedAtMs: nowMs,
      toolsOfferedPerCall,
      finalSynthesisPerCall,
      executedTools,
    };
  }

  it('stops discovery and delivers a partial answer instead of running past the hard cap', async () => {
    // The model never volunteers a text-only turn — exactly like the production
    // session, it keeps searching until something stops it. It only produces the
    // final answer when the loop stops honouring its tool calls.
    const { result, elapsedMs, toolsOfferedPerCall, finalSynthesisPerCall } = await runRealLoop(
      (call, isFinalSynthesis) =>
        isFinalSynthesis
          ? {
              content:
                'Partial results — 6 of the 10 best posts I found so far:\n1. …\n\nStill missing: the second list of 10, the 5 accounts, and the reply ordering.',
            }
          : {
              content: `Scanned batch ${call + 1} of X conversations.`,
              tool_calls: [
                { id: `c${call}`, name: 'twitter_outreach', arguments: `{"cursor":${call}}` },
              ],
            },
    );

    // The run must end BEFORE the controller's hard cap — otherwise the whole
    // turn is discarded and the user sees "please try again" (the ENG-907 bug).
    expect(elapsedMs).toBeLessThanOrEqual(CAP_MS);
    // It ended because time ran out, not because it finished the job.
    expect(result.truncatedByTimeBudget).toBe(true);
    // And the user actually gets the work that was already done.
    expect(result.content).toMatch(/Partial results/);
    // Exactly one forced synthesis turn, and it is the last thing the loop did.
    expect(finalSynthesisPerCall.filter(Boolean)).toHaveLength(1);
    expect(finalSynthesisPerCall[finalSynthesisPerCall.length - 1]).toBe(true);
    // Tools stayed on the wire for EVERY call, including that one: a Converse request
    // replaying toolUse/toolResult history with no toolConfig is rejected outright, so
    // withholding them here would turn the partial delivery into a hard error.
    expect(toolsOfferedPerCall.every((offered) => offered)).toBe(true);
  });

  it('discards tool calls made during the forced synthesis instead of running them', async () => {
    // The model ignores the nudge and tries to keep searching. The loop must not honour
    // it — the whole point of the phase is that no new work can start. The turn ends with
    // whatever text came back alongside the (dropped) call.
    const { result, executedTools, finalSynthesisPerCall } = await runRealLoop(
      (call, isFinalSynthesis) =>
        isFinalSynthesis
          ? {
              content: 'Partial results — here is what I gathered before the time limit.',
              tool_calls: [
                { id: 'late', name: 'twitter_outreach', arguments: '{"cursor":999}' },
              ],
            }
          : {
              content: `Scanned batch ${call + 1}.`,
              tool_calls: [
                { id: `c${call}`, name: 'twitter_outreach', arguments: `{"cursor":${call}}` },
              ],
            },
    );

    expect(finalSynthesisPerCall.filter(Boolean)).toHaveLength(1);
    expect(result.truncatedByTimeBudget).toBe(true);
    expect(result.content).toMatch(/Partial results/);
    // The late call never ran: exactly one tool executed per PRE-synthesis turn, and
    // none for the synthesis turn itself.
    expect(executedTools).toHaveLength(finalSynthesisPerCall.filter((f) => !f).length);
  });

  it('applies a set_work_plan_status call discarded by the forced synthesis instead of dropping it (ENG-1682 follow-up)', async () => {
    // Prod session f771b626-…: create_html_file succeeded, but the turn ran out of time
    // one call before the model could mark the step completed. Discarding that late
    // set_work_plan_status call like every other one left the step stuck "pending"
    // forever even though the deliverable was already done. Applying it directly (a
    // single bounded DB write, not another LLM round trip) closes the gap.
    const workPlanSession = {
      sessionId: 'test-session',
      messages: [],
      associatedSkills: null,
      workPlan: {
        title: 'Test Plan',
        steps: [
          { stepCount: 1, title: 'Step 1', status: 'completed' },
          { stepCount: 2, title: 'Step 2', status: 'pending' },
        ],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    };
    installStandardMockDeps(workPlanSession);
    const mockChatbotService = require('../../../services/chatbotService');
    mockChatbotService.chatbotDb.updateSessionWorkPlan = jest.fn().mockResolvedValue(workPlanSession);
    mockChatbotService.chatbotDb.updateSessionWorkPlanInputRequest = jest.fn().mockResolvedValue(workPlanSession);
    mockChatbotService.chatbotDb.updateCalledFunctions = jest.fn().mockResolvedValue(undefined);
    mockChatbotService.chatbotDb.addAssociatedSkills = jest.fn().mockResolvedValue(undefined);

    const { result, executedTools } = await runRealLoop(
      (call, isFinalSynthesis) =>
        isFinalSynthesis
          ? {
              content: 'Report generated — here is what I finished before the time limit.',
              tool_calls: [
                {
                  id: 'late-status',
                  name: 'set_work_plan_status',
                  arguments: JSON.stringify({
                    updates: [{ stepCount: 2, status: 'completed', notes: 'Report generated' }],
                  }),
                },
              ],
            }
          : {
              content: `Scanned batch ${call + 1}.`,
              tool_calls: [{ id: `c${call}`, name: 'twitter_outreach', arguments: `{"cursor":${call}}` }],
            },
    );

    expect(result.truncatedByTimeBudget).toBe(true);
    // The late call never ran through the normal tool-execution path...
    expect(executedTools).not.toContain('set_work_plan_status');
    // ...but its state effect still applied: the step is completed in the DB despite the
    // turn running out of time before the model's call could go through normally.
    expect(mockChatbotService.chatbotDb.updateSessionWorkPlan).toHaveBeenCalledWith(
      'test-session',
      expect.objectContaining({
        steps: expect.arrayContaining([
          expect.objectContaining({ stepCount: 2, status: 'completed', notes: 'Report generated' }),
        ]),
      }),
    );
  });

  // ENG-3229: a wrap-up that answers with a tool call and no text used to end in the canned
  // limit message, with minutes left and all the gathered work unused.
  describe('a wrap-up that only calls tools', () => {
    const search = (call: number) => ({ content: '', tool_calls: [{ id: `c${call}`, name: 'twitter_outreach', arguments: `{"cursor":${call}}` }] });
    const callOf = (call: number) => (service as any).callLLM.mock.calls[call];

    it('is asked once more over a plain-text history with no tools, and that answer is delivered', async () => {
      const warn = jest.spyOn(console, 'warn');
      const { result, elapsedMs, finalSynthesisPerCall, toolsOfferedPerCall, executedTools } = await runRealLoop(
        (call, isFinalSynthesis) => {
          if (isFinalSynthesis && !callOf(call)[2].tools) return { content: 'Verified: six posts. Reply continue for the rest.' };
          return search(call);
        },
        20_000,
      );

      expect(result.content).toContain('Verified: six posts.');
      // The rest of the loop sees the turn as answered, not as an empty one it must not retry.
      expect(warn.mock.calls.some((c) => String(c[0]).includes('suppressing empty_synthesis_retry'))).toBe(false);
      expect(result.truncatedByTimeBudget).toBe(true);
      expect(finalSynthesisPerCall.filter(Boolean)).toHaveLength(2);
      // One send, bounded to what is left before the hard cap.
      const options = callOf(toolsOfferedPerCall.length - 1)[2];
      expect(options.singleAttempt).toBe(true);
      expect(options.timeoutMs).toBeLessThanOrEqual(CAP_MS - (elapsedMs - 20_000));
      // The delivered message carries the usage of both wrap-up calls (15 tokens each).
      expect(result.responseMessages.filter((m: any) => m.role === 'assistant').at(-1).usage.total_tokens).toBe(30);
      expect(toolsOfferedPerCall[toolsOfferedPerCall.length - 1]).toBe(false);
      const sent = callOf(toolsOfferedPerCall.length - 1)[1];
      expect(sent.some((m: any) => m.role === 'tool' || m.tool_calls)).toBe(false);
      expect(JSON.stringify(sent)).toContain('mock:twitter_outreach');
      // The call the wrap-up asked for never ran.
      expect(executedTools).toHaveLength(toolsOfferedPerCall.length - 2);
      expect(elapsedMs).toBeLessThanOrEqual(CAP_MS);
    });

    it('is not asked again when no call fits in the time left', async () => {
      const { result, finalSynthesisPerCall, elapsedMs } = await runRealLoop((call) => search(call), 60_000);

      expect(finalSynthesisPerCall.filter(Boolean)).toHaveLength(1);
      expect(result.content).toMatch(/time limit/i);
      expect(elapsedMs).toBeLessThanOrEqual(CAP_MS);
    });

    it('is not asked again when the time left is too short for a call', async () => {
      const { result, finalSynthesisPerCall } = await runRealLoop((call) => search(call), 28_000);

      expect(finalSynthesisPerCall.filter(Boolean)).toHaveLength(1);
      expect(result.content).toMatch(/time limit/i);
    });

    it('is not asked again when it wrote text next to the tool call', async () => {
      const { result, finalSynthesisPerCall } = await runRealLoop(
        (call, isFinalSynthesis) => (isFinalSynthesis ? { ...search(call), content: 'Partial results so far.' } : search(call)),
        20_000,
      );

      expect(finalSynthesisPerCall.filter(Boolean)).toHaveLength(1);
      expect(result.content).toContain('Partial results so far.');
    });

    it.each(['[Tool call: twitter_outreach {"cursor":99}]', '}]'])('does not deliver %s as the answer', async (reply) => {
      const { result, finalSynthesisPerCall } = await runRealLoop(
        (call, isFinalSynthesis) => (isFinalSynthesis && !callOf(call)[2].tools ? { content: reply } : search(call)),
        20_000,
      );

      expect(finalSynthesisPerCall.filter(Boolean)).toHaveLength(2);
      expect(result.content).not.toContain(reply);
    });

    it('drops the extra answer when the user pressed Stop during the call', async () => {
      let stopped = false;
      const { result } = await runRealLoop(
        (call, isFinalSynthesis) => {
          if (isFinalSynthesis && !callOf(call)[2].tools) { stopped = true; return { content: 'Too late.' }; }
          return search(call);
        },
        20_000,
        undefined,
        () => stopped,
      );

      expect(result.content).not.toContain('Too late.');
    });

    it('waits for the extra call under its own deadline, not the transport timeout alone', async () => {
      const deadline = jest.spyOn(plainSynthesis, 'withinDeadline').mockImplementationOnce(() => Promise.reject(new Error('no answer within the deadline')));
      const { result, toolsOfferedPerCall } = await runRealLoop(
        (call, isFinalSynthesis) => (isFinalSynthesis && !callOf(call)[2].tools ? { content: 'Too slow.' } : search(call)),
        20_000,
      );

      expect(deadline).toHaveBeenCalledWith(expect.anything(), callOf(toolsOfferedPerCall.length - 1)[2].timeoutMs);
      expect(result.content).toMatch(/time limit/i);
      deadline.mockRestore();
    });

    const answerPlain = (call: number, isFinalSynthesis: boolean) =>
      isFinalSynthesis && !callOf(call)[2].tools ? { content: 'Verified: six posts.' } : search(call);

    it('is asked again for an answered question card in a chat without a work plan', async () => {
      const { result } = await runRealLoop(answerPlain, 20_000, undefined, undefined, true);

      expect(result.content).toContain('Verified: six posts.');
    });

    it('is asked again for an answered card in a work plan with no pending step', async () => {
      installStandardMockDeps({
        sessionId: 'test-session', messages: [], associatedSkills: null,
        workPlan: { title: 'Plan', steps: [{ stepCount: 1, title: 'Step 1', status: 'completed' }], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      });
      const { result } = await runRealLoop(answerPlain, 20_000, undefined, undefined, true);

      expect(result.content).toContain('Verified: six posts.');
    });

    it('is not asked again on an answer turn of a work plan, whose own check replaces the text', async () => {
      installStandardMockDeps({
        sessionId: 'test-session', messages: [], associatedSkills: null,
        workPlan: { title: 'Plan', steps: [{ stepCount: 1, title: 'Step 1', status: 'pending' }], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      });
      const { toolsOfferedPerCall } = await runRealLoop(answerPlain, 20_000, undefined, undefined, true);

      expect(toolsOfferedPerCall.every((offered) => offered)).toBe(true);
    });

    it('keeps the limit message when the extra call fails', async () => {
      const { result, finalSynthesisPerCall } = await runRealLoop((call, isFinalSynthesis) => {
        if (isFinalSynthesis && !callOf(call)[2].tools) throw new Error('503 upstream');
        return search(call);
      }, 20_000);

      expect(finalSynthesisPerCall.filter(Boolean)).toHaveLength(2);
      expect(result.content).toMatch(/time limit/i);
    });
  });

  it('warns the model to wrap up before it stops honouring tool calls', async () => {
    let sawWrapUpNudge = false;
    let sawFinalNudge = false;
    await runRealLoop((call, isFinalSynthesis) => {
      const messages = (service as any).callLLM.mock.calls[call]?.[1] || [];
      const text = messages
        .filter((m: any) => m.role === 'system' && typeof m.content === 'string')
        .map((m: any) => m.content)
        .join('\n');
      if (/\[SYSTEM\][^\n]*time budget/i.test(text)) sawWrapUpNudge = true;
      if (/\[SYSTEM WARNING\][^\n]*time limit/i.test(text)) sawFinalNudge = true;
      return isFinalSynthesis
        ? { content: 'Here is what I gathered before the time limit.' }
        : {
            content: `Scanned batch ${call + 1}.`,
            tool_calls: [{ id: `c${call}`, name: 'twitter_outreach', arguments: `{"cursor":${call}}` }],
          };
    });

    expect(sawWrapUpNudge).toBe(true);
    expect(sawFinalNudge).toBe(true);
  });

  it('falls back to a partial-delivery message when the synthesis turn returns nothing', async () => {
    const { result, elapsedMs, finalSynthesisPerCall } = await runRealLoop((call, isFinalSynthesis) =>
      isFinalSynthesis
        ? { content: '' }
        : {
            content: '',
            tool_calls: [{ id: `c${call}`, name: 'twitter_outreach', arguments: `{"cursor":${call}}` }],
          },
    );

    expect(result.truncatedByTimeBudget).toBe(true);
    expect(result.content).toMatch(/time limit/i);
    // The empty-synthesis retry ladder must NOT fire here. Every millisecond left is
    // inside the reserve held back for this one call, so a retry would spend it and
    // could let the controller's cap fire mid-call — discarding the whole turn, which
    // is the ENG-907 failure itself. One synthesis attempt, then deliver.
    expect(finalSynthesisPerCall.filter(Boolean)).toHaveLength(1);
    expect(elapsedMs).toBeLessThanOrEqual(CAP_MS);
  });

  it('still prefers the ledger recap over the time-limit message when the forced synthesis returns residue (ENG-1576 correction)', async () => {
    // A forced-final-synthesis turn (truncatedByTimeBudget) can ALSO produce
    // residue-shaped output ("}]") — isUnusableSynthesis runs unconditionally, so
    // the two flags are not mutually exclusive (CodeRabbit question, PR #2639). An
    // earlier revision of this fix made that combination defer to the generic
    // time-limit message instead of the ledger recap — but that's wrong:
    // synthesisResidueDropped also covers ENG-1188's echoed-nudge detection
    // (including the wall-clock nudge specifically — see nudgeEchoRecovery.test.ts's
    // "recovers with the executed-action ledger when the forced synthesis turn
    // echoes the time-budget nudge"), and ENG-1188's entire point is that an echoed
    // nudge must never reach the user, EVEN under time-budget truncation. Since
    // isUnusableSynthesis gives the caller no way to distinguish plain residue from
    // a nudge echo, the ledger recap has to win for both — reverted to match.
    const { result, elapsedMs, finalSynthesisPerCall } = await runRealLoop((call, isFinalSynthesis) =>
      isFinalSynthesis
        ? { content: '}]' }
        : {
            content: '',
            tool_calls: [{ id: `c${call}`, name: 'twitter_outreach', arguments: `{"cursor":${call}}` }],
          },
    );

    expect(result.truncatedByTimeBudget).toBe(true);
    expect(result.content).toMatch(/built directly from the actions I actually ran/);
    expect(result.content).toContain('twitter_outreach');
    expect(result.content).not.toMatch(/time limit/i);
    expect(finalSynthesisPerCall.filter(Boolean)).toHaveLength(1);
    expect(elapsedMs).toBeLessThanOrEqual(CAP_MS);
  });

  it('delivers a token-truncated synthesis as-is instead of spending the reserve on a continuation', async () => {
    // Same hazard from the other continuation ladder: a synthesis that stops on
    // max_tokens normally gets a "keep going" round trip. Inside the reserve there is no
    // room for one, and the clipped text is a real partial answer — ship it.
    const { result, elapsedMs, finalSynthesisPerCall } = await runRealLoop(
      (call, isFinalSynthesis) =>
        isFinalSynthesis
          ? {
              content: 'Partial results — 6 of the 10 best posts:\n1. @wallet_dev on agentic',
              finish_reason: 'length',
            }
          : {
              content: `Scanned batch ${call + 1}.`,
              tool_calls: [{ id: `c${call}`, name: 'twitter_outreach', arguments: `{"cursor":${call}}` }],
            },
    );

    expect(result.truncatedByTimeBudget).toBe(true);
    expect(result.content).toMatch(/Partial results/);
    expect(finalSynthesisPerCall.filter(Boolean)).toHaveLength(1);
    expect(elapsedMs).toBeLessThanOrEqual(CAP_MS);
  });

  it('does not start an unaffordable backup-model retry when the synthesis call fails', async () => {
    // The transient-error handler normally retries the whole call on a backup model. On the
    // forced-synthesis turn the only time left is the reserve for that single call, so a
    // retry runs past the controller's cap — and the cap discards everything, which is the
    // ENG-907 failure itself. The turn must end with what it has instead.
    let call = 0;
    const modelsCalled: string[] = [];
    jest.spyOn(service as any, 'callLLM').mockImplementation(async (...args: any[]) => {
      const model = args[0];
      const messages = args[1] || [];
      const isFinalSynthesis = messages.some(
        (m: any) =>
          m?.role === 'system' &&  // Opslane 2026-10-13: budget nudges are system-role
          typeof m.content === 'string' &&
          /\[SYSTEM WARNING\][^\n]*time limit/i.test(m.content),
      );
      modelsCalled.push(model);
      nowMs += 60_000;
      if (isFinalSynthesis) {
        // A transient failure — the only kind the backup retry would have handled —
        // raised after the call burned the rest of the reserve.
        throw new Error('Too many requests, please try again later');
      }
      return buildLLMResponse({
        content: `Scanned batch ${++call}.`,
        tool_calls: [{ id: `c${call}`, name: 'twitter_outreach', arguments: `{"cursor":${call}}` }],
      });
    });
    jest.spyOn(service as any, 'executeTool').mockResolvedValue(
      JSON.stringify({ success: true, data: 'mock' }),
    );
    jest.spyOn(service as any, 'generateSuggestedReplies').mockResolvedValue([]);

    const startedAt = nowMs;
    const result = (await service.generateMarketingResponse(
      'Find me the 10 best X posts about agentic wallets, 10 more to reply to, 5 accounts to monitor, and the order to reply in.',
      [] as any,
      'test-user',
      service.default_model,
      'test-session',
      false, undefined, undefined, false, undefined, undefined, undefined, false, false,
      nowMs,
    )) as any;

    // It did NOT throw the turn away, and it did NOT cross the caller's deadline.
    expect(nowMs - startedAt).toBeLessThanOrEqual(CAP_MS);
    expect(result.truncatedByTimeBudget).toBe(true);
    expect(result.content).toMatch(/time limit/i);
    // Only one model was ever used — no backup retry was started.
    expect(new Set(modelsCalled).size).toBe(1);
  });

  it('sizes the retry against a FULL call, not the attempt that failed fast', async () => {
    // A primary that fails fast — an immediate 429, a dropped socket — burns almost no
    // clock. Judging affordability by that attempt alone would wave through a backup call
    // that is far slower than the time left, and it would cross the cap and discard the
    // partial answer anyway. The retry costs a full call, so it is measured against the
    // slowest full call this run actually made.
    const SLOW_CALL_MS = 150_000;
    let call = 0;
    const modelsCalled: string[] = [];
    jest.spyOn(service as any, 'callLLM').mockImplementation(async (...args: any[]) => {
      const messages = args[1] || [];
      const isFinalSynthesis = messages.some(
        (m: any) =>
          m?.role === 'system' &&  // Opslane 2026-10-13: budget nudges are system-role
          typeof m.content === 'string' &&
          /\[SYSTEM WARNING\][^\n]*time limit/i.test(m.content),
      );
      modelsCalled.push(args[0]);
      if (isFinalSynthesis) {
        nowMs += 1_000; // fails almost immediately
        throw new Error('Too many requests, please try again later');
      }
      nowMs += SLOW_CALL_MS;
      return buildLLMResponse({
        content: `Scanned batch ${++call}.`,
        tool_calls: [{ id: `c${call}`, name: 'twitter_outreach', arguments: `{"cursor":${call}}` }],
      });
    });
    jest.spyOn(service as any, 'executeTool').mockResolvedValue(
      JSON.stringify({ success: true, data: 'mock' }),
    );
    jest.spyOn(service as any, 'generateSuggestedReplies').mockResolvedValue([]);

    const startedAt = nowMs;
    const result = (await service.generateMarketingResponse(
      'Find me the 10 best X posts about agentic wallets, 10 more to reply to, 5 accounts to monitor, and the order to reply in.',
      [] as any,
      'test-user',
      service.default_model,
      'test-session',
      false, undefined, undefined, false, undefined, undefined, undefined, false, false,
      nowMs,
    )) as any;

    // There was more clock left than the 1s failure took, but nowhere near enough for
    // another 150s call — so no backup was started and the turn stayed inside the cap.
    expect(new Set(modelsCalled).size).toBe(1);
    expect(nowMs - startedAt).toBeLessThanOrEqual(CAP_MS);
    expect(result.truncatedByTimeBudget).toBe(true);
    expect(result.content).toMatch(/time limit/i);
  });

  it('does not issue a second model call after a transient forced-synthesis failure', async () => {
    let call = 0;
    const modelsCalled: string[] = [];
    jest.spyOn(service as any, 'callLLM').mockImplementation(async (...args: any[]) => {
      const messages = args[1] || [];
      const isFinalSynthesis = messages.some(
        (m: any) =>
          m?.role === 'system' &&  // Opslane 2026-10-13: budget nudges are system-role
          typeof m.content === 'string' &&
          /\[SYSTEM WARNING\][^\n]*time limit/i.test(m.content),
      );
      modelsCalled.push(args[0]);
      if (isFinalSynthesis) {
        nowMs += 1_000;
        throw new Error('Too many requests, please try again later');
      }
      nowMs += 30_000;
      return buildLLMResponse({
        content: `Scanned batch ${++call}.`,
        tool_calls: [{ id: `c${call}`, name: 'twitter_outreach', arguments: `{"cursor":${call}}` }],
      });
    });
    jest.spyOn(service as any, 'executeTool').mockResolvedValue(
      JSON.stringify({ success: true, data: 'mock' }),
    );
    jest.spyOn(service as any, 'generateSuggestedReplies').mockResolvedValue([]);
    const result = (await service.generateMarketingResponse(
      'Find me the 10 best X posts about agentic wallets, 10 more to reply to, 5 accounts to monitor, and the order to reply in.',
      [] as any,
      'test-user',
      service.default_model,
      'test-session',
      false, undefined, undefined, false, undefined, undefined, undefined, false, false,
      nowMs,
    )) as any;

    expect(new Set(modelsCalled)).toEqual(new Set([service.default_model]));
    expect(result.truncatedByTimeBudget).toBe(true);
    expect(result.content).toMatch(/time limit/i);
  });

  it('lets a NON-transient synthesis failure propagate instead of reporting a timeout', async () => {
    // The affordability guard above must not become a catch-all. A context-limit,
    // content-policy or malformed-request failure has no retry to skip, and dressing one
    // up as "I hit the time limit — reply continue" would invite the user straight back
    // into the same error. Those keep their existing classification path.
    let call = 0;
    jest.spyOn(service as any, 'callLLM').mockImplementation(async (...args: any[]) => {
      const messages = args[1] || [];
      const isFinalSynthesis = messages.some(
        (m: any) =>
          m?.role === 'system' &&  // Opslane 2026-10-13: budget nudges are system-role
          typeof m.content === 'string' &&
          /\[SYSTEM WARNING\][^\n]*time limit/i.test(m.content),
      );
      nowMs += 60_000;
      if (isFinalSynthesis) {
        throw new Error('This model\'s maximum context length is 200000 tokens');
      }
      return buildLLMResponse({
        content: `Scanned batch ${++call}.`,
        tool_calls: [{ id: `c${call}`, name: 'twitter_outreach', arguments: `{"cursor":${call}}` }],
      });
    });
    jest.spyOn(service as any, 'executeTool').mockResolvedValue(
      JSON.stringify({ success: true, data: 'mock' }),
    );
    jest.spyOn(service as any, 'generateSuggestedReplies').mockResolvedValue([]);

    // It raises instead of returning, so the error reaches the controller's existing
    // classification path (isContextLimitError et al. read `originalMessage`) rather than
    // coming back as a successful time-budget truncation whose "continue" invitation would
    // just re-run the same failing call.
    const rejection = await service
      .generateMarketingResponse(
        'Find me the 10 best X posts about agentic wallets, 10 more to reply to, 5 accounts to monitor, and the order to reply in.',
        [] as any,
        'test-user',
        service.default_model,
        'test-session',
        false, undefined, undefined, false, undefined, undefined, undefined, false, false,
        nowMs,
      )
      .then(
        (value: any) => ({ resolved: value }),
        (error: any) => ({ error }),
      );

    expect((rejection as any).resolved).toBeUndefined();
    expect((rejection as any).error.originalMessage).toMatch(/context length/i);
    expect((rejection as any).error.message).not.toMatch(/time limit/i);
  });

  it('still honours the max-tokens continuation when the time budget is NOT spent', async () => {
    // The suppression above is scoped to the forced-synthesis phase only. A fast run that
    // hits max_tokens must keep its ordinary continuation, or this fix would silently
    // truncate every long answer in the product.
    const { result, elapsedMs, finalSynthesisPerCall } = await runRealLoop(
      (call) =>
        call === 0
          ? { content: 'Here are the 10 best posts: 1. …', finish_reason: 'length' }
          : { content: ' …and the reply order.' },
      5_000,
    );

    expect(result.truncatedByTimeBudget).toBeFalsy();
    expect(finalSynthesisPerCall.some(Boolean)).toBe(false);
    expect(elapsedMs).toBeLessThan(CAP_MS / 2);
    // Two calls happened: the truncated one and its continuation.
    expect(finalSynthesisPerCall).toHaveLength(2);
    expect(result.content).toMatch(/reply order/);
  });

  it("measures against the CALLER's deadline, not the moment the loop happened to start", async () => {
    // The turn the user waits on starts in the controller: it stamps `turnStartMs` and
    // immediately arms withGenerationTimeout, then spends real time on the session and
    // message reads, the title LLM call, the fork IPC hop and the memory backfill before
    // the loop below ever runs. Anchoring on a local Date.now() here would put the loop's
    // cap that much LATER than the deadline actually enforced — the setup latency would
    // come straight out of the synthesis reserve, and a slow enough setup would let the
    // controller guillotine the turn before the loop ever wrapped itself up.
    const keepSearching = (call: number, isFinalSynthesis: boolean) =>
      isFinalSynthesis
        ? { content: 'Partial results — here is what I gathered before the time limit.' }
        : {
            content: `Scanned batch ${call + 1}.`,
            tool_calls: [{ id: `c${call}`, name: 'twitter_outreach', arguments: `{"cursor":${call}}` }],
          };

    const SETUP_LATENCY_MS = 180_000; // 3 min burned before the loop starts

    // Stamped at the moment the loop starts (no setup latency).
    const promptStamp = await runRealLoop(keepSearching, 30_000);

    // Same run, but the caller's cap started SETUP_LATENCY_MS ago.
    jest.clearAllMocks();
    service = new AgentModeService();
    installStandardMockDeps();
    const callerTurnStartMs = nowMs;
    nowMs += SETUP_LATENCY_MS;
    const lateStamp = await runRealLoop(keepSearching, 30_000, callerTurnStartMs);

    // Both deliver a partial answer, but the late-stamped run stops sooner because it
    // knows it has 3 fewer minutes — and it finishes before the caller's REAL deadline.
    expect(lateStamp.result.truncatedByTimeBudget).toBe(true);
    expect(lateStamp.result.content).toMatch(/Partial results/);
    expect(lateStamp.endedAtMs).toBeLessThanOrEqual(callerTurnStartMs + CAP_MS);
    expect(lateStamp.finalSynthesisPerCall.length)
      .toBeLessThan(promptStamp.finalSynthesisPerCall.length);
  });

  it('stays out of the way entirely when the caller enforces NO deadline', async () => {
    // Regression guard for the uncapped call paths. `withGenerationTimeout` wraps only
    // the interactive and ishare endpoints; scheduled runs, Slack, GTM, admin replay and
    // email all call this loop with no wall-clock cap at all. Deriving a cap from
    // AGENT_MODE_GENERATION_TIMEOUT_MS regardless would invent a ceiling production does
    // not have.
    //
    // The concrete casualty is session bd733cb4 — the 5/5/5 "LinkedIn Engagement Queue"
    // scheduled run that ENG-907's own report holds up as the pattern to copy. Its first
    // turn ran 683s (14:00:04 → 14:11:27) and only wrote its knowledge-base queue, the
    // actual deliverable, at ~630s. A 600s-derived budget would have forced synthesis at
    // ~520s and thrown that away, converting a top-scoring run into a truncated partial.
    const TURN_MS = 683_000;
    const CALLS = 12;
    const { result, elapsedMs, finalSynthesisPerCall, executedTools } = await runRealLoop(
      (call) =>
        call < CALLS - 1
          ? {
              content: `Scanned batch ${call + 1}.`,
              tool_calls: [
                { id: `c${call}`, name: 'twitter_outreach', arguments: `{"cursor":${call}}` },
              ],
            }
          : { content: 'Queue prepared: 10 items written to the knowledge base.' },
      Math.floor(TURN_MS / CALLS),
      null, // uncapped caller — a scheduled run
    );

    // It ran well past the 600s cap, exactly as it does in production today...
    expect(elapsedMs).toBeGreaterThan(CAP_MS);
    // ...and was never truncated, nudged, or flagged for continuation.
    expect(result.truncatedByTimeBudget).toBeFalsy();
    expect(finalSynthesisPerCall.some(Boolean)).toBe(false);
    // Every tool call ran — including the late ones that carry the deliverable.
    expect(executedTools).toHaveLength(CALLS - 1);
    expect(result.content).toMatch(/Queue prepared/);
  });

  it('does NOT fire on a fast run that finishes well inside the budget (no false positive)', async () => {
    const { result, elapsedMs, finalSynthesisPerCall } = await runRealLoop(
      (call) =>
        call === 0
          ? { tool_calls: [{ id: 'c0', name: 'twitter_outreach', arguments: '{"cursor":0}' }] }
          : { content: 'Here are the 10 best posts, 10 more, 5 accounts, and the reply order.' },
      5_000,
    );

    expect(result.truncatedByTimeBudget).toBeFalsy();
    expect(elapsedMs).toBeLessThan(CAP_MS / 2);
    // The loop never entered synthesis mode — no nudge was ever injected.
    expect(finalSynthesisPerCall.some(Boolean)).toBe(false);
    expect(result.content).toMatch(/10 best posts/);
  });

  it('grows the synthesis reserve using slow TOOL-dispatch time, not just slow LLM calls (ENG-2121)', async () => {
    // Prod bug: a Meta ad-creative work-plan step spent its turn on heavy
    // knowledge-base reads (design tokens / media assets) and was cut off by the
    // whole-turn hard cap before it ever got to issue a generate_image call — the
    // user saw the bare "Partial results — I hit the time limit" fallback instead
    // of a graceful, nudge-driven partial answer. Every individual LLM call in
    // that turn was fast; it was the TOOL call (a heavy read_knowledge_base_files)
    // that was slow, and the reserve calc only ever widened for slow LLM calls —
    // so the budget kept reading as "normal" long after most of the clock was gone,
    // and a second slow read ran the turn straight past the hard cap.
    const SLOW_TOOL_MS = 380_000; // ~6.3 min, in line with a heavy multi-file KB read
    let call = 0;
    jest.spyOn(service as any, 'callLLM').mockImplementation(async (...args: any[]) => {
      const messages = args[1] || [];
      const isFinalSynthesis = messages.some(
        (m: any) =>
          m?.role === 'system' &&  // Opslane 2026-10-13: budget nudges are system-role
          typeof m.content === 'string' &&
          /\[SYSTEM WARNING\][^\n]*time limit/i.test(m.content),
      );
      nowMs += 5_000; // every LLM call itself is fast
      return buildLLMResponse(
        isFinalSynthesis
          ? { content: 'Partial results — here is what I gathered before the time limit.' }
          : {
              content: `Reading knowledge base batch ${++call}.`,
              tool_calls: [
                { id: `c${call}`, name: 'read_knowledge_base_files', arguments: '{"files":["design-tokens.json"]}' },
              ],
            },
      );
    });
    jest.spyOn(service as any, 'executeTool').mockImplementation(async (...args: any[]) => {
      const toolName: string = args[1];
      if (toolName === 'read_knowledge_base_files') {
        nowMs += SLOW_TOOL_MS;
      }
      return JSON.stringify({ success: true, data: `mock:${toolName}` });
    });
    jest.spyOn(service as any, 'generateSuggestedReplies').mockResolvedValue([]);

    const startedAt = nowMs;
    const result = (await service.generateMarketingResponse(
      'Generate the first wave of ad creatives using the brand design tokens.',
      [] as any,
      'test-user',
      service.default_model,
      'test-session',
      false, undefined, undefined, false, undefined, undefined, undefined, false, false,
      nowMs,
    )) as any;

    // The loop's own bookkeeping must never let elapsed time cross the controller's
    // hard cap — if it does, `withGenerationTimeout`'s real-clock race has already
    // fired and this graceful partial answer never reaches the user (ENG-2121).
    expect(nowMs - startedAt).toBeLessThanOrEqual(CAP_MS);
    expect(result.truncatedByTimeBudget).toBe(true);
    expect(result.content).toMatch(/Partial results/);
  });

  it('bounds every LLM call, including iteration 1, to the remaining turn budget (ENG-2121)', async () => {
    // Prod session d874874f's "Continue building all the creative" turn: iteration 1's
    // own LLM call ran the ENTIRE ~600s hard cap uninterrupted, with nothing dispatched
    // yet, so the between-iteration reserve check (which only runs BEFORE a call starts,
    // off PRIOR calls' durations) never got a chance to matter. Every call must carry an
    // explicit timeoutMs bound derived from the remaining budget so a pathological call
    // fails fast via a catchable error instead of silently eating the whole turn.
    const seenTimeoutMs: any[] = [];
    jest.spyOn(service as any, 'callLLM').mockImplementation(async (...args: any[]) => {
      const options = args[2] || {};
      seenTimeoutMs.push(options.timeoutMs);
      return buildLLMResponse({ content: 'Here is the answer.' });
    });
    jest.spyOn(service as any, 'generateSuggestedReplies').mockResolvedValue([]);

    await service.generateMarketingResponse(
      'Generate the first wave of ad creatives using the brand design tokens.',
      [] as any,
      'test-user',
      service.default_model,
      'test-session',
      false, undefined, undefined, false, undefined, undefined, undefined, false, false,
      nowMs,
    );

    expect(seenTimeoutMs).toHaveLength(1);
    expect(typeof seenTimeoutMs[0]).toBe('number');
    // Bounded well under the hard cap (leaving room for the synthesis reserve), and
    // never below the floor a call needs to have any real chance of succeeding.
    expect(seenTimeoutMs[0]).toBeLessThan(CAP_MS);
    expect(seenTimeoutMs[0]).toBeGreaterThanOrEqual(30_000);
  });

  it('never bounds a call to LONGER than the wall-clock actually left before the hard cap (CodeRabbit, PR #3050)', async () => {
    // The MIN_LLM_CALL_TIMEOUT_MS floor above exists so a call gets a real chance to
    // succeed — but applied blindly, it can hand out a bound bigger than the time
    // actually left (e.g. remainingMs=5000 flooring to 30000), letting this call run
    // PAST the controller's own hard cap and get killed by that uncontrolled race
    // instead of this one — recreating the exact failure mode this whole fix exists to
    // prevent. Model that by stamping the caller's deadline far enough in the past that
    // under 30s of real budget is left by the time the loop's first call fires.
    const seenTimeoutMs: any[] = [];
    jest.spyOn(service as any, 'callLLM').mockImplementation(async (...args: any[]) => {
      const options = args[2] || {};
      seenTimeoutMs.push(options.timeoutMs);
      return buildLLMResponse({ content: 'Here is the answer.' });
    });
    jest.spyOn(service as any, 'generateSuggestedReplies').mockResolvedValue([]);

    // Mirrors the existing "measures against the CALLER's deadline" test's pattern:
    // capture the deadline stamp BEFORE the clock advances, then advance `nowMs` (the
    // mocked Date.now()) to model setup latency the caller already burned before the
    // loop got control — turnStartMs stays the earlier, real anchor.
    const callerTurnStartMs = nowMs;
    const SETUP_LATENCY_MS = CAP_MS - 5_000; // only 5s of real budget left when the loop starts
    nowMs += SETUP_LATENCY_MS;

    await service.generateMarketingResponse(
      'Generate the first wave of ad creatives using the brand design tokens.',
      [] as any,
      'test-user',
      service.default_model,
      'test-session',
      false, undefined, undefined, false, undefined, undefined, undefined, false, false,
      callerTurnStartMs,
    );

    expect(seenTimeoutMs).toHaveLength(1);
    // Capped at (approximately) the ~5s actually left, never floored up to 30s.
    expect(seenTimeoutMs[0]).toBeLessThanOrEqual(5_000);
    expect(seenTimeoutMs[0]).toBeGreaterThan(0);
  });

  it('retries with a forced synthesis instead of failing loudly when the VERY FIRST call times out (ENG-2121)', async () => {
    // Prod session d874874f's SECOND turn ("Continue building all the creative"):
    // iteration 1's own LLM call ran the entire ~601s cap with nothing yet dispatched.
    // ENG-907's original design exempted iteration 1 from forced synthesis because
    // nothing had failed yet at that point — a reasonable reason to not PROACTIVELY
    // give up before trying. But this catch runs REACTIVELY, after the call already
    // failed, so that rationale does not apply: retrying costs nothing beyond the
    // reserve that would otherwise be thrown away, and even with zero tool work done,
    // the model itself can give the user an honest answer built from the REAL request
    // context — a materially better outcome than the generic diagnosis agent's guess,
    // which is what produced this exact session's hallucinated "I have successfully
    // completed the brand intelligence, market research..." fallback.
    let call = 0;
    jest.spyOn(service as any, 'callLLM').mockImplementation(async (...args: any[]) => {
      const messages = args[1] || [];
      const isFinalSynthesis = messages.some(
        (m: any) =>
          m?.role === 'system' &&  // Opslane 2026-10-13: budget nudges are system-role
          typeof m.content === 'string' &&
          /\[SYSTEM WARNING\][^\n]*time limit/i.test(m.content),
      );
      call++;
      if (isFinalSynthesis) {
        nowMs += 5_000;
        return buildLLMResponse({
          content: 'Partial results — I ran into a delay before I could start; nothing verified yet. Reply "continue" and I\'ll pick this up.',
        });
      }
      nowMs += 570_000;
      const err: any = new Error('Request timed out.');
      throw err;
    });
    jest.spyOn(service as any, 'generateSuggestedReplies').mockResolvedValue([]);

    const startedAt = nowMs;
    const result = (await service.generateMarketingResponse(
      'Generate the first wave of ad creatives using the brand design tokens.',
      [] as any,
      'test-user',
      service.default_model,
      'test-session',
      false, undefined, undefined, false, undefined, undefined, undefined, false, false,
      nowMs,
    )) as any;

    // Resolved gracefully — never thrown up to the controller.
    expect(nowMs - startedAt).toBeLessThanOrEqual(CAP_MS);
    expect(result.truncatedByTimeBudget).toBe(true);
    expect(result.content).toMatch(/Partial results/);
    // Exactly one retry after the timed-out first call.
    expect(call).toBe(2);
  });

  it('still fails loudly, tagged, when iteration 1\'s OWN retry also times out (no infinite loop, no false partial)', async () => {
    // The regression guard for the fix above: retrying is a bounded, one-shot
    // affordance, not a way to paper over a request that genuinely cannot complete in
    // time (e.g. the context itself is too large to process within the reserve). When
    // even the retry times out, this must still fail loudly and tagged — never loop
    // again, never fabricate a partial from nothing — so the controller's own salvage
    // backstop (which checks for images/tool work actually persisted so far) gets a
    // fair, honest chance instead of this loop looping forever or lying.
    jest.spyOn(service as any, 'callLLM').mockImplementation(async () => {
      nowMs += 570_000;
      const err: any = new Error('Request timed out.');
      throw err;
    });
    jest.spyOn(service as any, 'generateSuggestedReplies').mockResolvedValue([]);

    const rejection = await service
      .generateMarketingResponse(
        'Generate the first wave of ad creatives using the brand design tokens.',
        [] as any,
        'test-user',
        service.default_model,
        'test-session',
        false, undefined, undefined, false, undefined, undefined, undefined, false, false,
        nowMs,
      )
      .then(
        (value: any) => ({ resolved: value }),
        (error: any) => ({ error }),
      );

    expect((rejection as any).resolved).toBeUndefined();
    // The service wraps the raw error into a user-friendly one (agentModeService's own
    // outer catch) — the raw message survives on `.originalMessage`, and the tag this
    // fix adds must survive that same wrap (it did not, before this fix: the wrap only
    // forwarded status/code/originalMessage, silently dropping isGenerationTimeout).
    expect((rejection as any).error.originalMessage).toMatch(/timed out/i);
    expect((rejection as any).error.isGenerationTimeout).toBe(true);
  });

  it('retries with a forced synthesis instead of throwing when a LATER iteration times out (regression guard, ENG-2121)', async () => {
    // Prod session d874874f's FIRST turn ("Go"): 2 fast tool calls completed
    // (iterations 1-2), then iteration 3's LLM call alone ran ~578s and blew the cap.
    // That turn was only saved by the controller's OWN opportunistic salvage of the 2
    // completed tool results — this loop's synthesis mechanism never got involved. A
    // naive "just bound and throw" fix would make this WORSE: throwing an untagged
    // error here would skip the controller's salvage path entirely (it only fires on
    // its own isGenerationTimeout race) and fall straight to the generic diagnosis-agent
    // fallback. The loop must instead catch its OWN bounded timeout here and retry with
    // forced synthesis — the same graceful path the between-iteration check already
    // uses — so the turn still ends with the real work delivered.
    let call = 0;
    const modelCallCount = { value: 0 };
    jest.spyOn(service as any, 'callLLM').mockImplementation(async (...args: any[]) => {
      const messages = args[1] || [];
      const isFinalSynthesis = messages.some(
        (m: any) =>
          m?.role === 'system' &&  // Opslane 2026-10-13: budget nudges are system-role
          typeof m.content === 'string' &&
          /\[SYSTEM WARNING\][^\n]*time limit/i.test(m.content),
      );
      modelCallCount.value++;
      if (modelCallCount.value === 1) {
        nowMs += 8_000; // iteration 1: fast, e.g. list_knowledge_base_files
        return buildLLMResponse({
          content: 'Checking the design system knowledge base.',
          tool_calls: [{ id: `c${++call}`, name: 'read_knowledge_base_files', arguments: '{"files":["design.md"]}' }],
        });
      }
      if (isFinalSynthesis) {
        nowMs += 5_000;
        return buildLLMResponse({
          content: 'Partial results — read the design tokens; still need to generate the creatives.',
        });
      }
      // iteration 2: the pathological call that eats almost the whole remaining budget
      // and hits its own bound instead of returning.
      nowMs += 560_000;
      const err: any = new Error('Request timed out.');
      throw err;
    });
    jest.spyOn(service as any, 'executeTool').mockResolvedValue(
      JSON.stringify({ success: true, data: 'mock' }),
    );
    jest.spyOn(service as any, 'generateSuggestedReplies').mockResolvedValue([]);

    const startedAt = nowMs;
    const result = (await service.generateMarketingResponse(
      'Generate the first wave of ad creatives using the brand design tokens.',
      [] as any,
      'test-user',
      service.default_model,
      'test-session',
      false, undefined, undefined, false, undefined, undefined, undefined, false, false,
      nowMs,
    )) as any;

    // Resolved gracefully — never thrown up to the controller.
    expect(nowMs - startedAt).toBeLessThanOrEqual(CAP_MS);
    expect(result.truncatedByTimeBudget).toBe(true);
    expect(result.content).toMatch(/Partial results/);
    // Exactly one retry after the timed-out call: iteration 1 + the failed iteration 2 +
    // one forced-synthesis retry.
    expect(modelCallCount.value).toBe(3);
  });
});
