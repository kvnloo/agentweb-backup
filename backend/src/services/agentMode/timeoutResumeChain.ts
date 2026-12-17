/**
 * ENG-3394: the round orchestrator for a portal timeout-resume chain.
 *
 * After every round (the initial /generate turn is round 1) it re-reads persisted history and the
 * session intent, decides with the pure stop ladder, and — only if the decision is "continue" and
 * this caller wins the single conditional round claim — schedules the next round. A round runs as
 * an ordinary attended turn with the hidden auto-continuation marker, under the same whole-turn
 * deadline as any interactive turn, measured from that round's own start.
 *
 * Every side effect is an injected dependency, so the controller supplies the lock, the generation
 * call and the clock, and tests supply fakes. Never rejects: it is always invoked fire-and-forget.
 * Logs are content-free: ids, counts, reasons, spend — never request text, item text or tool data.
 */
import {
  SILENT_STOP_REASONS,
  isTimeoutResumeAllowlisted,
  isTimeoutResumeEnabledForOrg,
  buildHandoffDirective,
  buildTimeoutResumeStopNote,
  decideNextRound,
  summarizeChainProgress,
  responseAsksUser,
  type RoundDecision,
  type StopReason,
  type TimeoutResumeIntent,
} from './timeoutResume';
import type { TimeoutResumeStore, TimeoutResumeScope } from './timeoutResumeGuard';

export interface ChainContext {
  sessionId: string;
  userId: string;
  chainId: string;
  /** epoch ms the chain's root turn started */
  rootAtMs: number;
  /** deploy recovery: the fence this caller holds; its round claims and stops are void once it moves */
  fence?: number;
}

export interface RoundResult {
  timeout: 'soft' | 'hard' | null;
  cancelled?: boolean;
  pausedBySessionLimit?: boolean;
  asksUser?: boolean;
  errored?: boolean;
  /** an existing scheduler (media batch / work plan) takes over this session's continuation */
  handedOff?: boolean;
}

export interface ChainDeps {
  store: TimeoutResumeStore;
  /** strongly consistent session history */
  readMessages(sessionId: string): Promise<any[]>;
  /** org opt-in, re-read every round (the switch can be turned off mid-chain) */
  isEnabled(userId: string): Promise<boolean>;
  creditsAllowed(userId: string): Promise<boolean>;
  claimLock(sessionId: string, userId: string): boolean | Promise<boolean>;
  releaseLock(sessionId: string): void;
  /** Run one round. Persists the directive as a hidden auto-continuation message. */
  runRound(input: { directive: string; turnStartMs: number; deadlineMs: number; chainId: string; round: number; fence?: number; owner?: string }): Promise<RoundResult>;
  /** the whole-turn cap every round gets (the interactive GENERATION_TIMEOUT_MS) */
  roundTimeoutMs: number;
  now(): number;
  schedule(fn: () => Promise<void>): void;
  log(line: string): void;
  // Deploy recovery. All optional: without `instanceId` rounds are not leased (behaviour as before).
  /** this process's lease identity */
  instanceId?: string;
  /** true once graceful drain began: no round is admitted; claimed rounds are persisted released */
  isDraining?(): boolean;
  /** keep the round's lease alive; `onLost` fires when it is no longer ours. Returns a stop function. */
  startHeartbeat?(lease: { sessionId: string; chainId: string; owner: string; fence: number }, onLost: () => void): () => void;
  /** cancel this process's run of a session (its lease was lost) */
  cancelRound?(sessionId: string): void;
  /** a short visible assistant message in the session (the same append the recovery warning uses) */
  appendWarning?(text: string): Promise<void>;
  /** a persisted, visible assistant progress note, pushed before generation starts */
  appendProgress?(text: string): Promise<void>;
}

type Logged = Record<string, unknown>;

function spendUsd(intent: TimeoutResumeIntent | undefined, spendMicroUsd: number | undefined): number | null {
  if (typeof spendMicroUsd !== 'number' || typeof intent?.spend0 !== 'number') return null;
  return Math.max(0, spendMicroUsd - intent.spend0) / 1_000_000;
}

/**
 * After a stop this caller made (so at most once per chain), tell the user when it is one they would
 * otherwise never hear about. Not when they have written since the chain began: their own message
 * moved on, and a note would interrupt it. Never rejects.
 */
