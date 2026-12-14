/**
 * ENG-3394: the session-intent store and the pre-dispatch write-target guard.
 *
 * The store is the additive `timeoutResume` attribute on the existing AW-ChatSessions item. Every
 * mutation is one conditional UpdateItem keyed on the chain id, so a superseded chain (the user sent
 * a new message, which arms a new chain) can never write into the newer one, and two workers can
 * never both claim the same round or the same write target.
 *
 * The guard runs inside executePreparedTools (as the optional `writeTargetGuard` port) for every
 * tool call of a run that belongs to a chain, from the initial turn through every resume:
 *  - write with a resolvable target: refused if it repeats a done target ("already completed"),
 *    stop-and-ask if it repeats a target whose outcome is pending elsewhere or unknown; otherwise
 *    claimed (optimistic version) before dispatch and settled after;
 *  - write with no resolvable target: in the initial turn it runs (today's behaviour) but taints the
 *    chain so it is never resumed; in a resume round it is refused with stop-and-ask;
 *  - read: never refused (a continuation may re-read to verify, e.g. poll a job it started);
 *  - only writes settled in EARLIER rounds are enforced (see the per-tool table in timeoutResume.ts).
 * Any store or taint failure fails closed: the write is refused with stop-and-ask.
 */
import { AsyncLocalStorage } from 'async_hooks';
import { classifyToolErrorClass } from '../../utils/toolErrorClassifier';
import {
  TIMEOUT_RESUME_ATTRIBUTE,
  extractResultId,
  findWriteConflict,
  ledgerIsFull,
  resolveWriteTarget,
  summarizeChainProgress,
  type TimeoutResumeIntent,
  type WriteEntry,
} from './timeoutResume';

export interface TimeoutResumeRead {
  intent?: TimeoutResumeIntent;
  /** session-limit spend counter, micro-USD (absent when session limits are off) */
  spendMicroUsd?: number;
}

export type ClaimWriteResult = 'claimed' | 'conflict' | 'gone';

