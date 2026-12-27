/**
 * ENG-3394: deploy recovery for portal timeout-resume chains.
 *
 * The ENG-324 lease pattern, on the chain's own `timeoutResume` attribute (no table, no index):
 *  - the instance running (or about to run) a round owns it: `owner`, heartbeat `hb`, `fence`;
 *  - a round is persisted `pending` BEFORE it is scheduled, and `running` once it starts;
 *  - graceful drain admits no new round and persists a claimed round released (no owner);
 *  - every instance reconciles at boot and periodically: a released round, or one whose owner's
 *    heartbeat went stale, is adopted by exactly one instance (conditional on the fence it saw,
 *    which adoption bumps, so the old owner's writes, round claims and stops are refused);
 *  - the adopted round is rebuilt from settled history and the write ledger, never from anything
 *    the dead process held in memory. A write still in flight when the owner died cannot be known
 *    to have happened or not: the chain stops with a visible warning and nothing is replayed.
 *
 * Every recovered round passes the same checks as any round (Stop, new user input, org flag,
 * credits) and runs with no approvals or answers attached: a recovered round can only ask.
 */
import { randomUUID } from 'crypto';
import {
  TIMEOUT_RESUME_LIVE_MS,
  buildHandoffDirective,
  isTimeoutResumeIntentLive,
  summarizeChainProgress,
  type StopReason,
  type TimeoutResumeIntent,
} from './timeoutResume';
import { afterTimeoutResumeRound, runTimeoutResumeRound, type ChainContext, type ChainDeps } from './timeoutResumeChain';
import type { TimeoutResumeStore } from './timeoutResumeGuard';

/** Per-process lease identity (a restarted process is a new owner). */
export const TIMEOUT_RESUME_INSTANCE_ID: string = randomUUID();
/** Same cadence as the ENG-324 scheduled-run lease. */
export const TIMEOUT_RESUME_HEARTBEAT_MS = 60 * 1000;
export const TIMEOUT_RESUME_LEASE_STALE_MS = 5 * 60 * 1000;

export const TIMEOUT_RESUME_INTERRUPTED_MESSAGE =
  'This request was interrupted by a server restart while an action was still in progress. '
  + "I couldn't confirm whether that action finished, so I stopped here and did not repeat it. "
  + 'Please check the result, then tell me how you would like to continue.';
export const TIMEOUT_RESUME_ABANDONED_MESSAGE =
  'This request was interrupted by a server restart and could not be continued automatically. '
  + 'Nothing was repeated. Tell me how you would like to continue.';

type Interval = { unref?: () => void };

/**
 * Keep a round's lease alive. `onLost` fires once, when the store says the lease is no longer this
 * owner's (adopted elsewhere, superseded, or stopped). A store error is not a loss: the next tick
 * retries, and if the outage outlasts the stale window the adopter's fence still blocks our writes.
 */
export function startLeaseHeartbeat(input: {
  store: TimeoutResumeStore;
  sessionId: string;
  chainId: string;
  owner: string;
  fence: number;
  now: () => number;
  onLost: () => void;
  intervalMs?: number;
  setInterval?: (fn: () => void, ms: number) => Interval;
  clearInterval?: (t: Interval) => void;
}): () => void {
  const set = input.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const clear = input.clearInterval ?? ((t) => clearInterval(t as any));
  let lost = false;
  let busy = false;
  const timer = set(() => {
    if (lost || busy) return;
    busy = true;
    input.store.heartbeat(input.sessionId, input.chainId, input.owner, input.fence, input.now())
      .then((ok) => {
        if (!ok && !lost) {
          lost = true;
          input.onLost();
        }
      }, () => undefined)
      .finally(() => { busy = false; });
  }, input.intervalMs ?? TIMEOUT_RESUME_HEARTBEAT_MS);
  timer.unref?.();
  return () => clear(timer);
}

export interface RecoveryDeps {
  store: TimeoutResumeStore;
  instanceId: string;
  isDraining(): boolean;
  /** false = the feature is off for everyone (empty owner allowlist): no listing, no reads, no adoption */
  enabled?(): boolean;
  now(): number;
  staleMs?: number;
  /** the chain deps a recovered round runs with (this instance's lock, generation call, drain flag) */
  depsFor(ctx: ChainContext, run: NonNullable<TimeoutResumeIntent['run']>): ChainDeps;
  /** a visible assistant message in the session */
  appendWarning(sessionId: string, userId: string | undefined, text: string): Promise<void>;
  log(line: string): void;
}

/**
 * Sweep sessions with an active chain and adopt every orphaned round. Safe on every instance at
 * once: each adoption is a single conditional claim. Never rejects. `sessionIds` = skip listing.
 */
