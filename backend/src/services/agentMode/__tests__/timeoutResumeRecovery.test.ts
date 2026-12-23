/**
 * ENG-3394 deploy recovery: a timeout-resume chain survives the instance that was running it.
 *
 * Two (or more) "instances" share one in-memory store with the DynamoDB store's conditional
 * semantics. Each instance has its own id, drain flag, lock set and round queue. Covers:
 *  - restart of a pending round after its owner released it (drain) or died, by exactly one of
 *    several overlapping reconcilers, rebuilt from settled history and the ledger;
 *  - a round that died mid-run: resumes from settled history when every write settled; stops with
 *    a visible warning (never replays) when a write was still in flight;
 *  - fencing: once adopted, the old owner can no longer claim writes, claim the next round or stop
 *    the chain, and loses its heartbeat (which cancels its run);
 *  - shutdown ordering: no new round is admitted while draining; the claimed round is persisted
 *    released, BEFORE anything is scheduled, for another instance to pick up;
 *  - validation before any recovered round: Stop, user input, the org flag and credits.
 */
import {
  afterTimeoutResumeRound,
  runTimeoutResumeRound,
  type ChainContext,
  type ChainDeps,
  type RoundResult,
} from '../timeoutResumeChain';
import { InMemoryTimeoutResumeStore, createTimeoutResumeGuard, createDynamoTimeoutResumeStore } from '../timeoutResumeGuard';
import {
  reconcileTimeoutResumeChains,
  startLeaseHeartbeat,
  TIMEOUT_RESUME_LEASE_STALE_MS,
  type RecoveryDeps,
} from '../timeoutResumeRecovery';
import type { TimeoutResumeIntent } from '../timeoutResume';

const ROOT = Date.parse('2026-12-14T10:00:00Z');
const ITEMS = ['Fintech CFOs', 'Healthcare CIOs', 'Retail CMOs', 'Logistics COOs', 'Edtech founders', 'Insurance CTOs'];
const REQUEST = `Create these lead lists:\n${ITEMS.map((t, i) => `${i + 1}. ${t}`).join('\n')}`;
const ENTITIES = [['fintech', 'cfo'], ['healthcare', 'cio'], ['retail', 'cmo'], ['logistic', 'coo'], ['edtech', 'founder'], ['insurance', 'cto']];
const RUN = { userId: 'u1', model: 'gpt-5-chat-2' };

interface World {
  store: InMemoryTimeoutResumeStore;
  messages: any[];
  clock: { t: number };
  rounds: Array<{ instance: string; round: number; directive: string; fence?: number; owner?: string; input: any }>;
  warnings: Array<{ sessionId: string; text: string }>;
  logs: any[];
  enabled: boolean;
  credits: boolean;
}

interface Instance {
  id: string;
  draining: boolean;
  queue: Array<() => Promise<void>>;
  locks: Set<string>;
  cancelled: string[];
  heartbeats: Array<{ lost: () => void; stopped: boolean }>;
  perRound?: (round: number) => RoundResult | Promise<RoundResult>;
  flush(): Promise<void>;
  chainDeps(): ChainDeps;
  recoveryDeps(): RecoveryDeps;
}

function world(intent?: Partial<TimeoutResumeIntent>): World {
  const base: TimeoutResumeIntent = {
    chainId: 'c1', round: 2, status: 'active', rootAt: ROOT, startedAt: ROOT, updatedAt: ROOT + 600_000, v: 0, writes: {},
    phase: 'pending', fence: 1, hb: ROOT + 600_000, run: RUN, ...intent,
  } as TimeoutResumeIntent;
  return {
    store: new InMemoryTimeoutResumeStore({ s1: base }),
    messages: [{ role: 'user', content: REQUEST, timestamp: new Date(ROOT + 1000).toISOString() }],
    clock: { t: ROOT + 600_000 },
    rounds: [],
    warnings: [],
    logs: [],
    enabled: true,
    credits: true,
  };
}

