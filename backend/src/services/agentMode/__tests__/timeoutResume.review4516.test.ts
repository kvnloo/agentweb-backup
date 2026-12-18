/**
 * #4516 review regressions (B1–B4, M3–M7) for the portal timeout-resume chain.
 * Controller-level ones (M1, M2, arm-only-with-items) live in agentModeController.timeoutResume.test.ts.
 */
import { executePreparedTools, type ExecutePreparedToolsInput, type ToolDispatchPorts } from '../core/toolDispatch';
import { InMemoryTimeoutResumeStore, createTimeoutResumeGuard } from '../timeoutResumeGuard';
import {
  buildHandoffDirective,
  summarizeChainProgress,
  timeoutResumeOwnsTail,
  type TimeoutResumeIntent,
  type WriteEntry,
} from '../timeoutResume';
import { afterTimeoutResumeRound, type ChainDeps } from '../timeoutResumeChain';
import * as turnTimeBudget from '../../../utils/turnTimeBudget';
import { toPlainSynthesisMessages } from '../core/plainSynthesis';

const ROOT = Date.parse('2026-12-14T10:00:00Z');
const at = (sec: number) => new Date(ROOT + sec * 1000).toISOString();

function call(id: string, name: string, args: Record<string, unknown>) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

function ports(executed: Array<{ name: string; args: any }>): ToolDispatchPorts {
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
      return { success: true, id: `X-${executed.length}` };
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

const history = (request: string) => [{ role: 'user', content: request, timestamp: at(1) }];

function intentWith(writes: Record<string, WriteEntry>, over: Partial<TimeoutResumeIntent> = {}): TimeoutResumeIntent {
  return { chainId: 'c1', round: 2, status: 'active', rootAt: ROOT, startedAt: ROOT, updatedAt: ROOT, v: 5, writes, ...over };
}

/** Run `calls` through the real dispatch boundary in round `round` of chain c1; returns what executed + the refusals. */
async function dispatch(request: string, writes: Record<string, WriteEntry>, calls: any[], opts: { round?: number; store?: any } = {}) {
  const round = opts.round ?? 2;
  const store = opts.store ?? new InMemoryTimeoutResumeStore({ s1: intentWith(writes, { round }) });
  const guard = createTimeoutResumeGuard({ store, sessionId: 's1', scope: { chainId: 'c1', round, chainStartMs: ROOT, roundStartMs: ROOT + 60_000 }, history: history(request), log: () => undefined });
  const executed: Array<{ name: string; args: any }> = [];
  const msgs: any[] = [];
  await executePreparedTools(input(calls, { ...ports(executed), writeTargetGuard: guard }, msgs));
  const refused = Object.fromEntries(msgs.filter((m) => /was not run/.test(String(m.content))).map((m) => [m.tool_call_id, String(m.content)]));
  return { executed, refused, store };
}

const done = (t: string, k: WriteEntry['k'], e: string[], extra: Partial<WriteEntry> = {}): WriteEntry => ({ s: 'd', t, k, e, r: 1, ...extra });

// ---------------------------------------------------------------------------------------------
describe('B1: progress is read from history by position (assistant tool_calls carry no timestamp)', () => {
  const REQUEST = 'Create:\n1. Fintech CFOs\n2. Healthcare CIOs\n3. Retail CMOs';
  const messages = [
    { role: 'user', content: 'older', timestamp: at(-600) },
    { role: 'user', content: REQUEST, timestamp: at(1) },
    { role: 'assistant', content: '', tool_calls: [{ id: 'r1', function: { name: 'get_lead_lists', arguments: '{"limit":50}' } }] },
    { role: 'tool', tool_call_id: 'r1', name: 'get_lead_lists', content: '{"lists":[{"id":"L-old"}]}', metadata: { timestamp: at(6) } },
    { role: 'assistant', content: '', tool_calls: [{ id: 'r2', function: { name: 'get_lead_lists', arguments: '{"limit":10}' } }] },
    { role: 'tool', tool_call_id: 'r2', name: 'get_lead_lists', content: '{"lists":[{"id":"L-other"}]}' },
  ];
  it('carries the reads made in the chain, even without timestamps on the call or result', () => {
    const p = summarizeChainProgress(messages, undefined, ROOT);
    expect(p.originalRequest).toBe(REQUEST);
    expect(p.retrieved.map((r) => r.excerpt).join(' ')).toContain('L-old');
    expect(p.retrieved.map((r) => r.excerpt).join(' ')).toContain('L-other');
    expect(buildHandoffDirective(p)).toContain('L-other');
  });
  it('counts untimestamped reads after the round start as novel progress', () => {
    const later = [...messages, { role: 'user', content: '[SYSTEM] dir', timestamp: at(120), metadata: { kind: 'auto-continuation' } },
      { role: 'assistant', content: '', tool_calls: [{ id: 'r3', function: { name: 'get_leads', arguments: '{"list_id":"L-old"}' } }] },
      { role: 'tool', tool_call_id: 'r3', name: 'get_leads', content: '{"leads":[1]}' }];
    expect(summarizeChainProgress(later, undefined, ROOT).novelReadsSince(ROOT + 100_000)).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------
describe('B2: per-tool targets, enforced only against earlier rounds', () => {
  const LISTS = 'Create these lists:\n1. Q1 Fintech CFOs list\n2. Q1 Healthcare CFOs list\n3. Retail CMOs';

  it('a same-round repeat is not refused by this guard (only earlier rounds are enforced)', async () => {
    const r = await dispatch(LISTS, { a: done('create_lead_list', 'create', ['retail', 'cmo'], { r: 2, i: 3 } as any) }, [call('x', 'create_lead_list', { name: 'Retail CMOs' })]);
    expect(r.executed).toHaveLength(1);
  });

  it('Q1 Fintech CFOs list vs Q1 Healthcare CFOs list do not collide', async () => {
    const first = await dispatch(LISTS, {}, [call('a', 'create_lead_list', { name: 'Q1 Fintech CFOs list' })], { round: 1 });
    expect(first.executed).toHaveLength(1);
    const writes = (await first.store.read('s1')).intent.writes;
    const r = await dispatch(LISTS, writes, [call('b', 'create_lead_list', { name: 'Q1 Healthcare CFOs list' })]);
    expect(r.executed).toHaveLength(1);
  });

  it('a create of an item already created in an earlier round is refused, even paraphrased', async () => {
    const first = await dispatch(LISTS, {}, [call('a', 'create_lead_list', { name: 'Retail CMOs' })], { round: 1 });
    const writes = (await first.store.read('s1')).intent.writes;
    const r = await dispatch(LISTS, writes, [call('b', 'create_lead_list', { name: 'CMOs in retail' })]);
    expect(r.executed).toHaveLength(0);
    expect(r.refused.b).toMatch(/already/i);
  });

  it('an ambiguous create on a continuation stops and asks', async () => {
    const r = await dispatch('Make:\n1. Fintech CFOs\n2. Healthcare CFOs', {}, [call('a', 'create_lead_list', { name: 'CFOs' })]);
    expect(r.executed).toHaveLength(0);
    expect(r.refused.a).toMatch(/ask the user/i);
  });

  it('an unlisted write tool on a continuation stops and asks', async () => {
    const r = await dispatch(LISTS, {}, [call('a', 'create_campaign', { name: 'Retail CMOs' })]);
    expect(r.executed).toHaveLength(0);
    expect(r.refused.a).toMatch(/ask the user/i);
  });

  it('add_leads_to_list: the same list with different leads does not collide; the same lead again does', async () => {
    const first = await dispatch(LISTS, {}, [call('a', 'add_leads_to_list', { list_id: 'L-1', leads: [{ email: 'ann@a.com', name: 'Ann' }] })], { round: 1 });
    const writes = (await first.store.read('s1')).intent.writes;
    expect(Object.keys(writes)).toHaveLength(1);
    const other = await dispatch(LISTS, writes, [call('b', 'add_leads_to_list', { list_id: 'L-1', leads: [{ email: 'bob@b.com', name: 'Bob' }] })]);
    expect(other.executed).toHaveLength(1);
    const again = await dispatch(LISTS, writes, [call('c', 'add_leads_to_list', { list_id: 'L-1', leads: [{ email: 'ANN@a.com' }] })]);
    expect(again.executed).toHaveLength(0);
  });

  it('edits of different files, or of a different range of one sheet, do not collide; the same range does', async () => {
    const first = await dispatch(LISTS, {}, [
      call('a', 'update_knowledge_base_file', { taskId: 'T-1', fileName: 'a.md', content: 'x' }),
      call('b', 'update_google_sheet', { url_or_id: 'S-1', range: 'A1:B2', data: [['1']] }),
    ], { round: 1 });
    const writes = (await first.store.read('s1')).intent.writes;
    const r = await dispatch(LISTS, writes, [
      call('c', 'update_knowledge_base_file', { taskId: 'T-1', fileName: 'b.md', content: 'y' }),
      call('d', 'update_google_sheet', { url_or_id: 'S-1', range: 'C1:D2', data: [['2']] }),
      call('e', 'update_google_sheet', { url_or_id: 'S-1', range: 'A1:B2', data: [['3']] }),
    ]);
    expect(r.executed.map((e) => e.args?.fileName ?? e.args?.range)).toEqual(['b.md', 'C1:D2']);
    expect(Object.keys(r.refused)).toEqual(['e']);
  });

  it('an edit of a different field of the same object does not collide', async () => {
    const first = await dispatch(LISTS, {}, [call('a', 'update_google_doc', { url_or_id: 'D-1', content: 'v1' })], { round: 1 });
    const writes = (await first.store.read('s1')).intent.writes;
    const r = await dispatch(LISTS, writes, [call('b', 'update_google_doc', { url_or_id: 'D-1', content: 'v2', style_options: { compact: true } })]);
    expect(r.executed).toHaveLength(1);
  });

  it('a second Slack message to the same channel for another item does not collide', async () => {
    const REQ = 'Post these to #general:\n1. Fintech CFOs list is live\n2. Healthcare CIOs list is live';
    const first = await dispatch(REQ, {}, [call('a', 'slack_send_message', { channel_id: 'C1', text: 'Fintech CFOs list is live' })], { round: 1 });
    const writes = (await first.store.read('s1')).intent.writes;
    const r = await dispatch(REQ, writes, [call('b', 'slack_send_message', { channel_id: 'C1', text: 'Healthcare CIOs list is live!' })]);
    expect(r.executed).toHaveLength(1);
  });

  it('a shared cc does not collide; sibling email tools share recipients', async () => {
    const REQ = 'Email:\n1. ann@a.com\n2. bob@b.com';
    const first = await dispatch(REQ, {}, [call('a', 'send_email_from_sender', { to: 'ann@a.com', cc: 'boss@x.com', subject: 's' })], { round: 1 });
    const writes = (await first.store.read('s1')).intent.writes;
    const r = await dispatch(REQ, writes, [
      call('b', 'send_email_from_sender', { to: 'bob@b.com', cc: 'boss@x.com', subject: 's' }),
      call('c', 'email', { action: 'send', account_id: 'me@x.com', to: 'ANN@a.com', subject: 'again' }),
    ]);
    expect(r.executed.map((e) => e.args?.to)).toEqual(['bob@b.com']);
    expect(r.refused.c).toMatch(/already/i);
  });

  it('post_on_connected_account and publish_blog_article resolve to the item they publish', async () => {
    const REQ = 'Do these:\n1. Post the Fintech launch on LinkedIn\n2. Post the Healthcare launch on LinkedIn\n3. Publish blog: AI for Fintech CFOs\n4. Publish blog: AI for Healthcare CIOs';
    const first = await dispatch(REQ, {}, [
      call('a', 'post_on_connected_account', { platform: 'linkedin', content: 'Our Fintech launch is here' }),
      call('b', 'publish_blog_article', { title: 'AI for Fintech CFOs', description: 'd', hero_image_url: 'h', blog_html_url: 'u' }),
    ], { round: 1 });
    const writes = (await first.store.read('s1')).intent.writes;
    expect(Object.values(writes).map((w: any) => w.i).sort()).toEqual([1, 3]);
    const r = await dispatch(REQ, writes, [
      call('c', 'post_on_connected_account', { platform: 'linkedin', content: 'Our Healthcare launch is here' }),
      call('d', 'publish_blog_article', { title: 'AI for Healthcare CIOs', description: 'd', hero_image_url: 'h', blog_html_url: 'u' }),
      call('e', 'post_on_connected_account', { platform: 'linkedin', content: 'The Fintech launch, again' }),
    ]);
    expect(r.executed.map((e) => e.name)).toEqual(['post_on_connected_account', 'publish_blog_article']);
    expect(Object.keys(r.refused)).toEqual(['e']);
  });
});

// ---------------------------------------------------------------------------------------------
describe('B3: classification per action', () => {
  const REQ = 'Reach out:\n1. https://linkedin.com/in/ann\n2. https://linkedin.com/in/bob';
  it('linkedin_outreach get-profile is a read; a later invite to that profile still runs', async () => {
    const first = await dispatch(REQ, {}, [call('a', 'linkedin_outreach', { action: 'get-profile', profile_url: 'https://linkedin.com/in/ann' })], { round: 1 });
    const writes = (await first.store.read('s1')).intent.writes;
    expect(Object.keys(writes)).toHaveLength(0);
    const r = await dispatch(REQ, writes, [call('b', 'linkedin_outreach', { action: 'send-invite', profile_url: 'https://linkedin.com/in/ann' })]);
    expect(r.executed).toHaveLength(1);
  });
  it('a repeated invite to the same profile is refused', async () => {
    const first = await dispatch(REQ, {}, [call('a', 'linkedin_outreach', { action: 'send-invite', profile_url: 'https://linkedin.com/in/ann' })], { round: 1 });
    const r = await dispatch(REQ, (await first.store.read('s1')).intent.writes, [call('b', 'linkedin_outreach', { action: 'send_invite', profile_url: 'https://linkedin.com/in/ann' })]);
    expect(r.executed).toHaveLength(0);
  });
  it('the email tool search action is a read on a continuation', async () => {
    const r = await dispatch(REQ, {}, [call('a', 'email', { action: 'search', account_id: 'me@x.com', query: 'from:ann' })]);
    expect(r.executed).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
describe('B4: every done write is carried; one create cannot complete a compound item', () => {
  const REQ = 'Do this:\n1. Create a Fintech CFOs list and add 20 leads to it\n2. Retail CMOs';
  const messages = [{ role: 'user', content: REQ, timestamp: at(1) }];
  const writes = {
    a: done('create_lead_list', 'create', ['fintech', 'cfo', 'list'], { id: 'L-101', i: 1 } as any),
    b: done('update_google_doc', 'edit', ['D-9', 'field:content'], { id: 'D-9' }),
  };
  const p = summarizeChainProgress(messages, intentWith(writes), ROOT);
  it('a compound item stays remaining after only its create', () => {
    expect(p.remaining.map((r) => r.index)).toEqual([1, 2]);
  });
  it('the directive lists every done write, including one that matched no item', () => {
    const d = buildHandoffDirective(p);
    expect(d).toContain('L-101');
    expect(d).toContain('D-9');
  });
  it('the six-item handoff still starts at item three', () => {
    const six = 'Create:\n1. Fintech CFOs\n2. Healthcare CIOs\n3. Retail CMOs\n4. Logistics COOs\n5. Edtech founders\n6. Insurance CTOs';
    const q = summarizeChainProgress([{ role: 'user', content: six, timestamp: at(1) }], intentWith({
      a: done('create_lead_list', 'create', ['fintech', 'cfo'], { id: 'L-101' }),
      b: done('create_lead_list', 'create', ['healthcare', 'cio'], { id: 'L-102' }),
    }), ROOT);
    expect(buildHandoffDirective(q)).toMatch(/Start with item 3\b/);
  });
});

// ---------------------------------------------------------------------------------------------
describe('M3: wording inside a chain never asks the user to reply "continue"', () => {
  const state = { phase: 'final_synthesis' as const, elapsedMs: 0, remainingMs: 30_000, reserveMs: 0 };
  it('final-synthesis nudge, fallback and plain-synthesis instruction have a chain variant', () => {
    const nudge = (turnTimeBudget.buildTurnTimeBudgetNudge as any)(state, 'final_synthesis', { autoContinue: true });
    // never invites a "continue" reply (it may forbid asking for one)
    const invites = /(can|may|please|just) reply "continue"|reply "continue" (and|to)/i;
    expect(nudge).not.toMatch(invites);
    expect(nudge).not.toMatch(/remaining parts continue automatically/);
    const fallback = (turnTimeBudget as any).TURN_TIME_BUDGET_FALLBACK_CONTENT_AUTO_CONTINUE;
    expect(typeof fallback).toBe('string');
    expect(fallback).not.toMatch(/reply "continue"/);
    expect(fallback).not.toMatch(/continue automatically/);
    const plain = (toPlainSynthesisMessages as any)([{ role: 'user', content: 'x' }], { autoContinue: true });
    expect(plain[plain.length - 1].content).not.toMatch(invites);
    expect(plain[plain.length - 1].content).not.toMatch(/they continue automatically/);
  });
  it('outside a chain the wording is unchanged', () => {
    expect(turnTimeBudget.buildTurnTimeBudgetNudge(state, 'final_synthesis')).toMatch(/reply "continue"/);
    expect(turnTimeBudget.TURN_TIME_BUDGET_FALLBACK_CONTENT).toMatch(/reply "continue"/);
    const plain = toPlainSynthesisMessages([{ role: 'user', content: 'x' }]);
    expect(plain[plain.length - 1].content).toMatch(/reply "continue"/);
  });
});

// ---------------------------------------------------------------------------------------------
describe('M4: repeated reads are allowed on a continuation (verification polls)', () => {
  it('a read already made in an earlier round runs again', async () => {
    const REQ = 'Create:\n1. Fintech CFOs\n2. Healthcare CIOs';
    const store = new InMemoryTimeoutResumeStore({ s1: intentWith({}) });
    const hist = [...history(REQ),
      { role: 'assistant', content: '', timestamp: at(5), tool_calls: [{ id: 'r1', function: { name: 'get_lead_lists', arguments: '{"limit":50}' } }] },
      { role: 'tool', tool_call_id: 'r1', name: 'get_lead_lists', content: '{"lists":[]}', timestamp: at(6) }];
    const guard = createTimeoutResumeGuard({ store, sessionId: 's1', scope: { chainId: 'c1', round: 2, chainStartMs: ROOT, roundStartMs: ROOT + 60_000 }, history: hist, log: () => undefined });
    const executed: any[] = [];
    await executePreparedTools(input([call('a', 'get_lead_lists', { limit: 50 })], { ...ports(executed), writeTargetGuard: guard }));
    expect(executed).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
describe('M5: no new done write for two consecutive rounds stops the chain, even with new reads', () => {
  it('stops after round 2 when neither round 1 nor round 2 completed a write', async () => {
    const REQUEST = 'Create:\n1. Fintech CFOs\n2. Healthcare CIOs';
    const clock = { t: ROOT + 600_000 };
    const store = new InMemoryTimeoutResumeStore({ s1: intentWith({}, { round: 1, v: 0 }) });
    const messages: any[] = [{ role: 'user', content: REQUEST, timestamp: at(1) }];
    let n = 0;
    const addRead = () => {
      n += 1;
      messages.push({ role: 'assistant', content: '', tool_calls: [{ id: `r${n}`, function: { name: 'get_leads', arguments: JSON.stringify({ page: n }) } }] });
      messages.push({ role: 'tool', tool_call_id: `r${n}`, name: 'get_leads', content: `{"page":${n}}`, timestamp: new Date(clock.t).toISOString() });
    };
    addRead();
    const queue: Array<() => Promise<void>> = [];
    const rounds: number[] = [];
    const deps: ChainDeps = {
      store,
      readMessages: async () => messages,
      isEnabled: async () => true,
      creditsAllowed: async () => true,
      claimLock: () => true,
      releaseLock: () => undefined,
      roundTimeoutMs: 600_000,
      runRound: async ({ round, directive }) => {
        rounds.push(round);
        messages.push({ role: 'user', content: directive, timestamp: new Date(clock.t).toISOString(), metadata: { kind: 'auto-continuation' } });
        clock.t += 1000;
        addRead();
        clock.t += 600_000;
        return { timeout: 'soft' };
      },
      now: () => clock.t,
      schedule: (fn) => { queue.push(fn); },
      log: () => undefined,
    };
    await afterTimeoutResumeRound({ sessionId: 's1', userId: 'u1', chainId: 'c1', rootAtMs: ROOT }, 1, { timeout: 'soft' }, deps, ROOT);
    for (let i = 0; i < 10 && queue.length; i++) await queue.shift()!();
    expect(rounds).toEqual([2]);
    expect(store.peek('s1')!.stopReason).toBe('no_progress');
  });
});

// ---------------------------------------------------------------------------------------------
describe('M6: only a timeout-resume directive tail belongs to the chain', () => {
  it('a media continuation tail after the root is left to the media backstop', () => {
    const intent = intentWith({}, { status: 'stopped' });
    const media = [{ role: 'user', content: '[SYSTEM] This is an automatic continuation, not a message from the user — the previous turn paused only because it was approaching its per-response time limit.', timestamp: at(50), metadata: { kind: 'auto-continuation' } }];
    expect(timeoutResumeOwnsTail(intent, media)).toBe(false);
    const directive = buildHandoffDirective(summarizeChainProgress([{ role: 'user', content: 'Do:\n1. a b\n2. c d', timestamp: at(1) }], intent, ROOT));
    expect(timeoutResumeOwnsTail(intent, [{ role: 'user', content: directive, timestamp: at(50), metadata: { kind: 'auto-continuation' } }])).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
describe('M7: the guard fails closed when the store or the taint fails', () => {
  const REQ = 'Create:\n1. Fintech CFOs\n2. Healthcare CIOs';
  it('an unresolved write in round 1 is refused when the chain cannot be tainted', async () => {
    const store = new InMemoryTimeoutResumeStore({ s1: intentWith({}, { round: 1 }) });
    (store as any).taint = async () => { throw new Error('ddb down'); };
    const r = await dispatch(REQ, {}, [call('a', 'frobnicate_things', { x: 1 })], { round: 1, store });
    expect(r.executed).toHaveLength(0);
  });
  it('a write in round 1 is refused when the ledger cannot be read', async () => {
    const store = new InMemoryTimeoutResumeStore({ s1: intentWith({}, { round: 1 }) });
    (store as any).read = async () => { throw new Error('ddb down'); };
    const r = await dispatch(REQ, {}, [call('a', 'create_lead_list', { name: 'Fintech CFOs' })], { round: 1, store });
    expect(r.executed).toHaveLength(0);
  });
});
