/**
 * ENG-3394: the pre-dispatch target guard, exercised through the REAL executePreparedTools
 * boundary with fake gateway ports and an in-memory conditional store.
 */
import { executePreparedTools, type ExecutePreparedToolsInput, type ToolDispatchPorts } from '../core/toolDispatch';
import { InMemoryTimeoutResumeStore, createTimeoutResumeGuard } from '../timeoutResumeGuard';
import type { TimeoutResumeIntent } from '../timeoutResume';

const ROOT = Date.parse('2026-12-14T10:00:00Z');
const at = (sec: number) => new Date(ROOT + sec * 1000).toISOString();

function call(id: string, name: string, args: Record<string, unknown>) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

function ports(executed: Array<{ name: string; args: any }>, results: Record<string, any> = {}): ToolDispatchPorts {
  return {
    evaluateAgentToolPolicy: () => ({ allowed: true, effect: 'write', flags: [] }) as any,
    validateAndRepairToolArgs: (i: any) => ({ status: 'valid', args: i.args }),
    getToolInputSchema: () => undefined,
    executeAgentToolThroughGateway: async (i) => {
      try {
        return { status: 'success', result: await i.execute(), durationMs: 1, policyDecision: i.policyDecision };
      } catch (error) {
        return { status: 'error', error, durationMs: 1, policyDecision: i.policyDecision };
      }
    },
    executePreparedAgentTool: async (i: any) => {
      executed.push({ name: i.toolName, args: i.args ?? i.functionArgs });
      const r = results[i.toolName];
      if (r instanceof Error) throw r;
      return r ?? { success: true, listId: `L-${executed.length + 200}` };
    },
    toolResultError: (r: any) => (r && r.success === false ? new Error(r.error || 'failed') : null),
    recordToolTelemetry: () => undefined,
    extractMinimalToolResult: (r: any) => r,
    extractToolContent: (r: any) => (typeof r === 'string' ? r : JSON.stringify(r)),
    formatToolError: (_n: string, m: string) => `ERR: ${m}`,
    uploadScreenshotToS3: async () => null,
    uploadFileToS3WithPath: async () => ({ success: true, key: 'k' }),
    buildCrmDataChangedPayload: () => null,
    crmDataChangedEvent: 'crm:data-changed',
  };
}

function input(calls: any[], p: ToolDispatchPorts, messages: any[] = []): ExecutePreparedToolsInput {
  return {
    toolCalls: calls, messages, toolCallsLedger: [], iteration: 0, agentRuntimeRunId: 'run', sessionId: 's1', userId: 'u1',
    llmModel: 'm', mockMode: false, isDelegatedAccess: false, hasAdminAccess: true, isInteractiveShare: false,
    adminSkillToolNames: [], publishedSkillsCount: 0, sessionAssociatedSkillIdsCount: 0, allowedToolNames: new Set(),
    toolResponseS3Threshold: 1e6, maxToolContentSize: 1e6, ports: p,
  };
}

const HISTORY = [
  { role: 'user', content: 'Create:\n1. Fintech CFOs\n2. Healthcare CIOs\n3. Retail CMOs\n4. Logistics COOs\n5. Edtech founders\n6. Insurance CTOs', timestamp: at(1) },
  { role: 'assistant', content: '', timestamp: at(5), tool_calls: [{ id: 'r1', function: { name: 'get_lead_lists', arguments: '{"limit":50}' } }] },
  { role: 'tool', tool_call_id: 'r1', name: 'get_lead_lists', content: '{"lists":[]}', timestamp: at(6) },
];

function armedAfterTwo(): TimeoutResumeIntent {
  return {
    chainId: 'c1', round: 2, status: 'active', rootAt: ROOT, startedAt: ROOT, updatedAt: ROOT, v: 2,
    writes: {
      a: { s: 'd', t: 'create_lead_list', k: 'create', e: ['fintech', 'cfo'], r: 1, id: 'L-101' },
      b: { s: 'd', t: 'create_lead_list', k: 'create', e: ['healthcare', 'cio'], r: 1, id: 'L-102' },
    },
  };
}