async function announceStop(ctx: ChainContext, reason: StopReason, deps: ChainDeps, round?: number): Promise<void> {
  if (!deps.appendWarning || (!SILENT_STOP_REASONS.has(reason) && reason !== 'question_or_approval')) return;
  try {
    const [messages, { intent }] = await Promise.all([deps.readMessages(ctx.sessionId), deps.store.read(ctx.sessionId)]);
    if (summarizeChainProgress(messages, undefined, ctx.rootAtMs).userInputSinceRoot) return;
    const current = intent?.chainId === ctx.chainId ? intent : undefined;
    const writes = Object.values(current?.writes || {});
    const noList = summarizeChainProgress(messages, current, ctx.rootAtMs).items === null;
    const uncertainWrite = writes.some((w) => w.s !== 'd') || (noList && current?.tainted === true);
    if (reason === 'question_or_approval') {
      await deps.appendWarning("I've paused here. Please reply to the question or approval request above.");
    } else if (round !== 1 || uncertainWrite) {
      await deps.appendWarning(buildTimeoutResumeStopNote(uncertainWrite));
    }
  } catch (error) {
    deps.log(JSON.stringify({ event: 'timeout_resume', sessionId: ctx.sessionId, chainId: ctx.chainId, action: 'note_failed', reason, error: (error as Error)?.name ?? 'Error' }));
  }
}

async function safely<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try { return await fn(); } catch { return fallback; }
}

/** Shared read-only decision for timeout wording and the subsequent round claim. */
async function evaluateTimeoutResumeRound(
  ctx: ChainContext, round: number, result: RoundResult,
  deps: Pick<ChainDeps, 'store' | 'readMessages' | 'isEnabled' | 'creditsAllowed'>, roundStartMs: number,
) {
  const [state, messages, enabled, creditsAllowed] = await Promise.all([
    deps.store.read(ctx.sessionId),
    deps.readMessages(ctx.sessionId),
    safely(() => deps.isEnabled(ctx.userId), false),
    safely(() => deps.creditsAllowed(ctx.userId), false),
  ]);
  const intent = state.intent;
  const intentState = !intent ? 'missing' : intent.chainId !== ctx.chainId ? 'superseded' : intent.status !== 'active' ? 'stopped' : 'ok';
  const progress = summarizeChainProgress(messages, intent, ctx.rootAtMs);
  // A hard-timeout salvage footer may follow the reply. Check every assistant part of
  // this turn, stopping at its user/directive boundary so an older question is irrelevant.
  const turnStart = messages.map((m) => m?.role).lastIndexOf('user');
  const asksUser = messages.slice(turnStart + 1).some((m) => m?.role === 'assistant' && responseAsksUser(m));
  const decision: RoundDecision = result.handedOff
    ? { action: 'stop', reason: 'other_scheduler' }
    : decideNextRound({
    enabled,
    round,
    timeout: result.timeout,
    cancelled: result.cancelled === true,
    userInputSinceRoot: progress.userInputSinceRoot,
    pausedBySessionLimit: result.pausedBySessionLimit === true,
    asksUser: result.asksUser === true || asksUser,
    intent: intentState,
    tainted: intent?.tainted === true,
    unfinishedWrite: Object.values(intent?.writes || {}).some((w) => w.s !== 'd'),
    unmatchedWrites: progress.unmatchedWrites > 0,
    itemsKnown: progress.items !== null,
    noList: progress.items === null && !!progress.originalRequest?.trim(),
    hasWriteAttempt: progress.hasWriteAttempt,
    remaining: progress.remaining.length,
    // List mode retains its two-read-round cap. No-list mode requires novel read data every round.
    novelProgress: progress.items === null
      ? progress.novelReadsSince(roundStartMs) > 0
      : progress.doneWritesInRound(round) > 0
        || (progress.novelReadsSince(roundStartMs) > 0 && round - progress.lastDoneWriteRound < 2),
    creditsAllowed,
    errored: result.errored === true,
  });
  return { state, intentState, progress, decision };
}

export async function isTimeoutResumeEnabledForUser(userId: string): Promise<boolean> {
  if (!isTimeoutResumeAllowlisted(userId)) return false;
  const { userDb, orgDb } = await import('../db');
  const owner = await userDb.getUserById(userId);
  if (!owner?.orgId) return false;
  return isTimeoutResumeEnabledForOrg(await orgDb.getOrgById(owner.orgId, ['portalTimeoutResumeEnabled'], true));
}

/** Select the existing manual reply unless the current evidence permits another round.
 * This is not a claim or a promise: eligibility is checked again after the reply and before dispatch.
 */
