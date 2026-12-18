import { afterTimeoutResumeRound, runTimeoutResumeRound, type ChainDeps } from '../timeoutResumeChain';
import { InMemoryTimeoutResumeStore } from '../timeoutResumeGuard';
import { reconcileTimeoutResumeChains } from '../timeoutResumeRecovery';

const NOTE = 'Emma is continuing automatically. No need to reply. Sending a message stops automatic continuation.';
const ROOT = Date.parse('2026-12-14T10:00:00Z');
const ctx = { sessionId: 's', userId: 'u', chainId: 'c', rootAtMs: ROOT, fence: 1 };

function harness(mode: 'list' | 'no-list' = 'list') {
  const store = new InMemoryTimeoutResumeStore({ s: {
    chainId: 'c', round: 1, status: 'active', rootAt: ROOT, startedAt: ROOT, updatedAt: ROOT,
    v: 0, phase: 'running', owner: 'A', fence: 1, hb: ROOT, rs: ROOT,
    run: { userId: 'u', model: 'gpt-5-chat-2' },
    writes: mode === 'list' ? { first: { s: 'd', t: 'create_lead_list', k: 'create', e: ['fintech', 'cfo'], r: 1, id: 'L1' } } : {},
  } });
  const messages: any[] = [{ role: 'user', content: mode === 'list'
    ? 'Create these lead lists:\n1. Fintech CFOs\n2. Healthcare CIOs\n3. Retail CMOs'
    : 'Research the market', timestamp: new Date(ROOT).toISOString() },
  { role: 'assistant', tool_calls: [{ id: 'read1', function: { name: 'web_search', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: 'read1', content: 'Novel market findings', timestamp: new Date(ROOT + 1000).toISOString() }];
  const queue: Array<() => Promise<void>> = [];
  const events: string[] = [];
  const notes: string[] = [];
  const warnings: string[] = [];
  const runRound = jest.fn(async () => { events.push('generate'); return { timeout: null }; });
  const deps: ChainDeps = {
    store, instanceId: 'A', now: () => ROOT + 600_000, roundTimeoutMs: 600_000,
    readMessages: async () => messages,
    isEnabled: jest.fn(async () => { events.push('enabled'); return true; }),
    creditsAllowed: jest.fn(async () => { events.push('credits'); return true; }),
    claimLock: jest.fn(() => { events.push('lock'); return true; }), releaseLock: jest.fn(),
    isDraining: () => false, schedule: fn => { queue.push(fn); }, log: () => {}, runRound,
    appendProgress: jest.fn(async text => { events.push('note'); notes.push(text); messages.push({ role: 'assistant', content: text }); }),
    appendWarning: async text => { warnings.push(text); },
  };
  const start = store.startRound.bind(store);
  jest.spyOn(store, 'startRound').mockImplementation(async (...args) => {
    const won = await start(...args); events.push(won ? 'won' : 'lost'); return won;
  });
  return { store, deps, messages, queue, events, notes, warnings, runRound,
    queueRound: () => afterTimeoutResumeRound(ctx, 1, { timeout: 'soft' }, deps, ROOT),
    flush: async () => { while (queue.length) await queue.shift()!(); },
  };
}

describe('round-two continuation progress note', () => {
  it.each(['list', 'no-list'] as const)('announces once after checks, locks and the winning start, before generation: %s', async mode => {
    const h = harness(mode);
    await Promise.all([h.queueRound(), h.queueRound()]);
    expect(h.notes).toEqual([]); // scheduling/claimRound is not a start
    expect(h.queue).toHaveLength(1);
    h.events.length = 0;
    await h.flush();
    expect(h.events).toEqual(['enabled', 'credits', 'lock', 'won', 'note', 'generate', 'enabled', 'credits']);
    expect(h.notes).toEqual([NOTE]);
    expect(h.runRound).toHaveBeenCalledTimes(1);
    expect(h.deps.releaseLock).toHaveBeenCalledTimes(1);
    expect(h.warnings).toEqual([]);
  });

  it('awaits persisted announcement before generation', async () => {
    const h = harness();
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const append = jest.fn(async () => { await gate; h.notes.push(NOTE); });
    h.deps.appendProgress = append;
    await h.queueRound();
    const running = h.flush();
    for (let i = 0; i < 30 && !append.mock.calls.length; i++) await Promise.resolve();
    const before = h.runRound.mock.calls.length;
    finish();
    await running;
    expect(append).toHaveBeenCalledWith(NOTE);
    expect(before).toBe(0);
    expect(h.runRound).toHaveBeenCalledTimes(1);
  });

  it('a competing invocation losing the real pending-to-running transition cannot announce', async () => {
    const h = harness();
    await h.queueRound();
    const queued = h.queue.shift()!;
    // Locks deliberately admit both: the conditional start itself must be single-winner.
    await Promise.all([queued(), queued()]);
    expect(h.events.filter(e => e === 'won')).toHaveLength(1);
    expect(h.events.filter(e => e === 'lost')).toHaveLength(1);
    expect(h.notes).toEqual([NOTE]);
    expect(h.runRound).toHaveBeenCalledTimes(1);
  });

  it.each(['false', 'throw'] as const)('a failed start claim (%s) releases the lock without announcing', async outcome => {
    const h = harness();
    await h.queueRound();
    jest.spyOn(h.store, 'startRound').mockImplementation(async () => {
      if (outcome === 'throw') throw new Error('store unavailable');
      return false;
    });
    await h.flush();
    expect(h.notes).toEqual([]);
    expect(h.runRound).not.toHaveBeenCalled();
    expect(h.deps.releaseLock).toHaveBeenCalledTimes(1);
  });

  it.each(['claim_lost', 'stopped', 'superseded', 'disabled', 'credits', 'messages', 'user_input', 'busy', 'drain', 'tainted', 'no_progress', 'no_lease'] as const)(
    'does not announce when admission fails: %s', async reason => {
      const h = harness(reason === 'tainted' || reason === 'no_progress' ? 'no-list' : 'list');
      if (reason === 'claim_lost') jest.spyOn(h.store, 'claimRound').mockResolvedValue(false);
      await h.queueRound();
      const intent = h.store.peek('s')!;
      if (reason === 'stopped') await h.store.stop('s', 'c', 'cancelled', ROOT);
      if (reason === 'superseded') intent.chainId = 'replacement';
      if (reason === 'disabled') h.deps.isEnabled = async () => false;
      if (reason === 'credits') h.deps.creditsAllowed = async () => false;
      if (reason === 'messages') h.deps.readMessages = async () => { throw new Error('unreadable'); };
      if (reason === 'user_input') h.messages.push({ role: 'user', content: 'Stop please', timestamp: new Date(ROOT + 100_000).toISOString() });
      if (reason === 'busy') h.deps.claimLock = () => false;
      if (reason === 'drain') h.deps.isDraining = () => true;
      if (reason === 'tainted') intent.tainted = true;
      if (reason === 'no_progress') h.messages.splice(1);
      if (reason === 'no_lease') delete h.deps.instanceId;
      await h.flush();
      expect(h.notes).toEqual([]);
      if (reason !== 'no_lease') expect(h.runRound).not.toHaveBeenCalled();
      if (reason === 'busy') expect(h.warnings).toEqual([]);
      if (reason === 'disabled') expect(h.warnings).toEqual(["I stopped continuing this request automatically and won't pick it up on my own. Tell me how you would like to continue."]);
    },
  );

  it.each(['pending', 'running'] as const)('recovery of %s round two announces only an unstarted round', async phase => {
    const h = harness();
    await h.queueRound();
    h.queue.length = 0; // lost scheduled callback
    if (phase === 'running') {
      expect(await h.store.startRound('s', 'c', 2, 'A', 1, ROOT + 1000)).toBe(true);
      h.notes.push(NOTE);
      h.messages.push({ role: 'assistant', content: NOTE });
      h.store.peek('s')!.writes!.second = { s: 'd', t: 'create_lead_list', k: 'create', e: ['healthcare', 'cio'], r: 2, id: 'L2' };
    }
    h.store.peek('s')!.hb = ROOT;
    h.deps.instanceId = 'B';
    await reconcileTimeoutResumeChains({
      store: h.store, instanceId: 'B', isDraining: () => false, now: () => ROOT + 600_000,
      depsFor: () => h.deps, appendWarning: async () => {}, log: () => {},
    }, ['s']);
    await h.flush();
    expect(h.notes).toEqual([NOTE]);
    expect(h.runRound).toHaveBeenCalledTimes(1);
    expect(h.runRound.mock.calls[0]).toEqual([expect.objectContaining({ round: phase === 'pending' ? 2 : 3, owner: 'B', fence: 2 })]);
    expect(h.deps.appendProgress).toHaveBeenCalledTimes(phase === 'pending' ? 1 : 0);
  });

  it('never announces a later round', async () => {
    const h = harness();
    Object.assign(h.store.peek('s')!, { round: 3, phase: 'pending' });
    await runTimeoutResumeRound(ctx, 3, 'Continue', h.deps);
    expect(h.runRound).toHaveBeenCalledTimes(1);
    expect(h.notes).toEqual([]);
  });

  it('a note persistence error preserves generation and releases its lock', async () => {
    const h = harness();
    h.deps.appendProgress = jest.fn(async () => { throw new Error('save failed'); });
    await h.queueRound(); await h.flush();
    expect(h.deps.appendProgress).toHaveBeenCalledTimes(1);
    expect(h.runRound).toHaveBeenCalledTimes(1);
    expect(h.deps.releaseLock).toHaveBeenCalledTimes(1);
  });
});