export interface TimeoutResumeStore {
  read(sessionId: string): Promise<TimeoutResumeRead>;
  /** Start a new chain, replacing any earlier one on the session. */
  arm(sessionId: string, intent: TimeoutResumeIntent): Promise<boolean>;
  /** Single claim of the next round: true for exactly one caller per finished round. */
  claimRound(sessionId: string, chainId: string, fromRound: number, now: number): Promise<boolean>;
  stop(sessionId: string, chainId: string, reason: string, now: number): Promise<void>;
  taint(sessionId: string, chainId: string): Promise<void>;
  /** Claim a write target, conditional on the chain being active and the ledger version unchanged. */
  claimWrite(sessionId: string, chainId: string, key: string, entry: WriteEntry, expectedV: number): Promise<ClaimWriteResult>;
  settleWrite(sessionId: string, chainId: string, key: string, status: 'd' | 'u', id?: string): Promise<void>;
  releaseWrite(sessionId: string, chainId: string, key: string): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// In-memory store (tests; same conditional semantics as the DynamoDB one)

export class InMemoryTimeoutResumeStore implements TimeoutResumeStore {
  private readonly intents = new Map<string, TimeoutResumeIntent>();
  private readonly spend = new Map<string, number>();
  constructor(initial: Record<string, TimeoutResumeIntent> = {}, spend: Record<string, number> = {}) {
    for (const [k, v] of Object.entries(initial)) this.intents.set(k, structuredClone({ writes: {}, ...v }));
    for (const [k, v] of Object.entries(spend)) this.spend.set(k, v);
  }
  /** test helper: live reference */
  peek(sessionId: string): TimeoutResumeIntent | undefined { return this.intents.get(sessionId); }
  clear(sessionId: string): void { this.intents.delete(sessionId); }
  addSpend(sessionId: string, micro: number): void { this.spend.set(sessionId, (this.spend.get(sessionId) || 0) + micro); }
  private live(sessionId: string, chainId: string): TimeoutResumeIntent | undefined {
    const i = this.intents.get(sessionId);
    return i && i.chainId === chainId ? i : undefined;
  }
  async read(sessionId: string) {
    const i = this.intents.get(sessionId);
    return { intent: i ? structuredClone(i) : undefined, spendMicroUsd: this.spend.get(sessionId) };
  }
  async arm(sessionId: string, intent: TimeoutResumeIntent) { this.intents.set(sessionId, structuredClone({ writes: {}, ...intent })); return true; }
  async claimRound(sessionId: string, chainId: string, fromRound: number, now: number) {
    const i = this.live(sessionId, chainId);
    if (!i || i.status !== 'active' || i.round !== fromRound) return false;
    i.round = fromRound + 1; i.updatedAt = now; i.v += 1;
    return true;
  }
  async stop(sessionId: string, chainId: string, reason: string, now: number) {
    const i = this.live(sessionId, chainId);
    if (!i) return;
    i.status = 'stopped'; i.stopReason = reason; i.updatedAt = now;
  }
  async taint(sessionId: string, chainId: string) { const i = this.live(sessionId, chainId); if (i) i.tainted = true; }
  async claimWrite(sessionId: string, chainId: string, key: string, entry: WriteEntry, expectedV: number): Promise<ClaimWriteResult> {
    const i = this.live(sessionId, chainId);
    if (!i || i.status !== 'active') return 'gone';
    if (i.v !== expectedV || i.writes?.[key]) return 'conflict';
    i.writes = { ...(i.writes || {}), [key]: { ...entry } };
    i.v += 1;
    return 'claimed';
  }
  async settleWrite(sessionId: string, chainId: string, key: string, status: 'd' | 'u', id?: string) {
    const w = this.live(sessionId, chainId)?.writes?.[key];
    if (!w) return;
    w.s = status;
    if (id !== undefined) w.id = id;
    this.intents.get(sessionId)!.v += 1;
  }
  async releaseWrite(sessionId: string, chainId: string, key: string) {
    const i = this.live(sessionId, chainId);
    if (i?.writes?.[key]) { delete i.writes[key]; i.v += 1; }
  }
}

// ---------------------------------------------------------------------------------------------
// DynamoDB store

export interface DynamoDeps {
  get(params: Record<string, unknown>): Promise<{ Item?: Record<string, unknown> }>;
  update(params: Record<string, unknown>): Promise<unknown>;
  tableName: string;
}

const isConditionFailed = (e: unknown) =>
  (e as any)?.code === 'ConditionalCheckFailedException' || (e as any)?.name === 'ConditionalCheckFailedException';

const N = { '#tr': TIMEOUT_RESUME_ATTRIBUTE, '#c': 'chainId' } as const;

export function createDynamoTimeoutResumeStore(deps: DynamoDeps): TimeoutResumeStore {
  const update = (params: Record<string, unknown>) => deps.update({ TableName: deps.tableName, ...params });
  /** conditional update that reports a lost condition as false instead of throwing */
  const tryUpdate = async (params: Record<string, unknown>): Promise<boolean> => {
    try {
      await update(params);
      return true;
    } catch (e) {
      if (isConditionFailed(e)) return false;
      throw e;
    }
  };
  return {
    async read(sessionId) {
      const got = await deps.get({
        TableName: deps.tableName,
        Key: { sessionId },
        ConsistentRead: true,
        ProjectionExpression: '#tr, #sp',
        ExpressionAttributeNames: { '#tr': TIMEOUT_RESUME_ATTRIBUTE, '#sp': 'sessionLimitSpendMicroUsd' },
      });
      const item = got.Item || {};
      const intent = item[TIMEOUT_RESUME_ATTRIBUTE] as TimeoutResumeIntent | undefined;
      const spend = item.sessionLimitSpendMicroUsd;
      return { intent: intent && typeof intent === 'object' ? intent : undefined, spendMicroUsd: typeof spend === 'number' ? spend : undefined };
    },
    arm: (sessionId, intent) => tryUpdate({
      Key: { sessionId },
      UpdateExpression: 'SET #tr = :i',
      ConditionExpression: 'attribute_exists(sessionId)',
      ExpressionAttributeNames: { '#tr': TIMEOUT_RESUME_ATTRIBUTE },
      ExpressionAttributeValues: { ':i': { writes: {}, ...intent } },
    }),
    claimRound: (sessionId, chainId, fromRound, now) => tryUpdate({
      Key: { sessionId },
      UpdateExpression: 'SET #tr.#r = :next, #tr.#u = :now, #tr.#v = #tr.#v + :one',
      ConditionExpression: '#tr.#c = :c AND #tr.#st = :active AND #tr.#r = :from',
      ExpressionAttributeNames: { ...N, '#r': 'round', '#u': 'updatedAt', '#v': 'v', '#st': 'status' },
      ExpressionAttributeValues: { ':c': chainId, ':active': 'active', ':from': fromRound, ':next': fromRound + 1, ':now': now, ':one': 1 },
    }),
    async stop(sessionId, chainId, reason, now) {
      await tryUpdate({
        Key: { sessionId },
        UpdateExpression: 'SET #tr.#st = :stopped, #tr.#sr = :reason, #tr.#u = :now',
        ConditionExpression: '#tr.#c = :c',
        ExpressionAttributeNames: { ...N, '#st': 'status', '#sr': 'stopReason', '#u': 'updatedAt' },
        ExpressionAttributeValues: { ':c': chainId, ':stopped': 'stopped', ':reason': reason, ':now': now },
      });
    },
    async taint(sessionId, chainId) {
      await tryUpdate({
        Key: { sessionId },
        UpdateExpression: 'SET #tr.#t = :true',
        ConditionExpression: '#tr.#c = :c',
        ExpressionAttributeNames: { ...N, '#t': 'tainted' },
        ExpressionAttributeValues: { ':c': chainId, ':true': true },
      });
    },
    async claimWrite(sessionId, chainId, key, entry, expectedV) {
      try {
        await update({
          Key: { sessionId },
          UpdateExpression: 'SET #tr.#w.#k = :e, #tr.#v = :nextV',
          ConditionExpression: '#tr.#c = :c AND #tr.#st = :active AND #tr.#v = :v AND attribute_not_exists(#tr.#w.#k)',
          ExpressionAttributeNames: { ...N, '#w': 'writes', '#k': key, '#v': 'v', '#st': 'status' },
          ExpressionAttributeValues: { ':c': chainId, ':active': 'active', ':v': expectedV, ':nextV': expectedV + 1, ':e': entry },
        });
        return 'claimed';
      } catch (e) {
        if (!isConditionFailed(e)) throw e;
        // Tell a moved version (retry) apart from a chain that is gone (never retry).
        const now = await this.read(sessionId);
        return now.intent?.chainId === chainId && now.intent.status === 'active' ? 'conflict' : 'gone';
      }
    },
    async settleWrite(sessionId, chainId, key, status, id) {
      await tryUpdate({
        Key: { sessionId },
        UpdateExpression: `SET #tr.#w.#k.#s = :s, #tr.#v = #tr.#v + :one${id !== undefined ? ', #tr.#w.#k.#id = :id' : ''}`,
        ConditionExpression: '#tr.#c = :c AND attribute_exists(#tr.#w.#k)',
        ExpressionAttributeNames: { ...N, '#w': 'writes', '#k': key, '#s': 's', '#v': 'v', ...(id !== undefined ? { '#id': 'id' } : {}) },
        ExpressionAttributeValues: { ':c': chainId, ':s': status, ':one': 1, ...(id !== undefined ? { ':id': id } : {}) },
      });
    },
    async releaseWrite(sessionId, chainId, key) {
      await tryUpdate({
        Key: { sessionId },
        UpdateExpression: 'REMOVE #tr.#w.#k SET #tr.#v = #tr.#v + :one',
        ConditionExpression: '#tr.#c = :c',
        ExpressionAttributeNames: { ...N, '#w': 'writes', '#k': key, '#v': 'v' },
        ExpressionAttributeValues: { ':c': chainId, ':one': 1 },
      });
    },
  };
}

/** Production wiring: the chat-sessions table through the shared DocumentClient. */
export async function productionTimeoutResumeStore(): Promise<TimeoutResumeStore> {
  const { dynamodb, CHAT_SESSIONS_TABLE_NAME } = await import('../chatbotService');
  return createDynamoTimeoutResumeStore({
    get: (p) => dynamodb.get(p as any).promise() as any,
    update: (p) => dynamodb.update(p as any).promise(),
    tableName: CHAT_SESSIONS_TABLE_NAME,
  });
}

// ---------------------------------------------------------------------------------------------
// The guard port

export interface TimeoutResumeScope {
  chainId: string;
  round: number;
  /** epoch ms the chain's root turn started */
  chainStartMs: number;
  /** epoch ms this round started (reads persisted before it are "earlier in the chain") */
  roundStartMs?: number;
}

/**
 * The scope travels as plain data across the worker fork (GenerateMarketingResponseParams.timeoutResume)
 * and is ambient inside each process — the same pattern as RunFunding — so no positional parameter is
 * added to generateMarketingResponse and every caller that does not opt in is unchanged.
 */
const scopeStore = new AsyncLocalStorage<TimeoutResumeScope>();

export function runInTimeoutResumeScope<T>(scope: TimeoutResumeScope | undefined, fn: () => T): T {
  return scope ? scopeStore.run(scope, fn) : fn();
}

export function currentTimeoutResumeScope(): TimeoutResumeScope | undefined {
  return scopeStore.getStore();
}

export type GuardTicket =
  | { kind: 'read' }
  | { kind: 'write'; key: string };

export type GuardAdmission =
  | { allow: true; ticket?: GuardTicket }
  | { allow: false; message: string; deniedBy: string };

export interface WriteTargetGuard {
  admit(tool: string, args: any): Promise<GuardAdmission>;
  settle(ticket: GuardTicket, outcome: { status: 'success' | 'error' | 'deferred'; result?: unknown; error?: unknown }): Promise<void>;
}

/** Error classes after which a write is known NOT to have been applied, so it may run again. */
const CLEAN_FAILURE_CLASSES = new Set([
  'invalid_args', 'auth', 'rate_limit', 'quota_exceeded', 'payment_required', 'not_found', 'policy_blocked',
  'tool_unavailable', 'upstream_rejected', 'missing_brand_logo',
]);

const ASK_MESSAGE = (tool: string, why: string) =>
  `Tool "${tool}" was not run: ${why} Do not retry it and do not guess. Stop here and ask the user how to proceed with this item.`;

export function createTimeoutResumeGuard(input: {
  store: TimeoutResumeStore;
  sessionId: string;
  scope: TimeoutResumeScope;
  /** the run's session history (already persisted messages) */
  history: any[];
  log?: (line: string) => void;
}): WriteTargetGuard {
  const { store, sessionId, scope } = input;
  const resumeRound = scope.round > 1;
  const log = input.log ?? ((line: string) => console.log(line));
  let tainted = false;
  let claimSeq = 0;
  // The request's enumerated items: a create must name exactly one of them.
  const items = summarizeChainProgress(input.history, undefined, scope.chainStartMs).items;

  /** True only once the chain is durably marked as not resumable. */
  const markTainted = async (reason: string, tool: string): Promise<boolean> => {
    if (!tainted) log(JSON.stringify({ event: 'timeout_resume_guard', sessionId, chainId: scope.chainId, round: scope.round, action: 'taint', reason, tool }));
    try {
      await store.taint(sessionId, scope.chainId);
      tainted = true;
      return true;
    } catch {
      return false;
    }
  };
  const refuse = (tool: string, why: string): GuardAdmission =>
    ({ allow: false, deniedBy: 'timeout_resume_unresolved_target', message: ASK_MESSAGE(tool, why) });
  /**
   * Cannot establish the target safely: the initial turn proceeds as today once the chain is tainted
   * (so it never resumes); a resume round stops and asks. If the taint itself fails, refuse (fail closed).
   */
  const unknown = async (tool: string, reason: string, why: string): Promise<GuardAdmission> => {
    const taintedNow = await markTainted(reason, tool);
    return resumeRound || !taintedNow ? refuse(tool, why) : { allow: true };
  };
  /** The ledger could not be read or written: never run a write we cannot account for. */
  const storeFailed = async (tool: string, reason: string, why: string): Promise<GuardAdmission> => {
    await markTainted(reason, tool);
    return refuse(tool, why);
  };

  return {
    async admit(tool, args) {
      const target = resolveWriteTarget(tool, args, items);
      if (target.kind === 'exempt') return { allow: true };
      // Reads are never refused: a continuation may legitimately re-read to verify a change.
      if (target.kind === 'read') return { allow: true, ticket: { kind: 'read' } };
      if (target.kind === 'unresolved') {
        return unknown(tool, `unresolved_target:${target.reason}`, target.reason === 'ambiguous'
          ? 'it could not be matched to exactly one item of the request, so it cannot be checked against work already done.'
          : 'its target (what it would create, change or send to) could not be identified, so it cannot be checked against work already done in this request.');
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        let intent: TimeoutResumeIntent | undefined;
        try {
          intent = (await store.read(sessionId)).intent;
        } catch {
          return storeFailed(tool, 'store_read_failed', 'the record of work already done in this request could not be read.');
        }
        if (!intent || intent.chainId !== scope.chainId || intent.status !== 'active') {
          return unknown(tool, 'chain_gone', 'this automatic continuation is no longer current.');
        }
        // Only earlier rounds are enforced: this round's own writes are not repeats of finished work.
        const conflict = findWriteConflict(target, intent.writes, { beforeRound: scope.round, items });
        if (conflict?.entry.s === 'd') {
          return {
            allow: false,
            deniedBy: 'timeout_resume_repeat_target',
            message: `Tool "${tool}" was not run: this target was already completed earlier in this request${conflict.entry.id ? ` (id ${conflict.entry.id})` : ''}. Do not repeat it; continue with the next remaining item, or stop and ask the user if they really want it done again.`,
          };
        }
        if (conflict) {
          await markTainted('unresolved_outcome', tool);
          return refuse(tool, 'an earlier attempt at this same target is still in progress or its outcome is unknown, so running it again could duplicate it.');
        }
        if (ledgerIsFull(intent.writes)) return unknown(tool, 'ledger_full', 'this request has too many writes to track safely.');
        // Each claim gets its own ledger slot, so a round may write one target more than once.
        const key = `${target.key}.${scope.round}.${claimSeq++}`;
        const entry: WriteEntry = { s: 'p', t: tool, k: target.kind, e: target.entities, r: scope.round, f: target.family, ...(target.item !== undefined ? { i: target.item } : {}) };
        let claimed: ClaimWriteResult;
        try {
          claimed = await store.claimWrite(sessionId, scope.chainId, key, entry, intent.v);
        } catch {
          return storeFailed(tool, 'store_write_failed', 'the record of work already done in this request could not be updated.');
        }
        if (claimed === 'claimed') return { allow: true, ticket: { kind: 'write', key } };
        if (claimed === 'gone') return unknown(tool, 'chain_gone', 'this automatic continuation is no longer current.');
        // 'conflict': another write moved the ledger; re-read and re-check.
      }
      return unknown(tool, 'claim_contended', 'the record of work already done in this request kept changing.');
    },

    async settle(ticket, outcome) {
      if (ticket.kind !== 'write') return;
      try {
        if (outcome.status === 'success') {
          await store.settleWrite(sessionId, scope.chainId, ticket.key, 'd', extractResultId(outcome.result));
        } else if (outcome.status === 'deferred') {
          await store.releaseWrite(sessionId, scope.chainId, ticket.key);
        } else if (CLEAN_FAILURE_CLASSES.has(classifyToolErrorClass(outcome.error))) {
          await store.releaseWrite(sessionId, scope.chainId, ticket.key);
        } else {
          await store.settleWrite(sessionId, scope.chainId, ticket.key, 'u');
        }
      } catch {
        // Leaves the claim pending: any later attempt at this target stops and asks. Fail safe.
        log(JSON.stringify({ event: 'timeout_resume_guard', sessionId, chainId: scope.chainId, round: scope.round, action: 'settle_failed' }));
      }
    },
  };
}