export async function timeoutResumeMayContinue(
  scope: TimeoutResumeScope | undefined, sessionId: string | undefined, userId: string,
  messages: any[], result: RoundResult = { timeout: 'soft' },
): Promise<boolean> {
  if (!scope || !sessionId) return false;
  try {
    const { productionTimeoutResumeStore } = await import('./timeoutResumeGuard');
    const { checkTokenUsage, TURN_ADMISSION } = await import('../tokenUsageService');
    const { decision } = await evaluateTimeoutResumeRound(
      { sessionId, userId, chainId: scope.chainId, rootAtMs: scope.chainStartMs, fence: scope.fence },
      scope.round, result, {
        store: await productionTimeoutResumeStore(), readMessages: async () => messages,
        isEnabled: isTimeoutResumeEnabledForUser,
        creditsAllowed: async (uid) => (await checkTokenUsage(uid, TURN_ADMISSION)).allowed === true,
      }, scope.roundStartMs ?? scope.chainStartMs,
    );
    return decision.action === 'continue';
  } catch { return false; }
}

/**
 * Decide what follows round `round` and, when it continues, schedule round + 1.
 * `roundStartMs` is when that round began (reads before it count as earlier in the chain).
 */
export async function afterTimeoutResumeRound(
  ctx: ChainContext,
  round: number,
  result: RoundResult,
  deps: ChainDeps,
  roundStartMs: number,
): Promise<void> {
  const base: Logged = { event: 'timeout_resume', sessionId: ctx.sessionId, chainId: ctx.chainId, round, timeout: result.timeout };
  try {
    const { state, intentState, progress, decision } = await evaluateTimeoutResumeRound(ctx, round, result, deps, roundStartMs);
    const intent = state.intent;
    const counts: Logged = {
      completed: progress.completed.length,
      remaining: progress.remaining.length,
      completedThisRound: progress.completedInRound(round),
      spendUsd: spendUsd(intent, state.spendMicroUsd),
    };
    if (decision.action === 'stop') {
      // Never write into a chain that is not ours (superseded by a newer user message).
      const stopped = intentState === 'ok'
        && await deps.store.stop(ctx.sessionId, ctx.chainId, decision.reason, deps.now(), ctx.fence).catch(() => false);
      deps.log(JSON.stringify({ ...base, action: 'stop', reason: decision.reason, ...counts }));
      // Ordinary timeouts already have a manual response; a question needs an explicit hand-back.
      if (stopped && (result.errored === true || (result.timeout !== null && decision.reason === 'question_or_approval'))) {
        await announceStop(ctx, decision.reason, deps, round);
      }
      return;
    }
    // The next round is persisted (pending, with its lease) BEFORE anything is scheduled. While
    // draining it is persisted released, and nothing is scheduled here: another instance's
    // reconciler adopts it at once and rebuilds it from settled history.
    const draining = deps.isDraining?.() === true;
    const lease = deps.instanceId ? { owner: draining ? null : deps.instanceId, fence: ctx.fence } : undefined;
    const claimed = await deps.store.claimRound(ctx.sessionId, ctx.chainId, round, deps.now(), lease).catch(() => false);
    if (!claimed) {
      deps.log(JSON.stringify({ ...base, action: 'claim_lost', ...counts }));
      return;
    }
    if (draining && lease) {
      deps.log(JSON.stringify({ ...base, action: 'released_for_drain', nextRound: round + 1, ...counts }));
      return;
    }
    deps.log(JSON.stringify({ ...base, action: 'continue', nextRound: round + 1, nextItem: progress.remaining[0]?.index ?? null, ...counts }));
    const directive = buildHandoffDirective(progress);
    deps.schedule(() => runTimeoutResumeRound(ctx, round + 1, directive, deps));
  } catch (error) {
    deps.log(JSON.stringify({ ...base, action: 'stop', reason: 'error', error: (error as Error)?.name ?? 'Error' }));
    const stopped = await deps.store.stop(ctx.sessionId, ctx.chainId, 'error', deps.now()).catch(() => false);
    if (stopped && (result.timeout !== null || result.errored === true)) await announceStop(ctx, 'error', deps, round);
  }
}

/** A stop before round `round` ran: the previous round already told the user the work continues. */
async function stopChain(ctx: ChainContext, round: number, reason: StopReason, deps: ChainDeps): Promise<void> {
  const stopped = await deps.store.stop(ctx.sessionId, ctx.chainId, reason, deps.now(), ctx.fence).catch(() => false);
  deps.log(JSON.stringify({ event: 'timeout_resume', sessionId: ctx.sessionId, chainId: ctx.chainId, round, action: 'stop', reason }));
  if (stopped) await announceStop(ctx, reason, deps);
}

