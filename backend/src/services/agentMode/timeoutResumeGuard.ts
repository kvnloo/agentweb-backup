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
 *  - no-list request: every write taints eligibility atomically, but the current round may finish;
 *  - list request, write with a resolvable target: refused if it repeats a done target ("already completed"),
 *    stop-and-ask if it repeats a target whose outcome is pending elsewhere or unknown; otherwise
 *    claimed (optimistic version) before dispatch and settled after;
 *  - list request, write with no resolvable target: in the initial turn it runs (today's behaviour) but taints the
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

export type ClaimWriteResult = 'claimed' | 'conflict' | 'gone' | 'fenced';

/** Ownership of a round: `owner: null` persists it released (adoptable at once by any instance). */
export interface RoundLease { owner: string | null; fence?: number }
/** The fence a write is made under; a write from a superseded owner is refused. */
export interface WriteLease { owner?: string; fence?: number }

export interface TimeoutResumeStore {
  read(sessionId: string): Promise<TimeoutResumeRead>;
  /** Start a new chain, replacing any earlier one on the session. */
  arm(sessionId: string, intent: TimeoutResumeIntent): Promise<boolean>;
  /**
   * Single claim of the next round: true for exactly one caller per finished round. Persists the
   * round as `pending` (with its lease, when given) BEFORE the caller schedules anything, so a death
   * between here and the round starting leaves a durable round another instance can pick up.
   */
  claimRound(sessionId: string, chainId: string, fromRound: number, now: number, lease?: RoundLease): Promise<boolean>;
  /**
   * Active -> stopped. True only for the one caller that made the transition (a stopped or
   * superseded chain is left as it is). `fence` given = only while that fence still holds.
   */
  stop(sessionId: string, chainId: string, reason: string, now: number, fence?: number): Promise<boolean>;
  /** Record round 1's settlement regardless of status; never touch a later chain/round. */
  settleRound1(sessionId: string, chainId: string): Promise<boolean>;
  /** A supplied lease (even empty) requires an active chain; a lost condition rejects. */
  taint(sessionId: string, chainId: string, lease?: WriteLease): Promise<void>;
  /** Claim a write target, conditional on the chain being active, the ledger version unchanged and (when given) the lease. */
  claimWrite(sessionId: string, chainId: string, key: string, entry: WriteEntry, expectedV: number, lease?: WriteLease): Promise<ClaimWriteResult>;
  settleWrite(sessionId: string, chainId: string, key: string, status: 'd' | 'u', id?: string): Promise<void>;
  releaseWrite(sessionId: string, chainId: string, key: string): Promise<void>;
  // Deploy recovery (the ENG-324 lease, on this same attribute).
  /** pending -> running, by the round's owner under its fence */
  startRound(sessionId: string, chainId: string, round: number, owner: string, fence: number, now: number): Promise<boolean>;
  /** refresh the owner's heartbeat; false = the lease is no longer ours (adopted, superseded or stopped) */
  heartbeat(sessionId: string, chainId: string, owner: string, fence: number, now: number): Promise<boolean>;
  /** give a pending round back (draining): any instance may adopt it at once */
  release(sessionId: string, chainId: string, round: number, owner: string, fence: number, now: number): Promise<boolean>;
  /** single-winner takeover of an orphaned round, conditional on the fence observed; bumps the fence */
  adopt(sessionId: string, chainId: string, observedFence: number | undefined, owner: string, now: number): Promise<boolean>;
  /** sessions with an active chain whose session changed since `sinceMs` */
  listActive(sinceMs: number): Promise<string[]>;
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
  async claimRound(sessionId: string, chainId: string, fromRound: number, now: number, lease?: RoundLease) {
    const i = this.live(sessionId, chainId);
    if (!i || i.status !== 'active' || i.round !== fromRound) return false;
    if (lease?.fence !== undefined && i.fence !== lease.fence) return false;
    i.round = fromRound + 1; i.updatedAt = now; i.v += 1; i.phase = 'pending';
    if (lease) {
      i.hb = now;
      if (lease.owner === null) delete i.owner; else i.owner = lease.owner;
    }
    return true;
  }
  async stop(sessionId: string, chainId: string, reason: string, now: number, fence?: number) {
    const i = this.live(sessionId, chainId);
    if (!i || i.status !== 'active' || (fence !== undefined && i.fence !== fence)) return false;
    i.status = 'stopped'; i.stopReason = reason; i.updatedAt = now;
    return true;
  }
  async settleRound1(sessionId: string, chainId: string) {
    const i = this.live(sessionId, chainId);
    if (!i || i.round !== 1) return false;
    i.round1Finished = true;
    if (i.status === 'stopped' && i.phase === 'running') delete i.phase;
    return true;
  }
  private leased(sessionId: string, chainId: string, owner: string, fence: number) {
    const i = this.live(sessionId, chainId);
    return i && i.status === 'active' && i.owner === owner && i.fence === fence ? i : undefined;
  }
  async startRound(sessionId: string, chainId: string, round: number, owner: string, fence: number, now: number) {
    const i = this.leased(sessionId, chainId, owner, fence);
    if (!i || i.round !== round || i.phase !== 'pending') return false;
    i.phase = 'running'; i.hb = now; i.rs = now; i.updatedAt = now;
    return true;
  }
  async heartbeat(sessionId: string, chainId: string, owner: string, fence: number, now: number) {
    const i = this.leased(sessionId, chainId, owner, fence);
    if (!i) return false;
    i.hb = now;
    return true;
  }
  async release(sessionId: string, chainId: string, round: number, owner: string, fence: number, _now: number) {
    const i = this.leased(sessionId, chainId, owner, fence);
    if (!i || i.round !== round || i.phase !== 'pending') return false;
    delete i.owner;
    return true;
  }
  async adopt(sessionId: string, chainId: string, observedFence: number | undefined, owner: string, now: number) {
    const i = this.live(sessionId, chainId);
    if (!i || i.status !== 'active' || i.fence !== observedFence) return false;
    i.owner = owner; i.fence = (observedFence ?? 0) + 1; i.hb = now;
    return true;
  }
  async listActive(_sinceMs: number) {
    return [...this.intents.entries()].filter(([, i]) => i.status === 'active').map(([k]) => k);
  }
  async taint(sessionId: string, chainId: string, lease?: WriteLease) {
    const i = this.live(sessionId, chainId);
    if (lease && (!i || i.status !== 'active' || isFenced(i, lease))) throw new Error('Timeout resume taint lost ownership');
    if (i) i.tainted = true;
  }
  async claimWrite(sessionId: string, chainId: string, key: string, entry: WriteEntry, expectedV: number, lease?: WriteLease): Promise<ClaimWriteResult> {
    const i = this.live(sessionId, chainId);
    if (!i || i.status !== 'active') return 'gone';
    if (isFenced(i, lease)) return 'fenced';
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
  /** the existing AdminUpdatedAtIndex query; absent = recovery has nothing to list */
  query?(params: Record<string, unknown>): Promise<{ Items?: Array<Record<string, unknown>>; LastEvaluatedKey?: unknown }>;
  tableName: string;
}

/** Whether a write lease no longer matches the chain's current owner/fence. */
export function isFenced(intent: Pick<TimeoutResumeIntent, 'fence' | 'owner'> | undefined, lease: WriteLease | undefined): boolean {
  if (!lease || lease.fence === undefined) return false;
  return intent?.fence !== lease.fence || (lease.owner !== undefined && intent?.owner !== lease.owner);
}

const LIST_MAX_PAGES = 20;

const isConditionFailed = (e: unknown) =>
  (e as any)?.code === 'ConditionalCheckFailedException' || (e as any)?.name === 'ConditionalCheckFailedException';

const N = { '#tr': TIMEOUT_RESUME_ATTRIBUTE, '#c': 'chainId' } as const;
const LEASE_N = { ...N, '#st': 'status', '#o': 'owner', '#f': 'fence' } as const;
const LEASED = '#tr.#c = :c AND #tr.#st = :active AND #tr.#o = :o AND #tr.#f = :f';
const leaseValues = (chainId: string, owner: string, fence: number) => ({ ':c': chainId, ':active': 'active', ':o': owner, ':f': fence });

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
    claimRound: (sessionId, chainId, fromRound, now, lease) => {
      const fenced = lease?.fence !== undefined;
      const owned = !!lease && lease.owner !== null;
      return tryUpdate({
        Key: { sessionId },
        UpdateExpression: 'SET #tr.#r = :next, #tr.#u = :now, #tr.#v = #tr.#v + :one, #tr.#ph = :pending'
          + (lease ? ', #tr.#hb = :now' : '')
          + (owned ? ', #tr.#o = :o' : '')
          + (lease && !owned ? ' REMOVE #tr.#o' : ''),
        ConditionExpression: '#tr.#c = :c AND #tr.#st = :active AND #tr.#r = :from' + (fenced ? ' AND #tr.#f = :f' : ''),
        ExpressionAttributeNames: {
          ...N, '#r': 'round', '#u': 'updatedAt', '#v': 'v', '#st': 'status', '#ph': 'phase',
          ...(lease ? { '#hb': 'hb', '#o': 'owner' } : {}), ...(fenced ? { '#f': 'fence' } : {}),
        },
        ExpressionAttributeValues: {
          ':c': chainId, ':active': 'active', ':from': fromRound, ':next': fromRound + 1, ':now': now, ':one': 1, ':pending': 'pending',
          ...(owned ? { ':o': lease!.owner } : {}), ...(fenced ? { ':f': lease!.fence } : {}),
        },
      });
    },
    stop: (sessionId, chainId, reason, now, fence) => tryUpdate({
      Key: { sessionId },
      UpdateExpression: 'SET #tr.#st = :stopped, #tr.#sr = :reason, #tr.#u = :now',
      ConditionExpression: '#tr.#c = :c AND #tr.#st = :active' + (fence !== undefined ? ' AND #tr.#f = :f' : ''),
      ExpressionAttributeNames: { ...N, '#st': 'status', '#sr': 'stopReason', '#u': 'updatedAt', ...(fence !== undefined ? { '#f': 'fence' } : {}) },
      ExpressionAttributeValues: {
        ':c': chainId, ':active': 'active', ':stopped': 'stopped', ':reason': reason, ':now': now, ...(fence !== undefined ? { ':f': fence } : {}),
      },
    }),
    async settleRound1(sessionId, chainId) {
      const finished = await tryUpdate({
        Key: { sessionId },
        UpdateExpression: 'SET #tr.#finished = :true',
        ConditionExpression: '#tr.#c = :c AND #tr.#r = :one',
        ExpressionAttributeNames: { ...N, '#r': 'round', '#finished': 'round1Finished' },
        ExpressionAttributeValues: { ':c': chainId, ':one': 1, ':true': true },
      });
      // Keep active phase for recovery; preserve stopped-round cleanup when still current.
      if (finished) await tryUpdate({
        Key: { sessionId },
        UpdateExpression: 'REMOVE #tr.#ph',
        ConditionExpression: '#tr.#c = :c AND #tr.#r = :one AND #tr.#ph = :running AND #tr.#st = :stopped',
        ExpressionAttributeNames: { ...N, '#r': 'round', '#ph': 'phase', '#st': 'status' },
        ExpressionAttributeValues: { ':c': chainId, ':one': 1, ':running': 'running', ':stopped': 'stopped' },
      });
      return finished;
    },
    startRound: (sessionId, chainId, round, owner, fence, now) => tryUpdate({
      Key: { sessionId },
      UpdateExpression: 'SET #tr.#ph = :running, #tr.#hb = :now, #tr.#rs = :now, #tr.#u = :now',
      ConditionExpression: `${LEASED} AND #tr.#r = :r AND #tr.#ph = :pending`,
      ExpressionAttributeNames: { ...LEASE_N, '#ph': 'phase', '#hb': 'hb', '#rs': 'rs', '#u': 'updatedAt', '#r': 'round' },
      ExpressionAttributeValues: { ...leaseValues(chainId, owner, fence), ':r': round, ':pending': 'pending', ':running': 'running', ':now': now },
    }),
    heartbeat: (sessionId, chainId, owner, fence, now) => tryUpdate({
      Key: { sessionId },
      UpdateExpression: 'SET #tr.#hb = :now',
      ConditionExpression: LEASED,
      ExpressionAttributeNames: { ...LEASE_N, '#hb': 'hb' },
      ExpressionAttributeValues: { ...leaseValues(chainId, owner, fence), ':now': now },
    }),
    release: (sessionId, chainId, round, owner, fence) => tryUpdate({
      Key: { sessionId },
      UpdateExpression: 'REMOVE #tr.#o',
      ConditionExpression: `${LEASED} AND #tr.#r = :r AND #tr.#ph = :pending`,
      ExpressionAttributeNames: { ...LEASE_N, '#ph': 'phase', '#r': 'round' },
      ExpressionAttributeValues: { ...leaseValues(chainId, owner, fence), ':r': round, ':pending': 'pending' },
    }),
    adopt: (sessionId, chainId, observedFence, owner, now) => tryUpdate({
      Key: { sessionId },
      UpdateExpression: 'SET #tr.#o = :o, #tr.#f = :nf, #tr.#hb = :now',
      ConditionExpression: '#tr.#c = :c AND #tr.#st = :active AND '
        + (observedFence === undefined ? 'attribute_not_exists(#tr.#f)' : '#tr.#f = :f'),
      ExpressionAttributeNames: { ...N, '#st': 'status', '#o': 'owner', '#f': 'fence', '#hb': 'hb' },
      ExpressionAttributeValues: {
        ':c': chainId, ':active': 'active', ':o': owner, ':nf': (observedFence ?? 0) + 1, ':now': now,
        ...(observedFence === undefined ? {} : { ':f': observedFence }),
      },
    }),
    async listActive(sinceMs) {
      if (!deps.query) return [];
      const ids: string[] = [];
      let start: unknown;
      for (let page = 0; page < LIST_MAX_PAGES; page++) {
        const out = await deps.query({
          TableName: deps.tableName,
          IndexName: 'AdminUpdatedAtIndex',
          KeyConditionExpression: 'adminListPartition = :p AND updatedAt >= :since',
          FilterExpression: '#tr.#st = :active',
          ProjectionExpression: 'sessionId',
          ExpressionAttributeNames: { '#tr': TIMEOUT_RESUME_ATTRIBUTE, '#st': 'status' },
          ExpressionAttributeValues: { ':p': 'all', ':since': new Date(sinceMs).toISOString(), ':active': 'active' },
          ...(start ? { ExclusiveStartKey: start } : {}),
        });
        for (const item of out.Items || []) if (typeof item.sessionId === 'string') ids.push(item.sessionId);
        start = out.LastEvaluatedKey;
        if (!start) break;
      }
      return ids;
    },
    async taint(sessionId, chainId, lease) {
      const fenced = lease?.fence !== undefined;
      const owned = fenced && lease!.owner !== undefined;
      const updated = await tryUpdate({
        Key: { sessionId },
        UpdateExpression: 'SET #tr.#t = :true',
        ConditionExpression: '#tr.#c = :c' + (lease ? ' AND #tr.#st = :active' : '')
          + (fenced ? ' AND #tr.#f = :f' : '') + (owned ? ' AND #tr.#o = :o' : ''),
        ExpressionAttributeNames: { ...N, '#t': 'tainted', ...(lease ? { '#st': 'status' } : {}), ...(fenced ? { '#f': 'fence' } : {}), ...(owned ? { '#o': 'owner' } : {}) },
        ExpressionAttributeValues: { ':c': chainId, ':true': true, ...(lease ? { ':active': 'active' } : {}), ...(fenced ? { ':f': lease!.fence } : {}), ...(owned ? { ':o': lease!.owner } : {}) },
      });
      if (lease && !updated) throw new Error('Timeout resume taint lost ownership');
    },
    async claimWrite(sessionId, chainId, key, entry, expectedV, lease) {
      const fenced = lease?.fence !== undefined;
      const owned = fenced && lease!.owner !== undefined;
      try {
        await update({
          Key: { sessionId },
          UpdateExpression: 'SET #tr.#w.#k = :e, #tr.#v = :nextV',
          ConditionExpression: '#tr.#c = :c AND #tr.#st = :active AND #tr.#v = :v AND attribute_not_exists(#tr.#w.#k)'
            + (fenced ? ' AND #tr.#f = :f' : '') + (owned ? ' AND #tr.#o = :o' : ''),
          ExpressionAttributeNames: {
            ...N, '#w': 'writes', '#k': key, '#v': 'v', '#st': 'status', ...(fenced ? { '#f': 'fence' } : {}), ...(owned ? { '#o': 'owner' } : {}),
          },
          ExpressionAttributeValues: {
            ':c': chainId, ':active': 'active', ':v': expectedV, ':nextV': expectedV + 1, ':e': entry,
            ...(fenced ? { ':f': lease!.fence } : {}), ...(owned ? { ':o': lease!.owner } : {}),
          },
        });
        return 'claimed';
      } catch (e) {
        if (!isConditionFailed(e)) throw e;
        // Tell a moved version (retry) apart from a chain that is gone or a lease that moved (never retry).
        const now = await this.read(sessionId);
        if (now.intent?.chainId !== chainId || now.intent.status !== 'active') return 'gone';
        return isFenced(now.intent, lease) ? 'fenced' : 'conflict';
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
    query: (p) => dynamodb.query(p as any).promise() as any,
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
  /** deploy recovery: the lease this round runs under; writes are refused once it is superseded */
  fence?: number;
  owner?: string;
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
  const progress = summarizeChainProgress(input.history, undefined, scope.chainStartMs);
  const items = progress.items;
  const noList = items === null && !!progress.originalRequest?.trim();
  // Deploy recovery: the lease this run writes under. Once another instance adopts the chain (fence
  // bumped), every claim from this run is refused.
  const lease: WriteLease | undefined = scope.fence !== undefined ? { fence: scope.fence, owner: scope.owner } : undefined;
  const fencedOut = (tool: string): GuardAdmission => {
    log(JSON.stringify({ event: 'timeout_resume_guard', sessionId, chainId: scope.chainId, round: scope.round, action: 'fenced', tool }));
    return {
      allow: false,
      deniedBy: 'timeout_resume_fenced',
      message: `Tool "${tool}" was not run: this run no longer owns this request (another server took it over). Do not retry it. Stop here.`,
    };
  };

  // Stopping continuation must not cancel the user's own initial turn. This exception is
  // only for its exact chain and lease, stopped by a later user message (never Stop/takeover).
  const stoppedAdmission = (tool: string, intent: TimeoutResumeIntent | undefined): GuardAdmission | undefined => {
    if (!intent || intent.chainId !== scope.chainId) return refuse(tool, 'this request is no longer current.');
    if (isFenced(intent, lease)) return fencedOut(tool);
    if (intent.status === 'active') return undefined;
    if (scope.round === 1 && intent.round === 1 && intent.stopReason === 'user_input') return { allow: true };
    if (intent.stopReason === 'user_input') return {
      allow: false, deniedBy: 'timeout_resume_user_input',
      message: `Tool "${tool}" was not run because a new user message stopped this automatic continuation. Do not retry it. An earlier action may still finish; do not claim it was not done.`,
    };
    return refuse(tool, 'this automatic continuation has stopped.');
  };
  const recheckStop = async (tool: string): Promise<GuardAdmission | undefined> => {
    try { return stoppedAdmission(tool, (await store.read(sessionId)).intent); }
    catch { return refuse(tool, 'the record of this request could not be read.'); }
  };

  /** True only once the chain is durably marked as not resumable. */
  const markTainted = async (reason: string, tool: string): Promise<boolean> => {
    if (!tainted) log(JSON.stringify({ event: 'timeout_resume_guard', sessionId, chainId: scope.chainId, round: scope.round, action: 'taint', reason, tool }));
    try {
      await store.taint(sessionId, scope.chainId, noList ? (lease ?? {}) : undefined);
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
      const stopped = await recheckStop(tool);
      if (stopped) return stopped;
      if (noList) {
        // A write ends eligibility at the next timeout, not this ordinary attended round. Persist
        // that fact before dispatch, including unknown tools and attempts that fail or defer.
        return await markTainted('no_list_write', tool)
          ? { allow: true }
          : (await recheckStop(tool)) ?? refuse(tool, 'the record of work already done in this request could not be updated.');
      }
      if (target.kind === 'unresolved') {
        const why = target.reason === 'ambiguous'
          ? 'it could not be matched to exactly one item of the request, so it cannot be checked against work already done.'
          : 'its target (what it would create, change or send to) could not be identified, so it cannot be checked against work already done in this request.';
        if (lease) {
          // A superseded run must not run even an untracked write: check the lease first.
          let current: TimeoutResumeIntent | undefined;
          try {
            current = (await store.read(sessionId)).intent;
          } catch {
            return storeFailed(tool, 'store_read_failed', 'the record of work already done in this request could not be read.');
          }
          if (current?.chainId === scope.chainId && isFenced(current, lease)) return fencedOut(tool);
        }
        return unknown(tool, `unresolved_target:${target.reason}`, why);
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        let intent: TimeoutResumeIntent | undefined;
        try {
          intent = (await store.read(sessionId)).intent;
        } catch {
          return storeFailed(tool, 'store_read_failed', 'the record of work already done in this request could not be read.');
        }
        const stopped = stoppedAdmission(tool, intent);
        if (stopped) return stopped;
        if (!intent) return refuse(tool, 'this request is no longer current.');
        // Only earlier work is enforced: this run's own writes in this round are not repeats of
        // finished work. Under a lease "this run" means this round AND this fence, so a takeover of
        // the same round number still sees the superseded owner's writes (no replay after takeover).
        const conflict = findWriteConflict(target, intent.writes, { beforeRound: scope.round, items, fence: scope.fence });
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
        // The fence is part of the slot, so a takeover of the same round never collides with the old owner's slots.
        const key = `${target.key}.${scope.round}${scope.fence !== undefined ? `.f${scope.fence}` : ''}.${claimSeq++}`;
        const entry: WriteEntry = {
          s: 'p', t: tool, k: target.kind, e: target.entities, r: scope.round, f: target.family,
          ...(target.item !== undefined ? { i: target.item } : {}), ...(scope.fence !== undefined ? { fc: scope.fence } : {}),
        };
        let claimed: ClaimWriteResult;
        try {
          claimed = await store.claimWrite(sessionId, scope.chainId, key, entry, intent.v, lease);
        } catch {
          return storeFailed(tool, 'store_write_failed', 'the record of work already done in this request could not be updated.');
        }
        if (claimed === 'claimed') return { allow: true, ticket: { kind: 'write', key } };
        if (claimed === 'fenced') return fencedOut(tool);
        if (claimed === 'gone') return (await recheckStop(tool)) ?? refuse(tool, 'this automatic continuation is no longer current.');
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
