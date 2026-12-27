import {
  authorizeTaskAction,
  buildApprovalDecisionBlocks,
  buildApprovalRequestBlocks,
  createInMemoryApprovalStore,
  decideApproval,
  hashApprovalPayload,
  requestApproval,
  APPROVE_ACTION_ID,
  type ApprovalDeps,
} from '../services/agentSuiteApprovalGate';

function setup() {
  let t = 1_000_000;
  let n = 0;
  const audit = jest.fn();
  const deps: ApprovalDeps = { store: createInMemoryApprovalStore(), now: () => t, audit, newId: () => `ap-${++n}` };
  return { deps, audit, advance: (ms: number) => { t += ms; } };
}

const base = { taskId: 'task-1', requestedBy: 'U1', actionClass: 'spend' as const, payload: { budget: 50 }, channelId: 'C1', ttlMs: 60_000 };

describe('ENG-3297 AgentSuite approval gate', () => {
  it('records requester, class, payload hash, channel and expiry', async () => {
    const { deps } = setup();
    const r = await requestApproval(base, deps);
    expect(r).toMatchObject({ approvalId: 'ap-1', taskId: 'task-1', requestedBy: 'U1', actionClass: 'spend', channelId: 'C1', status: 'pending', expiresAt: 1_060_000 });
    expect(r.payloadHash).toBe(hashApprovalPayload({ budget: 50 }));
    expect(hashApprovalPayload({ a: 1, b: 2 })).toBe(hashApprovalPayload({ b: 2, a: 1 }));
  });

  it('rejects requests missing required fields', async () => {
    const { deps } = setup();
    await expect(requestApproval({ ...base, channelId: '' }, deps)).rejects.toThrow(/channelId/);
  });

  it('approve covers every call on the task for that class (task-scope reuse)', async () => {
    const { deps } = setup();
    const r = await requestApproval(base, deps);
    expect(await authorizeTaskAction({ taskId: 'task-1', actionClass: 'spend', actorUserId: 'bot' }, deps)).toEqual({ allowed: false, reason: 'no_approval' });
    expect((await decideApproval(r.approvalId, 'approve', 'U2', deps)).ok).toBe(true);
    for (const payload of [{ budget: 50 }, { budget: 75 }, { adset: 'x' }]) {
      expect(await authorizeTaskAction({ taskId: 'task-1', actionClass: 'spend', actorUserId: 'bot', payload }, deps)).toEqual({ allowed: true, approvalId: 'ap-1' });
    }
  });

  it('a different action class or task still needs its own approval', async () => {
    const { deps } = setup();
    const r = await requestApproval(base, deps);
    await decideApproval(r.approvalId, 'approve', 'U2', deps);
    expect(await authorizeTaskAction({ taskId: 'task-1', actionClass: 'publish', actorUserId: 'bot' }, deps)).toEqual({ allowed: false, reason: 'no_approval' });
    expect(await authorizeTaskAction({ taskId: 'task-2', actionClass: 'spend', actorUserId: 'bot' }, deps)).toEqual({ allowed: false, reason: 'no_approval' });
  });

  it('reject blocks execution and cannot be re-decided', async () => {
    const { deps } = setup();
    const r = await requestApproval(base, deps);
    expect((await decideApproval(r.approvalId, 'reject', 'U2', deps)).ok).toBe(true);
    expect(await authorizeTaskAction({ taskId: 'task-1', actionClass: 'spend', actorUserId: 'bot' }, deps)).toEqual({ allowed: false, reason: 'rejected' });
    expect(await decideApproval(r.approvalId, 'approve', 'U2', deps)).toEqual({ ok: false, reason: 'already_decided' });
  });

  describe('a rejection after an approval (ENG-3823)', () => {
    const call = { taskId: 'task-1', actionClass: 'spend' as const, actorUserId: 'bot' };
    async function answer(s: ReturnType<typeof setup>, decision: 'approve' | 'reject', over: Partial<typeof base> | { actionClass: 'publish' } = {}) {
      const r = await requestApproval({ ...base, ...over }, s.deps);
      expect((await decideApproval(r.approvalId, decision, 'U2', s.deps)).ok).toBe(true);
    }

    it('ends the earlier approval, and a newer approval counts again', async () => {
      const s = setup();
      await answer(s, 'approve');
      s.advance(1);
      await answer(s, 'reject');
      expect(await authorizeTaskAction(call, s.deps)).toEqual({ allowed: false, reason: 'rejected' });
      s.advance(1);
      await answer(s, 'approve');
      expect(await authorizeTaskAction(call, s.deps)).toEqual({ allowed: true, approvalId: 'ap-3' });
    });

    it('counts on equal times', async () => {
      const s = setup();
      await answer(s, 'approve');
      await answer(s, 'reject');
      expect(await authorizeTaskAction(call, s.deps)).toEqual({ allowed: false, reason: 'rejected' });
    });

    it('says rejected, not expired, when the ended approval has also run out', async () => {
      const s = setup();
      await answer(s, 'approve');
      s.advance(1);
      await answer(s, 'reject');
      s.advance(60_000);
      expect(await authorizeTaskAction(call, s.deps)).toEqual({ allowed: false, reason: 'rejected' });
    });

    it('leaves the approval alone when it is for another action class or task, or the new request has no answer yet', async () => {
      const s = setup();
      await answer(s, 'approve');
      s.advance(1);
      await answer(s, 'reject', { actionClass: 'publish' });
      await answer(s, 'reject', { taskId: 'task-2' });
      await requestApproval(base, s.deps);
      expect(await authorizeTaskAction(call, s.deps)).toEqual({ allowed: true, approvalId: 'ap-1' });
    });
  });

  it('expiry: cannot approve after expiry, and an approval stops covering once expired', async () => {
    const a = setup();
    const r1 = await requestApproval(base, a.deps);
    a.advance(60_000);
    expect(await decideApproval(r1.approvalId, 'approve', 'U2', a.deps)).toEqual({ ok: false, reason: 'expired' });

    const b = setup();
    const r2 = await requestApproval(base, b.deps);
    await decideApproval(r2.approvalId, 'approve', 'U2', b.deps);
    b.advance(59_999);
    expect((await authorizeTaskAction({ taskId: 'task-1', actionClass: 'spend', actorUserId: 'bot' }, b.deps)).allowed).toBe(true);
    b.advance(1);
    expect(await authorizeTaskAction({ taskId: 'task-1', actionClass: 'spend', actorUserId: 'bot' }, b.deps)).toEqual({ allowed: false, reason: 'expired' });
  });

  it('unknown approval id is not_found', async () => {
    const { deps } = setup();
    expect(await decideApproval('nope', 'approve', 'U2', deps)).toEqual({ ok: false, reason: 'not_found' });
  });

  it('audits request, decision and execution in order', async () => {
    const { deps, audit } = setup();
    const r = await requestApproval(base, deps);
    await decideApproval(r.approvalId, 'approve', 'U2', deps);
    await authorizeTaskAction({ taskId: 'task-1', actionClass: 'spend', actorUserId: 'bot', payload: { budget: 50 } }, deps);
    expect(audit.mock.calls.map((c) => c[0].action)).toEqual(['requested', 'approved', 'executed']);
    expect(audit.mock.calls[1][0]).toMatchObject({ actorUserId: 'U2', approvalId: 'ap-1', taskId: 'task-1' });
  });

  it('builds Block Kit request and decision payloads', async () => {
    const { deps } = setup();
    const r = await requestApproval(base, deps);
    const blocks = buildApprovalRequestBlocks(r, 'Launch campaign at $50/day');
    const actions = blocks.find((b) => b.type === 'actions') as { elements: Array<{ action_id: string; value: string }> };
    expect(actions.elements.map((e) => e.action_id)).toEqual([APPROVE_ACTION_ID, 'agentsuite_approval_reject']);
    expect(actions.elements.every((e) => e.value === 'ap-1')).toBe(true);
    const d = await decideApproval(r.approvalId, 'approve', 'U2', deps);
    if (!d.ok) throw new Error('expected ok');
    expect(JSON.stringify(buildApprovalDecisionBlocks(d.record))).toContain('Approved by <@U2>');
  });
});