function instance(w: World, id: string, perRound?: (round: number) => RoundResult | Promise<RoundResult>): Instance {
  const inst: Instance = {
    id,
    draining: false,
    queue: [],
    locks: new Set(),
    cancelled: [],
    heartbeats: [],
    perRound,
    flush: async () => { while (inst.queue.length) await inst.queue.shift()!(); },
    chainDeps: () => ({
      store: w.store,
      readMessages: async () => w.messages,
      isEnabled: async () => w.enabled,
      creditsAllowed: async () => w.credits,
      claimLock: (sid) => { if (inst.locks.has(sid)) return false; inst.locks.add(sid); return true; },
      releaseLock: (sid) => { inst.locks.delete(sid); },
      roundTimeoutMs: 600_000,
      now: () => w.clock.t,
      schedule: (fn) => { inst.queue.push(fn); },
      log: (line) => w.logs.push({ instance: id, ...JSON.parse(line) }),
      instanceId: id,
      isDraining: () => inst.draining,
      startHeartbeat: (_lease, lost) => {
        const hb = { lost, stopped: false };
        inst.heartbeats.push(hb);
        return () => { hb.stopped = true; };
      },
      cancelRound: (sid) => { inst.cancelled.push(sid); },
      runRound: async (input) => {
        w.rounds.push({ instance: id, round: input.round, directive: input.directive, fence: input.fence, owner: input.owner, input });
        w.messages.push({ role: 'user', content: input.directive, timestamp: new Date(w.clock.t).toISOString(), metadata: { kind: 'auto-continuation' } });
        w.clock.t += 60_000;
        return inst.perRound ? inst.perRound(input.round) : { timeout: null };
      },
    }),
    recoveryDeps: () => ({
      store: w.store,
      instanceId: id,
      isDraining: () => inst.draining,
      now: () => w.clock.t,
      depsFor: () => inst.chainDeps(),
      appendWarning: async (sessionId, _userId, text) => { w.warnings.push({ sessionId, text }); },
      log: (line) => w.logs.push({ instance: id, ...JSON.parse(line) }),
    }),
  };
  return inst;
}

function completeItems(w: World, round: number, count: number) {
  const intent = w.store.peek('s1')!;
  const done = Object.values(intent.writes || {}).filter((x) => x.s === 'd').length;
  for (let i = done; i < Math.min(done + count, ITEMS.length); i++) {
    intent.writes![`k${i}`] = { s: 'd', t: 'create_lead_list', k: 'create', e: ENTITIES[i], r: round, id: `L-${101 + i}` };
  }
}

const stale = (w: World) => { w.clock.t += TIMEOUT_RESUME_LEASE_STALE_MS + 1; };

describe('reconcileTimeoutResumeChains: restart of a pending round', () => {
  it('a released pending round is restarted by exactly one of two overlapping instances, rebuilt from settled history', async () => {
    const w = world({ owner: undefined });
    completeItems(w, 1, 2);
    const a = instance(w, 'A');
    const b = instance(w, 'B');
    await Promise.all([reconcileTimeoutResumeChains(a.recoveryDeps(), ['s1']), reconcileTimeoutResumeChains(b.recoveryDeps(), ['s1'])]);
    await Promise.all([a.flush(), b.flush()]);
    expect(w.rounds).toHaveLength(1);
    const [r] = w.rounds;
    expect(r.round).toBe(2);
    expect(r.directive).toMatch(/Start with item 3\b/);
    expect(r.directive).toContain('L-101');
    // the winner owns the round under a new fence, and its run carries that fence
    expect(r.fence).toBe(2);
    expect(r.owner).toBe(r.instance);
    // no synthetic approval or answer is ever injected into a recovered round
    expect(Object.keys(r.input).sort()).toEqual(['chainId', 'deadlineMs', 'directive', 'fence', 'owner', 'round', 'turnStartMs']);
    expect(w.store.peek('s1')!.status).toBe('stopped');
    expect(w.store.peek('s1')!.stopReason).toBe('not_timed_out');
  });

  it('a pending round whose owner is alive (fresh heartbeat) is left alone; once the heartbeat is stale it is adopted', async () => {
    const w = world({ owner: 'A', hb: ROOT + 600_000 });
    completeItems(w, 1, 2);
    const b = instance(w, 'B');
    await reconcileTimeoutResumeChains(b.recoveryDeps(), ['s1']);
    await b.flush();
    expect(w.rounds).toHaveLength(0);
    expect(w.store.peek('s1')!.owner).toBe('A');

    stale(w);
    await reconcileTimeoutResumeChains(b.recoveryDeps(), ['s1']);
    await b.flush();
    expect(w.rounds.map((r) => [r.instance, r.round])).toEqual([['B', 2]]);
  });

  it('an instance never adopts a round it owns itself', async () => {
    const w = world({ owner: 'A' });
    completeItems(w, 1, 2);
    stale(w);
    const a = instance(w, 'A');
    await reconcileTimeoutResumeChains(a.recoveryDeps(), ['s1']);
    await a.flush();
    expect(w.rounds).toHaveLength(0);
  });

  it('lists candidates from the store when no ids are given', async () => {
    const w = world({ owner: undefined });
    completeItems(w, 1, 2);
    const a = instance(w, 'A');
    const out = await reconcileTimeoutResumeChains(a.recoveryDeps());
    await a.flush();
    expect(out.adopted).toBe(1);
    expect(w.rounds).toHaveLength(1);
  });
});