export async function reconcileTimeoutResumeChains(
  deps: RecoveryDeps,
  sessionIds?: string[],
): Promise<{ scanned: number; adopted: number }> {
  if (deps.isDraining()) return { scanned: 0, adopted: 0 };
  if (deps.enabled && !deps.enabled()) return { scanned: 0, adopted: 0 };
  const staleMs = deps.staleMs ?? TIMEOUT_RESUME_LEASE_STALE_MS;
  let ids: string[];
  try {
    ids = sessionIds ?? await deps.store.listActive(deps.now() - TIMEOUT_RESUME_LIVE_MS - staleMs);
  } catch (error) {
    deps.log(JSON.stringify({ event: 'timeout_resume_recovery', action: 'list_failed', error: (error as Error)?.name ?? 'Error' }));
    return { scanned: 0, adopted: 0 };
  }
  let adopted = 0;
  for (const sessionId of ids) {
    if (deps.isDraining()) break;
    try {
      if (await recoverOne(deps, sessionId, staleMs)) adopted++;
    } catch (error) {
      deps.log(JSON.stringify({ event: 'timeout_resume_recovery', sessionId, action: 'recover_failed', error: (error as Error)?.name ?? 'Error' }));
    }
  }
  return { scanned: ids.length, adopted };
}

async function recoverOne(deps: RecoveryDeps, sessionId: string, staleMs: number): Promise<boolean> {
  const now = deps.now();
  const { intent } = await deps.store.read(sessionId);
  // Only lease-era chains (they carry a phase); a user Stop or a finished chain is not active.
  if (!intent || intent.status !== 'active' || !intent.phase) return false;
  if (intent.owner === deps.instanceId) return false; // ours, alive in this process
  if (intent.owner !== undefined && typeof intent.hb === 'number' && now - intent.hb <= staleMs) return false; // owner alive

  const { chainId } = intent;
  if (!(await deps.store.adopt(sessionId, chainId, intent.fence, deps.instanceId, now))) return false;
  const fence = (intent.fence ?? 0) + 1;
  const base = { event: 'timeout_resume_recovery', sessionId, chainId, fence };

  // Re-read AFTER adoption: from here the old owner is fenced, so this ledger is final for it.
  const after = (await deps.store.read(sessionId)).intent;
  if (!after || after.chainId !== chainId || after.owner !== deps.instanceId || after.fence !== fence) {
    deps.log(JSON.stringify({ ...base, action: 'adopt_lost' }));
    return false;
  }
  deps.log(JSON.stringify({ ...base, action: 'adopt', round: after.round, phase: after.phase, deadOwner: intent.owner ? 'stale' : 'released' }));

  const stop = async (reason: StopReason, warning?: string): Promise<boolean> => {
    const stopped = await deps.store.stop(sessionId, chainId, reason, deps.now(), fence);
    if (warning && stopped) {
      await deps.appendWarning(sessionId, after.run?.userId, warning)
        .catch(() => deps.log(JSON.stringify({ ...base, action: 'warning_failed', reason })));
    }
    deps.log(JSON.stringify({ ...base, action: 'stop', reason, round: after.round }));
    return true;
  };

  if (Object.values(after.writes || {}).some((w) => w.s === 'p')) return stop('inflight_unknown', TIMEOUT_RESUME_INTERRUPTED_MESSAGE);
  if (!isTimeoutResumeIntentLive(after, now)) return stop('expired', TIMEOUT_RESUME_ABANDONED_MESSAGE);
  if (!after.run?.userId || !after.run.model) return stop('unknown_state', TIMEOUT_RESUME_ABANDONED_MESSAGE);

  const ctx: ChainContext = { sessionId, userId: after.run.userId, chainId, rootAtMs: after.rootAt, fence };
  const chainDeps = deps.depsFor(ctx, after.run);
  if (after.phase === 'running') {
    // The round died mid-run with every write settled: it ended like a hard timeout. The normal
    // decision step re-checks Stop, user input, flag, credits, progress and the fuse, and claims
    // the next round under this instance's lease.
    // A tainted writer died without delivering a normal timeout reply. Warn instead of silently stopping.
    await afterTimeoutResumeRound(ctx, after.round, { timeout: 'hard', errored: after.tainted === true }, chainDeps, after.rs ?? after.rootAt);
    return true;
  }
  const messages = await chainDeps.readMessages(sessionId);
  const progress = summarizeChainProgress(messages, after, after.rootAt);
  if (progress.items && progress.remaining.length === 0) return stop('done');
  const directive = buildHandoffDirective(progress);
  chainDeps.schedule(() => runTimeoutResumeRound(ctx, after.round, directive, chainDeps));
  return true;
}
