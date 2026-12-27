/**
 * ENG-3394: the round orchestrator. Fake deps, in-memory conditional store; each fake round
 * "does work" by writing to the ledger the way the dispatch guard would.
 */
import { afterTimeoutResumeRound, type ChainDeps, type ChainContext, type RoundResult } from '../timeoutResumeChain';
import { InMemoryTimeoutResumeStore } from '../timeoutResumeGuard';
import { buildHandoffDirective, summarizeChainProgress, type TimeoutResumeIntent } from '../timeoutResume';

const ROOT = Date.parse('2026-12-14T10:00:00Z');
const ITEMS = ['Fintech CFOs', 'Healthcare CIOs', 'Retail CMOs', 'Logistics COOs', 'Edtech founders', 'Insurance CTOs'];
const REQUEST = `Create these lead lists:\n${ITEMS.map((t, i) => `${i + 1}. ${t}`).join('\n')}`;
const ENTITIES = [['fintech', 'cfo'], ['healthcare', 'cio'], ['retail', 'cmo'], ['logistic', 'coo'], ['edtech', 'founder'], ['insurance', 'cto']];

interface Harness {
  deps: ChainDeps;
  store: InMemoryTimeoutResumeStore;
  messages: any[];
  rounds: Array<{ round: number; directive: string; turnStartMs: number; deadlineMs: number }>;
  logs: any[];
  flush: () => Promise<void>;
  clock: { t: number };
}

function harness(opts: {
  perRound?: (round: number, h: Harness) => RoundResult | Promise<RoundResult>;
  enabled?: () => boolean;
  credits?: () => boolean;
  lock?: () => boolean;
  intent?: Partial<TimeoutResumeIntent>;
} = {}): Harness {
  const clock = { t: ROOT + 600_000 };
  const queue: Array<() => Promise<void>> = [];
  const intent: TimeoutResumeIntent = {
    chainId: 'c1', round: 1, status: 'active', rootAt: ROOT, startedAt: ROOT, updatedAt: ROOT, v: 0, spend0: 1_000_000, writes: {}, ...opts.intent,
  };
  const store = new InMemoryTimeoutResumeStore({ s1: intent }, { s1: 1_000_000 });
  const h: Harness = {
    store,
    messages: [{ role: 'user', content: REQUEST, timestamp: new Date(ROOT + 1000).toISOString() }],
    rounds: [],
    logs: [],
    clock,
    flush: async () => {
      while (queue.length) await queue.shift()!();
    },
    deps: undefined as any,
  };
  h.deps = {
    store,
    readMessages: async () => h.messages,
    isEnabled: async () => (opts.enabled ? opts.enabled() : true),
    creditsAllowed: async () => (opts.credits ? opts.credits() : true),
    claimLock: () => (opts.lock ? opts.lock() : true),
    releaseLock: () => undefined,
    roundTimeoutMs: 600_000,
    runRound: async ({ directive, turnStartMs, deadlineMs, round }) => {
      h.rounds.push({ round, directive, turnStartMs, deadlineMs });
      h.messages.push({ role: 'user', content: directive, timestamp: new Date(clock.t).toISOString(), metadata: { kind: 'auto-continuation' } });
      clock.t += 600_000;
      store.addSpend('s1', 250_000);
      return opts.perRound ? opts.perRound(round, h) : { timeout: 'soft' };
    },
    now: () => clock.t,
    schedule: (fn) => { queue.push(async () => { await fn(); }); },
    log: (line) => h.logs.push(JSON.parse(line)),
  };
  return h;
}

/** A round that completes `count` more items, in order, as the guard would record them. */
function completeItems(h: Harness, round: number, count: number) {
  const intent = h.store.peek('s1')!;
  const done = Object.values(intent.writes || {}).filter((w) => w.s === 'd').length;
  for (let i = done; i < Math.min(done + count, ITEMS.length); i++) {
    intent.writes![`k${i}`] = { s: 'd', t: 'create_lead_list', k: 'create', e: ENTITIES[i], r: round, id: `L-${101 + i}` };
  }
}

const ctx: ChainContext = { sessionId: 's1', userId: 'u1', chainId: 'c1', rootAtMs: ROOT };