describe('reconcileTimeoutResumeChains: a round that died mid-run', () => {
  it('every write settled: resumes from settled history as the next round', async () => {
    const w = world({ phase: 'running', round: 2, owner: 'A', rs: ROOT + 600_000 });
    completeItems(w, 1, 2);
    completeItems(w, 2, 1); // the dead round finished item 3 before it died
    stale(w);
    const b = instance(w, 'B');
    await reconcileTimeoutResumeChains(b.recoveryDeps(), ['s1']);
    await b.flush();
    expect(w.rounds.map((r) => [r.instance, r.round])).toEqual([['B', 3]]);
    expect(w.rounds[0].directive).toMatch(/Start with item 4\b/);
    expect(w.warnings).toHaveLength(0);
  });

  it('a write still in flight when the owner died: stops with a visible warning and never replays', async () => {
    const w = world({ phase: 'running', round: 2, owner: 'A', rs: ROOT + 600_000 });
    completeItems(w, 1, 2);
    w.store.peek('s1')!.writes!.k2 = { s: 'p', t: 'create_lead_list', k: 'create', e: ENTITIES[2], r: 2 };
    stale(w);
    const b = instance(w, 'B');
    await reconcileTimeoutResumeChains(b.recoveryDeps(), ['s1']);
    await b.flush();
    expect(w.rounds).toHaveLength(0);
    expect(w.store.peek('s1')!.status).toBe('stopped');
    expect(w.store.peek('s1')!.stopReason).toBe('inflight_unknown');
    expect(w.warnings).toHaveLength(1);
    expect(w.warnings[0].text).toMatch(/interrupted/i);
    expect(w.warnings[0].text).toMatch(/not (be )?repeated|did not repeat|won't repeat|not run again/i);
    // content-free logs
    expect(JSON.stringify(w.logs)).not.toContain('Retail');
  });

  it('a pending write claimed by the old owner after the snapshot but before adoption is still caught', async () => {
    const w = world({ phase: 'running', round: 2, owner: 'A', rs: ROOT + 600_000 });
    completeItems(w, 1, 2);
    stale(w);
    const realAdopt = w.store.adopt.bind(w.store);
    w.store.adopt = async (...args: Parameters<typeof realAdopt>) => {
      // the old owner, still limping along, claims a write in the gap
      w.store.peek('s1')!.writes!.k2 = { s: 'p', t: 'create_lead_list', k: 'create', e: ENTITIES[2], r: 2 };
      return realAdopt(...args);
    };
    const b = instance(w, 'B');
    await reconcileTimeoutResumeChains(b.recoveryDeps(), ['s1']);
    await b.flush();
    expect(w.rounds).toHaveLength(0);
    expect(w.store.peek('s1')!.stopReason).toBe('inflight_unknown');
    expect(w.warnings).toHaveLength(1);
  });

  it('an expired chain (untouched past the live window) is stopped with a visible warning, not resumed', async () => {
    const w = world({ owner: undefined, updatedAt: ROOT });
    completeItems(w, 1, 2);
    w.clock.t = ROOT + 31 * 60_000;
    const b = instance(w, 'B');
    await reconcileTimeoutResumeChains(b.recoveryDeps(), ['s1']);
    await b.flush();
    expect(w.rounds).toHaveLength(0);
    expect(w.store.peek('s1')!.stopReason).toBe('expired');
    expect(w.warnings).toHaveLength(1);
  });
});

describe('fencing the stale owner', () => {
  it('after adoption the old owner cannot claim a write, claim the next round, or stop the chain', async () => {
    const w = world({ owner: 'A' });
    completeItems(w, 1, 2);
    stale(w);
    const b = instance(w, 'B', () => new Promise<RoundResult>(() => undefined)); // B's round stays running
    await reconcileTimeoutResumeChains(b.recoveryDeps(), ['s1']);
    void b.flush();
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(w.store.peek('s1')!.fence).toBe(2);
    expect(w.store.peek('s1')!.owner).toBe('B');
    const roundNow = w.store.peek('s1')!.round;

    // the old owner (fence 1) wakes up
    const guard = createTimeoutResumeGuard({
      store: w.store, sessionId: 's1', history: w.messages, log: () => undefined,
      scope: { chainId: 'c1', round: 2, chainStartMs: ROOT, roundStartMs: ROOT + 600_000, fence: 1, owner: 'A' },
    });
    const admission = await guard.admit('create_lead_list', { name: 'Logistics COOs' });
    expect(admission).toEqual(expect.objectContaining({ allow: false, deniedBy: 'timeout_resume_fenced' }));
    // same for a write with no resolvable target, even in the initial round
    const r1 = createTimeoutResumeGuard({
      store: w.store, sessionId: 's1', history: w.messages, log: () => undefined,
      scope: { chainId: 'c1', round: 1, chainStartMs: ROOT, fence: 1, owner: 'A' },
    });
    expect(await r1.admit('frobnicate_things', {})).toEqual(expect.objectContaining({ allow: false, deniedBy: 'timeout_resume_fenced' }));
    expect(Object.values(w.store.peek('s1')!.writes!).some((x) => x.s === 'p')).toBe(false);

    const a = instance(w, 'A');
    const oldCtx: ChainContext = { sessionId: 's1', userId: 'u1', chainId: 'c1', rootAtMs: ROOT, fence: 1 };
    completeItems(w, 2, 1);
    await afterTimeoutResumeRound(oldCtx, roundNow, { timeout: 'soft' }, a.chainDeps(), ROOT + 600_000);
    await afterTimeoutResumeRound(oldCtx, roundNow, { timeout: null }, a.chainDeps(), ROOT + 600_000);
    await a.flush();
    expect(w.rounds.filter((r) => r.instance === 'A')).toHaveLength(0);
    expect(w.store.peek('s1')!.status).toBe('active');
    expect(w.store.peek('s1')!.round).toBe(roundNow);
  });

  it('a running round whose heartbeat is lost (fenced) cancels its own run', async () => {
    const w = world({ owner: 'A' });
    completeItems(w, 1, 2);
    const a = instance(w, 'A', () => new Promise<RoundResult>(() => undefined));
    void runTimeoutResumeRound({ sessionId: 's1', userId: 'u1', chainId: 'c1', rootAtMs: ROOT }, 2, 'directive', a.chainDeps());
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(w.rounds).toHaveLength(1);
    expect(w.store.peek('s1')!.phase).toBe('running');
    a.heartbeats[0].lost();
    expect(a.cancelled).toEqual(['s1']);
  });

  it('startLeaseHeartbeat refreshes the lease and reports loss once the fence moved', async () => {
    const w = world({ owner: 'A', fence: 3 });
    const ticks: Array<() => void> = [];
    let lost = 0;
    const stop = startLeaseHeartbeat({
      store: w.store, sessionId: 's1', chainId: 'c1', owner: 'A', fence: 3, now: () => w.clock.t,
      onLost: () => { lost++; },
      setInterval: (fn) => { ticks.push(fn); return { unref() {} } as any; },
      clearInterval: () => undefined,
    });
    w.clock.t += 60_000;
    ticks[0]();
    await new Promise((r) => setImmediate(r));
    expect(w.store.peek('s1')!.hb).toBe(w.clock.t);
    expect(lost).toBe(0);
    w.store.peek('s1')!.fence = 4;
    ticks[0]();
    await new Promise((r) => setImmediate(r));
    expect(lost).toBe(1);
    stop();
  });
});

describe('shutdown ordering', () => {
  it('a round finishing during drain persists the next round released (before scheduling) and runs nothing; another instance picks it up', async () => {
    const w = world({ phase: 'running', round: 2, owner: 'A' });
    completeItems(w, 1, 2);
    const a = instance(w, 'A');
    a.draining = true;
    completeItems(w, 2, 1);
    await afterTimeoutResumeRound({ sessionId: 's1', userId: 'u1', chainId: 'c1', rootAtMs: ROOT, fence: 1 }, 2, { timeout: 'soft' }, a.chainDeps(), ROOT + 600_000);
    expect(a.queue).toHaveLength(0);
    const persisted = w.store.peek('s1')!;
    expect(persisted).toEqual(expect.objectContaining({ round: 3, phase: 'pending', status: 'active' }));
    expect(persisted.owner).toBeUndefined();
    expect(w.logs.some((l) => l.action === 'released_for_drain')).toBe(true);

    // the draining instance's own reconciler admits nothing
    await reconcileTimeoutResumeChains(a.recoveryDeps(), ['s1']);
    await a.flush();
    expect(w.rounds).toHaveLength(0);

    const b = instance(w, 'B');
    await reconcileTimeoutResumeChains(b.recoveryDeps(), ['s1']);
    await b.flush();
    expect(w.rounds.map((r) => [r.instance, r.round])).toEqual([['B', 3]]);
    expect(w.rounds[0].directive).toMatch(/Start with item 4\b/);
  });

  it('a queued round whose instance starts draining before it fires releases it instead of running', async () => {
    const w = world({ owner: undefined, phase: 'running', round: 1 });
    completeItems(w, 1, 2);
    const a = instance(w, 'A');
    await afterTimeoutResumeRound({ sessionId: 's1', userId: 'u1', chainId: 'c1', rootAtMs: ROOT, fence: 1 }, 1, { timeout: 'soft' }, a.chainDeps(), ROOT);
    expect(a.queue).toHaveLength(1);
    expect(w.store.peek('s1')).toEqual(expect.objectContaining({ round: 2, phase: 'pending', owner: 'A' }));
    a.draining = true;
    await a.flush();
    expect(w.rounds).toHaveLength(0);
    expect(a.locks.size).toBe(0);
    expect(w.store.peek('s1')!.owner).toBeUndefined();
    expect(w.store.peek('s1')!.status).toBe('active');
  });
});

describe('validation before a recovered round', () => {
  it.each([
    ['user stop', (w: World) => { w.store.peek('s1')!.status = 'stopped'; w.store.peek('s1')!.stopReason = 'cancelled'; }, 'cancelled'],
    ['org flag off', (w: World) => { w.enabled = false; }, 'disabled'],
    ['credits exhausted', (w: World) => { w.credits = false; }, 'org_credits'],
    ['user input since', (w: World) => { w.messages.push({ role: 'user', content: 'wait', timestamp: new Date(ROOT + 700_000).toISOString() }); }, 'user_input'],
  ])('%s: no round runs', async (_name, mutate, reason) => {
    const w = world({ owner: undefined });
    completeItems(w, 1, 2);
    mutate(w);
    const b = instance(w, 'B');
    await reconcileTimeoutResumeChains(b.recoveryDeps(), ['s1']);
    await b.flush();
    expect(w.rounds).toHaveLength(0);
    expect(w.store.peek('s1')!.status).toBe('stopped');
    expect(w.store.peek('s1')!.stopReason).toBe(reason);
  });

  it('a chain without its run context cannot be rebuilt: stopped with a visible warning', async () => {
    const w = world({ owner: undefined, run: undefined });
    completeItems(w, 1, 2);
    const b = instance(w, 'B');
    await reconcileTimeoutResumeChains(b.recoveryDeps(), ['s1']);
    await b.flush();
    expect(w.rounds).toHaveLength(0);
    expect(w.store.peek('s1')!.stopReason).toBe('unknown_state');
    expect(w.warnings).toHaveLength(1);
  });
});

describe('DynamoDB store lease conditions', () => {
  const calls: any[] = [];
  const store = createDynamoTimeoutResumeStore({
    tableName: 'T',
    get: async () => ({ Item: { timeoutResume: { chainId: 'c1', status: 'active', fence: 2, owner: 'B', v: 0 } } }),
    update: async (p) => { calls.push(p); const e: any = new Error('x'); e.code = 'ConditionalCheckFailedException'; throw e; },
    query: async (p) => { calls.push(p); return { Items: [{ sessionId: 's1' }, { sessionId: 's2' }] }; },
  });
  beforeEach(() => { calls.length = 0; });

  it('claimWrite is fenced on owner and fence, and reports a moved fence as fenced', async () => {
    const out = await store.claimWrite('s1', 'c1', 'k', { s: 'p', t: 't', k: 'create', e: ['x'], r: 2 }, 0, { owner: 'A', fence: 1 });
    expect(out).toBe('fenced');
    expect(calls[0].ConditionExpression).toMatch(/#tr\.#f = :f/);
    expect(calls[0].ConditionExpression).toMatch(/#tr\.#o = :o/);
  });

  it('adopt is a single conditional claim on the observed fence that bumps it', async () => {
    expect(await store.adopt('s1', 'c1', 1, 'A', 5)).toBe(false);
    expect(calls[0].ConditionExpression).toMatch(/#tr\.#f = :f/);
    expect(calls[0].ExpressionAttributeValues[':nf']).toBe(2);
  });

  it('listActive queries the existing admin index (no new table or index) for live chains', async () => {
    expect(await store.listActive(1000)).toEqual(['s1', 's2']);
    expect(calls[0].IndexName).toBe('AdminUpdatedAtIndex');
    expect(calls[0].FilterExpression).toMatch(/#tr\.#st = :active/);
  });
});