describe('timeout-resume guard at the dispatch boundary', () => {
  it('handoff after two of six: no replay of items 1–2 (even paraphrased); reads may run again (M4); the first write is item three', async () => {
    const store = new InMemoryTimeoutResumeStore({ s1: armedAfterTwo() });
    const guard = createTimeoutResumeGuard({ store, sessionId: 's1', scope: { chainId: 'c1', round: 2, chainStartMs: ROOT }, history: HISTORY });
    const executed: any[] = [];
    const p = { ...ports(executed), writeTargetGuard: guard };
    const msgs: any[] = [];
    await executePreparedTools(input([
      call('x1', 'create_lead_list', { name: 'CFOs — Fintech' }),
      call('x2', 'create_lead_list', { name: 'CIOs in healthcare' }),
      call('x3', 'get_lead_lists', { limit: 50 }),
      call('x4', 'create_lead_list', { name: 'Retail CMOs' }),
    ], p, msgs));
    expect(executed.map((e) => e.args?.name ?? e.name)).toEqual(['get_lead_lists', 'Retail CMOs']);
    const byId = Object.fromEntries(msgs.map((m) => [m.tool_call_id, String(m.content)]));
    expect(byId.x1).toMatch(/already completed/i);
    expect(byId.x1).toContain('L-101');
    expect(byId.x2).toContain('L-102');
    const after = await store.read('s1');
    const done = Object.values(after.intent!.writes!).filter((w) => w.r === 2 && w.s === 'd');
    expect(done).toHaveLength(1);
    expect(done[0].e).toEqual(expect.arrayContaining(['retail', 'cmo']));
    expect(done[0].id).toMatch(/^L-/);
  });

  // #4516 B2: only earlier rounds are enforced (rounds are single-claimed, so two workers never share one).
  it('a create done in round 2 is refused in round 3, even paraphrased', async () => {
    const store = new InMemoryTimeoutResumeStore({ s1: armedAfterTwo() });
    const g2 = createTimeoutResumeGuard({ store, sessionId: 's1', scope: { chainId: 'c1', round: 2, chainStartMs: ROOT }, history: HISTORY });
    const executed: any[] = [];
    await executePreparedTools(input([call('a', 'create_lead_list', { name: 'Retail CMOs' })], { ...ports(executed), writeTargetGuard: g2 }));
    await store.claimRound('s1', 'c1', 2, ROOT);
    const g3 = createTimeoutResumeGuard({ store, sessionId: 's1', scope: { chainId: 'c1', round: 3, chainStartMs: ROOT }, history: HISTORY });
    await executePreparedTools(input([call('b', 'create_lead_list', { name: 'CMOs for retail' })], { ...ports(executed), writeTargetGuard: g3 }));
    expect(executed).toHaveLength(1);
  });

  it('a repeated send to the same recipient with a reworded body is blocked', async () => {
    const store = new InMemoryTimeoutResumeStore({ s1: { ...armedAfterTwo(), writes: { m: { s: 'd', t: 'send_email', k: 'send', e: ['jane@acme.com'], r: 1, id: 'msg-1' } } } });
    const guard = createTimeoutResumeGuard({ store, sessionId: 's1', scope: { chainId: 'c1', round: 2, chainStartMs: ROOT }, history: HISTORY });
    const executed: any[] = [];
    await executePreparedTools(input([call('s', 'send_email', { action: 'send', to: 'JANE@acme.com', body: 'Following up, new words' })], { ...ports(executed), writeTargetGuard: guard }));
    expect(executed).toHaveLength(0);
  });

  it('an unresolved target in a resume round is refused with stop-and-ask and taints the chain', async () => {
    const store = new InMemoryTimeoutResumeStore({ s1: armedAfterTwo() });
    const guard = createTimeoutResumeGuard({ store, sessionId: 's1', scope: { chainId: 'c1', round: 2, chainStartMs: ROOT }, history: HISTORY });
    const executed: any[] = [];
    const msgs: any[] = [];
    await executePreparedTools(input([call('u', 'send_email', { body: 'to whom?' })], { ...ports(executed), writeTargetGuard: guard }, msgs));
    expect(executed).toHaveLength(0);
    expect(String(msgs[0].content)).toMatch(/ask the user/i);
    expect((await store.read('s1')).intent!.tainted).toBe(true);
  });

  it('a target whose earlier outcome is unknown stops and asks instead of retrying', async () => {
    const store = new InMemoryTimeoutResumeStore({ s1: { ...armedAfterTwo(), writes: { q: { s: 'u', t: 'create_lead_list', k: 'create', e: ['retail', 'cmo'], r: 1 } } } });
    const guard = createTimeoutResumeGuard({ store, sessionId: 's1', scope: { chainId: 'c1', round: 2, chainStartMs: ROOT }, history: HISTORY });
    const executed: any[] = [];
    const msgs: any[] = [];
    await executePreparedTools(input([call('r', 'create_lead_list', { name: 'Retail CMOs' })], { ...ports(executed), writeTargetGuard: guard }, msgs));
    expect(executed).toHaveLength(0);
    expect(String(msgs[0].content)).toMatch(/ask the user/i);
  });

  it('round 1 (the initial turn) records every write intent but does not refuse unresolved writes or repeated reads', async () => {
    const store = new InMemoryTimeoutResumeStore({ s1: { ...armedAfterTwo(), round: 1, writes: {} } });
    const guard = createTimeoutResumeGuard({ store, sessionId: 's1', scope: { chainId: 'c1', round: 1, chainStartMs: ROOT }, history: HISTORY });
    const executed: any[] = [];
    await executePreparedTools(input([
      call('a', 'create_lead_list', { name: 'Fintech CFOs' }),
      call('b', 'frobnicate_things', { x: 1 }),
      call('c', 'get_lead_lists', { limit: 50 }),
    ], { ...ports(executed), writeTargetGuard: guard }));
    expect(executed.map((e) => e.name)).toEqual(['create_lead_list', 'frobnicate_things', 'get_lead_lists']);
    const after = (await store.read('s1')).intent!;
    expect(Object.values(after.writes!).map((w) => [w.s, w.r])).toEqual([['d', 1]]);
    expect(after.tainted).toBe(true); // the unclassified write means this chain cannot safely resume
  });

  it('a clean write failure releases the target; an ambiguous one marks it unknown', async () => {
    const store = new InMemoryTimeoutResumeStore({ s1: { ...armedAfterTwo(), round: 1, writes: {} } });
    const guard = createTimeoutResumeGuard({ store, sessionId: 's1', scope: { chainId: 'c1', round: 1, chainStartMs: ROOT }, history: [{ role: 'user', content: 'Create:\n1. Alpha one\n2. Beta two', timestamp: at(1) }] });
    const invalid = Object.assign(new Error('bad args'), { status: 400 });
    const timeout = Object.assign(new Error('socket hang up'), { name: 'TimeoutError' });
    await executePreparedTools(input([call('a', 'create_lead_list', { name: 'Alpha one' })], { ...ports([], { create_lead_list: invalid }), writeTargetGuard: guard }));
    expect(Object.keys((await store.read('s1')).intent!.writes!)).toHaveLength(0);
    await executePreparedTools(input([call('b', 'create_lead_list', { name: 'Beta two' })], { ...ports([], { create_lead_list: timeout }), writeTargetGuard: guard }));
    expect(Object.values((await store.read('s1')).intent!.writes!).map((w) => w.s)).toEqual(['u']);
  });

  it('a guard for a superseded chain refuses writes in a resume round', async () => {
    const store = new InMemoryTimeoutResumeStore({ s1: { ...armedAfterTwo(), chainId: 'newer' } });
    const guard = createTimeoutResumeGuard({ store, sessionId: 's1', scope: { chainId: 'c1', round: 2, chainStartMs: ROOT }, history: HISTORY });
    const executed: any[] = [];
    await executePreparedTools(input([call('a', 'create_lead_list', { name: 'Retail CMOs' })], { ...ports(executed), writeTargetGuard: guard }));
    expect(executed).toHaveLength(0);
  });

  it('without a guard port the boundary behaves exactly as before (other callers unchanged)', async () => {
    const executed: any[] = [];
    await executePreparedTools(input([
      call('a', 'create_lead_list', { name: 'Fintech CFOs' }),
      call('b', 'get_lead_lists', { limit: 50 }),
    ], ports(executed)));
    expect(executed.map((e) => e.name)).toEqual(['create_lead_list', 'get_lead_lists']);
  });
});

it.each([1, 2])('no-list real dispatch allows current-round writes including failed writes in round %s', async round => {
  const store = new InMemoryTimeoutResumeStore({ s1: { ...armedAfterTwo(), round, writes: {} } });
  const history = [{ role: 'user', content: 'Research and create a lead list', timestamp: at(1) }];
  const guard = createTimeoutResumeGuard({ store, sessionId: 's1', scope: { chainId: 'c1', round, chainStartMs: ROOT }, history, log: () => {} });
  const executed: any[] = [];
  const failed = Object.assign(new Error('bad args'), { status: 400 });
  await executePreparedTools(input([
    call('a', 'send_email', { to: 'a@b.com' }),
    call('b', 'create_lead_list', { name: 'Market' }),
    call('c', 'unknown_action', {}),
  ], { ...ports(executed, { send_email: failed }), writeTargetGuard: guard }));
  expect(executed.map(e => e.name)).toEqual(['send_email', 'create_lead_list', 'unknown_action']);
  expect(store.peek('s1')!.tainted).toBe(true);
  expect(store.peek('s1')!.status).toBe('active');
});