/** Run one claimed round, then hand its outcome back to the decision step. Never rejects. */
export async function runTimeoutResumeRound(ctx: ChainContext, round: number, directive: string, deps: ChainDeps): Promise<void> {
  const owner = deps.instanceId;
  let fence: number | undefined;
  try {
    // Pre-fire rechecks: the state may have moved while this round waited to start.
    // Stopped (customer pressed Stop) or superseded (a newer message armed a new chain) while this
    // round waited: do nothing — the newer owner of the session state decides.
    const { intent } = await deps.store.read(ctx.sessionId);
    if (!intent || intent.chainId !== ctx.chainId || intent.status !== 'active' || intent.round !== round
      || (owner !== undefined && (intent.owner !== owner || intent.phase !== 'pending' || typeof intent.fence !== 'number'))) {
      deps.log(JSON.stringify({ event: 'timeout_resume', sessionId: ctx.sessionId, chainId: ctx.chainId, round, action: 'skip', reason: 'not_current' }));
      return;
    }
    if (owner !== undefined) {
      fence = intent.fence;
      ctx = { ...ctx, fence };
    }
    const [enabled, credits, messages] = await Promise.all([
      safely(() => deps.isEnabled(ctx.userId), false),
      safely(() => deps.creditsAllowed(ctx.userId), false),
      safely(() => deps.readMessages(ctx.sessionId), null as any[] | null),
    ]);
    if (!enabled) return stopChain(ctx, round, 'disabled', deps);
    if (!credits) return stopChain(ctx, round, 'org_credits', deps);
    if (!messages) return stopChain(ctx, round, 'unknown_state', deps);
    const progress = summarizeChainProgress(messages, intent, ctx.rootAtMs);
    if (progress.userInputSinceRoot) return stopChain(ctx, round, 'user_input', deps);
    // Pending recovery and a queued round use the same evidence; neither may restart a write chain.
    if (!progress.items) {
      if (!progress.originalRequest?.trim()) return stopChain(ctx, round, 'unknown_state', deps);
      if (intent.tainted || progress.hasWriteAttempt) return stopChain(ctx, round, 'unresolved_target', deps);
      if (progress.novelReadsSince(intent.rs ?? ctx.rootAtMs) === 0) return stopChain(ctx, round, 'no_progress', deps);
    }
    // No admission while draining: hand the still-pending round back for another instance.
    if (deps.isDraining?.() === true) {
      if (owner !== undefined) await deps.store.release(ctx.sessionId, ctx.chainId, round, owner, fence!, deps.now()).catch(() => false);
      deps.log(JSON.stringify({ event: 'timeout_resume', sessionId: ctx.sessionId, chainId: ctx.chainId, round, action: 'released_for_drain' }));
      return;
    }
    if (!(await deps.claimLock(ctx.sessionId, ctx.userId))) return stopChain(ctx, round, 'busy', deps);
    if (owner !== undefined && !(await deps.store.startRound(ctx.sessionId, ctx.chainId, round, owner, fence!, deps.now()).catch(() => false))) {
      deps.releaseLock(ctx.sessionId);
      deps.log(JSON.stringify({ event: 'timeout_resume', sessionId: ctx.sessionId, chainId: ctx.chainId, round, action: 'skip', reason: 'lease_lost' }));
      return;
    }
  } catch {
    return stopChain(ctx, round, 'error', deps);
  }

  const turnStartMs = deps.now();
  let result: RoundResult;
  let stopHeartbeat: (() => void) | undefined;
  try {
    stopHeartbeat = owner !== undefined && deps.startHeartbeat
      ? deps.startHeartbeat({ sessionId: ctx.sessionId, chainId: ctx.chainId, owner, fence: fence! }, () => {
        deps.log(JSON.stringify({ event: 'timeout_resume', sessionId: ctx.sessionId, chainId: ctx.chainId, round, action: 'lease_lost' }));
        deps.cancelRound?.(ctx.sessionId);
      })
      : undefined;
    // Only the winner of round two's pending -> running transition announces continuation.
    // Recovery of an already-running round advances to the next round, so cannot repeat it.
    if (owner !== undefined && round === 2 && deps.appendProgress) {
      try {
        await deps.appendProgress('Emma is continuing automatically. No need to reply. Sending a message stops automatic continuation.');
      } catch (error) {
        deps.log(JSON.stringify({ event: 'timeout_resume', sessionId: ctx.sessionId, chainId: ctx.chainId, round, action: 'note_failed', error: (error as Error)?.name ?? 'Error' }));
      }
    }
    result = await deps.runRound({
      directive, turnStartMs, deadlineMs: turnStartMs + deps.roundTimeoutMs, chainId: ctx.chainId, round,
      ...(owner !== undefined ? { fence, owner } : {}),
    });
  } catch {
    result = { timeout: null, errored: true };
  } finally {
    stopHeartbeat?.();
    deps.releaseLock(ctx.sessionId);
  }
  await afterTimeoutResumeRound(ctx, round, result, deps, turnStartMs);
}