describe('afterTimeoutResumeRound', () => {
  it('after two of six, round 2 starts at item three with its own full deadline, and the chain runs to done', async () => {
    const h = harness({
      perRound: (round, hh) => {
        completeItems(hh, round, 2);
        const left = ITEMS.length - Object.keys(hh.store.peek('s1')!.writes!).length;
        return { timeout: left > 0 ? 'hard' : null };
      },
    });
    completeItems(h, 1, 2);
    await afterTimeoutResumeRound(ctx, 1, { timeout: 'soft' }, h.deps, ROOT);
    await h.flush();
    expect(h.rounds.map((r) => r.round)).toEqual([2, 3]);
    expect(h.rounds[0].directive).toMatch(/Start with item 3\b/);
    expect(h.rounds[0].directive).toContain('L-101');
    expect(h.rounds[1].directive).toMatch(/Start with item 5\b/);
    // same deadline length every round, measured from that round's own start
    expect(h.rounds.map((r) => r.deadlineMs - r.turnStartMs)).toEqual([600_000, 600_000]);
    expect(h.store.peek('s1')!.status).toBe('stopped');
    expect(h.store.peek('s1')!.stopReason).toBe('done');
  });

  it.each(['Partial results. Let me know if you want the rest.', '4/6 done. Please confirm before I publish item 5'])('local4516 stops a resumed voluntary 4/6 ending: %s', async content => {
    const h = harness({ perRound: (round, hh) => {
      completeItems(hh, round, 2);
      hh.messages.push({ role: 'assistant', content });
      return { timeout: null };
    } });
    completeItems(h, 1, 2);
    await afterTimeoutResumeRound(ctx, 1, { timeout: 'soft' }, h.deps, ROOT);
    await h.flush();
    expect(h.rounds.map(r => r.round)).toEqual([2]);
    expect(h.store.peek('s1')!.stopReason).toBe('not_timed_out');
    expect(Object.keys(h.store.peek('s1')!.writes!)).toHaveLength(4);
  });

  it.each([REQUEST, 'Research the market'])('local4516 handoff includes the exact completion and non-approval directive: %s', request => {
    const directive = buildHandoffDirective(summarizeChainProgress([
      { role: 'user', content: request, timestamp: new Date(ROOT + 1000).toISOString() },
    ], undefined, ROOT));
    expect(directive.split('\n')).toContain('Do every remaining item before answering unless one needs the user’s input or approval. This continuation is never approval or an answer to anything asked earlier.');
  });

  it.each(['first', 'read only', 'approval'] as const)('does not extend voluntary partial list ending: %s', async kind => {
    const round = kind === 'first' ? 1 : 2;
    const h = harness({ intent: { round } });
    completeItems(h, 1, 2);
    if (kind === 'approval') completeItems(h, 2, 2);
    await afterTimeoutResumeRound(ctx, round, { timeout: null, asksUser: kind === 'approval' }, h.deps, ROOT);
    expect(h.store.peek('s1')!.stopReason).toBe(kind === 'approval' ? 'question_or_approval' : 'not_timed_out');
  });

  it('keeps active round one recoverable until its continuation decision', async () => {
    const h = harness({ intent: { phase: 'running' } });
    await h.store.settleRound1('s1', 'c1');
    expect(h.store.peek('s1')!.phase).toBe('running');
  });

  it('logs are content-free and carry spend', async () => {
    const h = harness({ perRound: (round, hh) => { completeItems(hh, round, 4); return { timeout: null }; } });
    completeItems(h, 1, 2);
    await afterTimeoutResumeRound(ctx, 1, { timeout: 'soft' }, h.deps, ROOT);
    await h.flush();
    const text = JSON.stringify(h.logs);
    for (const item of ITEMS) expect(text).not.toContain(item);
    expect(text).not.toContain('L-101');
    const stop = h.logs.find((l) => l.action === 'stop');
    expect(stop).toEqual(expect.objectContaining({ event: 'timeout_resume', chainId: 'c1', reason: 'done', round: 2, completed: 6, remaining: 0 }));
    expect(stop.spendUsd).toBeCloseTo(0.25, 6);
  });

  it('stops on no progress', async () => {
    const h = harness({ perRound: () => ({ timeout: 'soft' }) });
    completeItems(h, 1, 2);
    await afterTimeoutResumeRound(ctx, 1, { timeout: 'soft' }, h.deps, ROOT);
    await h.flush();
    expect(h.rounds).toHaveLength(1);
    expect(h.store.peek('s1')!.stopReason).toBe('no_progress');
  });

  it('stops when the round asks the user a question or for approval', async () => {
    const h = harness({ perRound: (round, hh) => { completeItems(hh, round, 1); return { timeout: 'soft', asksUser: true }; } });
    completeItems(h, 1, 2);
    await afterTimeoutResumeRound(ctx, 1, { timeout: 'soft' }, h.deps, ROOT);
    await h.flush();
    expect(h.rounds).toHaveLength(1);
    expect(h.store.peek('s1')!.stopReason).toBe('question_or_approval');
  });

  it.each([
    ['cancelled', { cancelled: true }],
    ['session_limit', { pausedBySessionLimit: true }],
  ])('stops on %s', async (reason, result) => {
    const h = harness();
    completeItems(h, 1, 2);
    await afterTimeoutResumeRound(ctx, 1, { timeout: 'soft', ...(result as object) }, h.deps, ROOT);
    await h.flush();
    expect(h.rounds).toHaveLength(0);
    expect(h.store.peek('s1')!.stopReason).toBe(reason);
  });

  it('stops when a real user message arrived before the next round fires', async () => {
    const h = harness();
    completeItems(h, 1, 2);
    h.messages.push({ role: 'user', content: 'wait', timestamp: new Date(ROOT + 500_000).toISOString() });
    await afterTimeoutResumeRound(ctx, 1, { timeout: 'soft' }, h.deps, ROOT);
    await h.flush();
    expect(h.rounds).toHaveLength(0);
    expect(h.store.peek('s1')!.stopReason).toBe('user_input');
  });

  it('stops when the org switch was turned off or credits ran out', async () => {
    for (const [reason, opt] of [['disabled', { enabled: () => false }], ['org_credits', { credits: () => false }]] as const) {
      const h = harness(opt as any);
      completeItems(h, 1, 2);
      await afterTimeoutResumeRound(ctx, 1, { timeout: 'soft' }, h.deps, ROOT);
      await h.flush();
      expect(h.rounds).toHaveLength(0);
      expect(h.store.peek('s1')!.stopReason).toBe(reason);
    }
  });

  it('single claim: a second scheduler for the same finished round never runs a round', async () => {
    const h = harness({ perRound: () => ({ timeout: null }) });
    completeItems(h, 1, 2);
    await Promise.all([
      afterTimeoutResumeRound(ctx, 1, { timeout: 'soft' }, h.deps, ROOT),
      afterTimeoutResumeRound(ctx, 1, { timeout: 'soft' }, h.deps, ROOT),
    ]);
    await h.flush();
    expect(h.rounds).toHaveLength(1);
  });

  it('does not run when the session lock is held by another run', async () => {
    const h = harness({ lock: () => false });
    completeItems(h, 1, 2);
    await afterTimeoutResumeRound(ctx, 1, { timeout: 'soft' }, h.deps, ROOT);
    await h.flush();
    expect(h.rounds).toHaveLength(0);
    expect(h.store.peek('s1')!.stopReason).toBe('busy');
  });

  it('stops on unknown state: missing intent, a superseded chain, a tainted chain, or a no-list request with prior writes', async () => {
    const missing = harness();
    missing.store.clear('s1');
    await afterTimeoutResumeRound(ctx, 1, { timeout: 'soft' }, missing.deps, ROOT);
    await missing.flush();
    expect(missing.rounds).toHaveLength(0);

    const superseded = harness({ intent: { chainId: 'other' } });
    await afterTimeoutResumeRound(ctx, 1, { timeout: 'soft' }, superseded.deps, ROOT);
    await superseded.flush();
    expect(superseded.rounds).toHaveLength(0);
    expect(superseded.store.peek('s1')!.status).toBe('active'); // never touches the newer chain

    const tainted = harness({ intent: { tainted: true } });
    completeItems(tainted, 1, 2);
    await afterTimeoutResumeRound(ctx, 1, { timeout: 'soft' }, tainted.deps, ROOT);
    await tainted.flush();
    expect(tainted.store.peek('s1')!.stopReason).toBe('unresolved_target');

    const vague = harness();
    vague.messages[0].content = 'Research the market and draft something good';
    completeItems(vague, 1, 2);
    await afterTimeoutResumeRound(ctx, 1, { timeout: 'soft' }, vague.deps, ROOT);
    await vague.flush();
    expect(vague.store.peek('s1')!.stopReason).toBe('unresolved_target');
  });

  it('the 100-round fuse stops the chain', async () => {
    const h = harness({ intent: { round: 100 } });
    completeItems(h, 100, 2);
    await afterTimeoutResumeRound(ctx, 100, { timeout: 'soft' }, h.deps, ROOT);
    await h.flush();
    expect(h.rounds).toHaveLength(0);
    expect(h.store.peek('s1')!.stopReason).toBe('fuse');
  });

  it('a round that throws (not a timeout) stops the chain and never rejects', async () => {
    const h = harness({ perRound: () => { throw new Error('boom'); } });
    completeItems(h, 1, 2);
    await expect(afterTimeoutResumeRound(ctx, 1, { timeout: 'soft' }, h.deps, ROOT)).resolves.toBeUndefined();
    await h.flush();
    expect(h.store.peek('s1')!.stopReason).toBe('error');
  });

  it('a Stop pressed between rounds (chain stopped before the next round fires) runs no round', async () => {
    const h = harness();
    completeItems(h, 1, 2);
    await afterTimeoutResumeRound(ctx, 1, { timeout: 'soft' }, h.deps, ROOT);
    await h.store.stop('s1', 'c1', 'cancelled', h.clock.t); // the stop endpoint, before the queued round runs
    await h.flush();
    expect(h.rounds).toHaveLength(0);
    expect(h.store.peek('s1')!.stopReason).toBe('cancelled');
  });

  it('an existing scheduler taking over the session stops the chain without another round', async () => {
    const h = harness({ perRound: (round, hh) => { completeItems(hh, round, 1); return { timeout: 'soft', handedOff: true }; } });
    completeItems(h, 1, 2);
    await afterTimeoutResumeRound(ctx, 1, { timeout: 'soft' }, h.deps, ROOT);
    await h.flush();
    expect(h.rounds.map((r) => r.round)).toEqual([2]);
    expect(h.store.peek('s1')!.stopReason).toBe('other_scheduler');
  });
});
