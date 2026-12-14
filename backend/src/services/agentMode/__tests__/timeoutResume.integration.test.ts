/**
 * #4516 × ENG-3394 integration: the review fixes (per-item matching, current-round exemption,
 * fail-closed guard) combined with deploy recovery (leases, fences, adoption).
 *
 * The current-round exemption ("a round's own writes are its business") must hold only for the run
 * that made them. A takeover that runs the SAME round number under a newer fence must still see the
 * dead owner's writes as earlier work: no replay after takeover, even in the same round.
 */
import { InMemoryTimeoutResumeStore, createTimeoutResumeGuard } from '../timeoutResumeGuard';
import { reconcileTimeoutResumeChains, type RecoveryDeps } from '../timeoutResumeRecovery';
import { findWriteConflict, hasTimeoutResumeAllowlist, resolveWriteTarget, type TimeoutResumeIntent } from '../timeoutResume';

const ROOT = Date.parse('2026-12-14T10:00:00Z');
const at = (sec: number) => new Date(ROOT + sec * 1000).toISOString();
const ITEMS = ['Fintech CFOs', 'Healthcare CIOs', 'Retail CMOs'];
const HISTORY = [{ role: 'user', content: `Create:\n${ITEMS.map((t, i) => `${i + 1}. ${t}`).join('\n')}`, timestamp: at(1) }];

function intent(extra: Partial<TimeoutResumeIntent> = {}): TimeoutResumeIntent {
  return {
    chainId: 'c1', round: 2, status: 'active', rootAt: ROOT, startedAt: ROOT, updatedAt: ROOT, v: 1,
    phase: 'running', owner: 'B', hb: ROOT, fence: 2, rs: ROOT, run: { userId: 'u1', model: 'm' },
    writes: {}, ...extra,
  };
}

const guardFor = (store: InMemoryTimeoutResumeStore, scope: { round: number; fence?: number; owner?: string }) =>
  createTimeoutResumeGuard({
    store, sessionId: 's1', history: HISTORY, log: () => undefined,
    scope: { chainId: 'c1', chainStartMs: ROOT, roundStartMs: ROOT, ...scope },
  });

describe('no replay after takeover, even in the same round', () => {
  it('a write the dead owner completed in this round number (older fence) is refused to the adopter', async () => {
    const store = new InMemoryTimeoutResumeStore({ s1: intent({
      writes: { a: { s: 'd', t: 'create_lead_list', k: 'create', e: ['retail', 'cmo'], r: 2, i: 3, fc: 1, id: 'L-3' } },
    }) });
    const out = await guardFor(store, { round: 2, fence: 2, owner: 'B' }).admit('create_lead_list', { name: 'Retail CMOs' });
    expect(out).toEqual(expect.objectContaining({ allow: false, deniedBy: 'timeout_resume_repeat_target' }));
    expect(Object.keys(store.peek('s1')!.writes!)).toEqual(['a']);
  });

  it('a write the dead owner left pending in this round number stops and asks, and nothing is claimed', async () => {
    const store = new InMemoryTimeoutResumeStore({ s1: intent({
      writes: { a: { s: 'p', t: 'create_lead_list', k: 'create', e: ['retail', 'cmo'], r: 2, i: 3, fc: 1 } },
    }) });
    const out = await guardFor(store, { round: 2, fence: 2, owner: 'B' }).admit('create_lead_list', { name: 'Retail CMOs' });
    expect(out).toEqual(expect.objectContaining({ allow: false, deniedBy: 'timeout_resume_unresolved_target' }));
    expect(Object.keys(store.peek('s1')!.writes!)).toEqual(['a']);
  });

  it('a same-round entry with no fence recorded is enforced against a leased run (fail closed)', async () => {
    const store = new InMemoryTimeoutResumeStore({ s1: intent({
      writes: { a: { s: 'd', t: 'create_lead_list', k: 'create', e: ['retail', 'cmo'], r: 2, i: 3 } },
    }) });
    const out = await guardFor(store, { round: 2, fence: 2, owner: 'B' }).admit('create_lead_list', { name: 'Retail CMOs' });
    expect(out).toEqual(expect.objectContaining({ allow: false, deniedBy: 'timeout_resume_repeat_target' }));
  });

  it('the run that holds the lease may still write its own target again in its round (B2 exemption kept)', async () => {
    const store = new InMemoryTimeoutResumeStore({ s1: intent({
      writes: { a: { s: 'd', t: 'create_lead_list', k: 'create', e: ['retail', 'cmo'], r: 2, i: 3, fc: 2, id: 'L-3' } },
    }) });
    const out = await guardFor(store, { round: 2, fence: 2, owner: 'B' }).admit('create_lead_list', { name: 'Retail CMOs' });
    expect(out).toEqual(expect.objectContaining({ allow: true }));
  });

  it('a chain without leases keeps the plain current-round exemption', () => {
    const target = resolveWriteTarget('create_lead_list', { name: 'Retail CMOs' }, ITEMS);
    const writes = { a: { s: 'd' as const, t: 'create_lead_list', k: 'create' as const, e: ['retail', 'cmo'], r: 2, i: 3 } };
    expect(findWriteConflict(target, writes, { beforeRound: 2, items: ITEMS })).toBeNull();
    expect(findWriteConflict(target, writes, { beforeRound: 2, items: ITEMS, fence: 2 })).not.toBeNull();
  });
});

describe('durable intent before every write, under the lease', () => {
  it('a leased claim records its round, item and fence in the ledger before the write is allowed', async () => {
    const store = new InMemoryTimeoutResumeStore({ s1: intent() });
    const out = await guardFor(store, { round: 2, fence: 2, owner: 'B' }).admit('create_lead_list', { name: 'Retail CMOs' });
    expect(out).toEqual(expect.objectContaining({ allow: true, ticket: expect.objectContaining({ kind: 'write' }) }));
    const entries = Object.values(store.peek('s1')!.writes!);
    expect(entries).toEqual([expect.objectContaining({ s: 'p', r: 2, i: 3, fc: 2 })]);
  });

  it('a superseded owner (older fence) can claim nothing, resolvable or not, and does not taint the chain', async () => {
    const store = new InMemoryTimeoutResumeStore({ s1: intent() });
    const stale = guardFor(store, { round: 2, fence: 1, owner: 'A' });
    expect(await stale.admit('create_lead_list', { name: 'Retail CMOs' })).toEqual(expect.objectContaining({ allow: false, deniedBy: 'timeout_resume_fenced' }));
    expect(await stale.admit('frobnicate_things', {})).toEqual(expect.objectContaining({ allow: false, deniedBy: 'timeout_resume_fenced' }));
    expect(store.peek('s1')!.writes).toEqual({});
    expect(store.peek('s1')!.tainted).toBeUndefined();
  });

  it('an unresolved write in round 1 under a live lease runs only once the chain is durably tainted', async () => {
    const store = new InMemoryTimeoutResumeStore({ s1: intent({ round: 1, fence: 1, owner: 'A' }) });
    const out = await guardFor(store, { round: 1, fence: 1, owner: 'A' }).admit('frobnicate_things', {});
    expect(out).toEqual({ allow: true });
    expect(store.peek('s1')!.tainted).toBe(true);
  });

  it('an unresolved write under a lease is refused when the lease cannot be checked (store read fails)', async () => {
    const store = new InMemoryTimeoutResumeStore({ s1: intent({ round: 1, fence: 1, owner: 'A' }) });
    jest.spyOn(store, 'read').mockRejectedValue(new Error('down'));
    jest.spyOn(store, 'taint').mockRejectedValue(new Error('down'));
    const out = await guardFor(store, { round: 1, fence: 1, owner: 'A' }).admit('frobnicate_things', {});
    expect(out).toEqual(expect.objectContaining({ allow: false }));
  });
});

describe('no global query while the default-off allowlist is unset', () => {
  const deps = (over: Partial<RecoveryDeps> = {}): RecoveryDeps & { store: InMemoryTimeoutResumeStore } => ({
    store: new InMemoryTimeoutResumeStore({ s1: intent({ owner: undefined }) }),
    instanceId: 'C', isDraining: () => false, now: () => ROOT,
    depsFor: () => { throw new Error('must not run'); },
    appendWarning: async () => undefined, log: () => undefined,
    ...over,
  } as any);

  it('hasTimeoutResumeAllowlist is false for unset, empty or blank values', () => {
    expect(hasTimeoutResumeAllowlist({})).toBe(false);
    expect(hasTimeoutResumeAllowlist({ PORTAL_TIMEOUT_RESUME_ALLOWLIST: '' })).toBe(false);
    expect(hasTimeoutResumeAllowlist({ PORTAL_TIMEOUT_RESUME_ALLOWLIST: ' , ' })).toBe(false);
    expect(hasTimeoutResumeAllowlist({ PORTAL_TIMEOUT_RESUME_ALLOWLIST: 'u1' })).toBe(true);
  });

  it('a disabled sweep lists nothing and adopts nothing', async () => {
    const d = deps({ enabled: () => false });
    const list = jest.spyOn(d.store, 'listActive');
    const read = jest.spyOn(d.store, 'read');
    expect(await reconcileTimeoutResumeChains(d)).toEqual({ scanned: 0, adopted: 0 });
    expect(await reconcileTimeoutResumeChains(d, ['s1'])).toEqual({ scanned: 0, adopted: 0 });
    expect(list).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
});
