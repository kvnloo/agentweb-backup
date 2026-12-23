/**
 * ENG-3394: plan-free continuation of a portal /generate turn that ran out of time.
 * Pure-logic contract: org opt-in, target resolution (incl. paraphrase), progress from
 * persisted history, the stop ladder, and the handoff directive.
 */
import {
  TIMEOUT_RESUME_MAX_ROUNDS,
  buildHandoffDirective,
  decideNextRound,
  extractRequestItems,
  findWriteConflict,
  isTimeoutResumeEnabledForOrg,
  isTimeoutResumeIntentLive,
  readCallKey,
  TIMEOUT_RESUME_DIRECTIVE_PREFIX,
  resolveWriteTarget,
  responseAsksUser,
  summarizeChainProgress,
  timeoutResumeOwnsTail,
  type DecideNextRoundInput,
  type TimeoutResumeIntent,
} from '../timeoutResume';

const ROOT = Date.parse('2026-12-14T10:00:00Z');
const at = (sec: number) => new Date(ROOT + sec * 1000).toISOString();

const SIX = [
  'Create these six lead lists for the Q1 push:',
  '1. Fintech CFOs',
  '2. Healthcare CIOs',
  '3. Retail CMOs',
  '4. Logistics COOs',
  '5. Edtech founders',
  '6. Insurance CTOs',
].join('\n');

function intent(over: Partial<TimeoutResumeIntent> = {}): TimeoutResumeIntent {
  return { chainId: 'c1', round: 1, status: 'active', rootAt: ROOT, startedAt: ROOT, updatedAt: ROOT, v: 0, writes: {}, ...over };
}

/** History after round 1 of the six-item request: two creates done, one read, then the time limit. */
function historyAfterTwoOfSix() {
  return [
    { role: 'user', content: 'earlier unrelated request', timestamp: at(-600) },
    { role: 'user', content: SIX, timestamp: at(1) },
    {
      role: 'assistant', content: '', timestamp: at(5),
      tool_calls: [{ id: 'r1', function: { name: 'get_lead_lists', arguments: '{"limit":50}' } }],
    },
    { role: 'tool', tool_call_id: 'r1', name: 'get_lead_lists', content: '{"lists":[{"id":"L-old","name":"Old"}]}', timestamp: at(6) },
    {
      role: 'assistant', content: '', timestamp: at(10),
      tool_calls: [{ id: 'w1', function: { name: 'create_lead_list', arguments: '{"name":"Fintech CFOs"}' } }],
    },
    { role: 'tool', tool_call_id: 'w1', name: 'create_lead_list', content: '{"success":true,"listId":"L-101"}', timestamp: at(12) },
    {
      role: 'assistant', content: '', timestamp: at(20),
      tool_calls: [{ id: 'w2', function: { name: 'create_lead_list', arguments: '{"name":"CIOs in Healthcare"}' } }],
    },
    { role: 'tool', tool_call_id: 'w2', name: 'create_lead_list', content: '{"success":true,"listId":"L-102"}', timestamp: at(22) },
    { role: 'assistant', content: 'Verified: two lists created. Still missing: four lists.', timestamp: at(30) },
  ];
}

function ledgerAfterTwoOfSix(): TimeoutResumeIntent {
  return intent({
    writes: {
      a: { s: 'd', t: 'create_lead_list', k: 'create', e: ['fintech', 'cfo'], r: 1, id: 'L-101' },
      b: { s: 'd', t: 'create_lead_list', k: 'create', e: ['cio', 'healthcare'], r: 1, id: 'L-102' },
    },
  });
}

describe('isTimeoutResumeEnabledForOrg — org opt-in, default off', () => {
  it('is off for a missing org, an org without the field, and an org that set it false', () => {
    expect(isTimeoutResumeEnabledForOrg(undefined)).toBe(false);
    expect(isTimeoutResumeEnabledForOrg({})).toBe(false);
    expect(isTimeoutResumeEnabledForOrg({ portalTimeoutResumeEnabled: false })).toBe(false);
  });
  it('is on only for an explicit true', () => {
    expect(isTimeoutResumeEnabledForOrg({ portalTimeoutResumeEnabled: true })).toBe(true);
    expect(isTimeoutResumeEnabledForOrg({ portalTimeoutResumeEnabled: 'true' as any })).toBe(false);
  });
});

describe('extractRequestItems', () => {
  it('reads an ordered numbered list', () => {
    expect(extractRequestItems(SIX)).toEqual([
      'Fintech CFOs', 'Healthcare CIOs', 'Retail CMOs', 'Logistics COOs', 'Edtech founders', 'Insurance CTOs',
    ]);
  });
  it('reads bullets', () => {
    expect(extractRequestItems('Email these:\n- jane@acme.com\n- bob@beta.io')).toEqual(['jane@acme.com', 'bob@beta.io']);
  });
  it('returns null when the work cannot be enumerated (no clear unfinished work)', () => {
    expect(extractRequestItems('Research our competitors and write a summary')).toBeNull();
    expect(extractRequestItems('1. only one item')).toBeNull();
    expect(extractRequestItems(undefined)).toBeNull();
  });
});

describe('resolveWriteTarget', () => {
  it('keys a create by the request item it names, so a paraphrase resolves to the same target', () => {
    const items = extractRequestItems(SIX);
    const a = resolveWriteTarget('create_lead_list', { name: 'Healthcare CIOs' }, items);
    const b = resolveWriteTarget('create_lead_list', { name: 'CIOs in healthcare' }, items);
    expect(a.kind).toBe('create');
    expect((b as any).item).toBe(2);
    expect(findWriteConflict(b, { x: { s: 'd', t: 'create_lead_list', k: 'create', e: (a as any).entities, r: 1, f: 'lead_list', i: 2 } })?.entry.s).toBe('d');
  });
  it('keys a send by its recipient regardless of the message body', () => {
    const a = resolveWriteTarget('send_email', { action: 'send', to: 'Jane@Acme.com', subject: 'Hi', body: 'v1' });
    const b = resolveWriteTarget('send_email', { action: 'send', to: 'jane@acme.com', subject: 'Hello there', body: 'totally different' });
    expect(a.kind).toBe('send');
    expect(findWriteConflict(b, { x: { s: 'd', t: 'send_email', k: 'send', e: (a as any).entities, r: 1 } })).not.toBeNull();
  });
  it('keys an edit by every target id and the fields it changes (#4516 B2)', () => {
    const a = resolveWriteTarget('update_lead', { list_id: 'LL', lead_id: 'L-9', updates: { status: 'won' } });
    const same = resolveWriteTarget('update_lead', { list_id: 'LL', lead_id: 'L-9', updates: { status: 'lost' } });
    const otherField = resolveWriteTarget('update_lead', { list_id: 'LL', lead_id: 'L-9', updates: { notes: 'reworded' } });
    const ledger = { x: { s: 'd' as const, t: 'update_lead', k: 'edit' as const, e: (a as any).entities, r: 1, f: 'lead' } };
    expect(a.kind).toBe('edit');
    expect(findWriteConflict(same, ledger)).not.toBeNull();
    expect(findWriteConflict(otherField, ledger)).toBeNull();
    expect(findWriteConflict(resolveWriteTarget('update_lead', { list_id: 'LL', lead_id: 'L-10', updates: { status: 'won' } }), ledger)).toBeNull();
  });
  it('is unresolved when the target cannot be named, or for an unclassified write', () => {
    expect(resolveWriteTarget('send_email', { body: 'hi' }).kind).toBe('unresolved');
    expect(resolveWriteTarget('update_lead', { status: 'won' }).kind).toBe('unresolved');
    expect(resolveWriteTarget('create_lead_list', {}).kind).toBe('unresolved');
    expect(resolveWriteTarget('frobnicate_things', { a: 1 }).kind).toBe('unresolved');
  });
  it('treats reads and session bookkeeping as exempt', () => {
    expect(resolveWriteTarget('get_lead_lists', {}).kind).toBe('read');
    expect(resolveWriteTarget('ask_user_question', { question: 'x' }).kind).toBe('exempt');
  });
  it('read keys are argument-exact', () => {
    expect(readCallKey('get_lead_lists', { limit: 50 })).toBe(readCallKey('get_lead_lists', { limit: 50 }));
    expect(readCallKey('get_lead_lists', { limit: 50 })).not.toBe(readCallKey('get_lead_lists', { limit: 50, cursor: 'n' }));
  });
});

describe('summarizeChainProgress — handoff after two of six', () => {
  const progress = summarizeChainProgress(historyAfterTwoOfSix(), ledgerAfterTwoOfSix(), ROOT);

  it('carries the original request, not an earlier message', () => {
    expect(progress.originalRequest).toBe(SIX);
    expect(progress.userInputSinceRoot).toBe(false);
  });
  it('maps completed IDs to the items they finished (paraphrased create included)', () => {
    expect(progress.completed.map((c) => [c.index, c.id])).toEqual([[1, 'L-101'], [2, 'L-102']]);
  });
  it('lists the remaining items in order, starting at item three', () => {
    expect(progress.remaining.map((r) => r.index)).toEqual([3, 4, 5, 6]);
    expect(progress.remaining[0].text).toBe('Retail CMOs');
  });
  it('carries retrieved read data', () => {
    expect(progress.retrieved).toEqual([expect.objectContaining({ tool: 'get_lead_lists', excerpt: expect.stringContaining('L-old') })]);
    expect(progress.novelReadsSince(ROOT)).toBe(1);
    expect(progress.novelReadsSince(ROOT + 60_000)).toBe(0);
  });
  it('flags a real user message after the root as user input', () => {
    const h = [...historyAfterTwoOfSix(), { role: 'user', content: 'actually stop', timestamp: at(40) }];
    expect(summarizeChainProgress(h, ledgerAfterTwoOfSix(), ROOT).userInputSinceRoot).toBe(true);
  });
  it('does not count our own auto-continuation directive as user input', () => {
    const h = [...historyAfterTwoOfSix(), { role: 'user', content: '[SYSTEM] ...', timestamp: at(40), metadata: { kind: 'auto-continuation' } }];
    expect(summarizeChainProgress(h, ledgerAfterTwoOfSix(), ROOT).userInputSinceRoot).toBe(false);
  });
  it('counts only this round as novel progress', () => {
    const roundTwo = ledgerAfterTwoOfSix();
    roundTwo.writes!.c = { s: 'd', t: 'create_lead_list', k: 'create', e: ['retail', 'cmo'], r: 2, id: 'L-103' };
    const p = summarizeChainProgress(historyAfterTwoOfSix(), roundTwo, ROOT);
    expect(p.completedInRound(2)).toBe(1);
    expect(p.completedInRound(3)).toBe(0);
  });
});

describe('buildHandoffDirective', () => {
  const directive = buildHandoffDirective(summarizeChainProgress(historyAfterTwoOfSix(), ledgerAfterTwoOfSix(), ROOT));
  it('is a hidden [SYSTEM] directive with the original request, completed IDs, data, ordered remaining items and the next item', () => {
    expect(directive.startsWith('[SYSTEM]')).toBe(true);
    expect(directive).toContain('Fintech CFOs');
    expect(directive).toContain('L-101');
    expect(directive).toContain('L-102');
    expect(directive).toContain('L-old');
    const remainingAt = ['3. Retail CMOs', '4. Logistics COOs', '5. Edtech founders', '6. Insurance CTOs'].map((s) => directive.indexOf(s));
    expect(remainingAt.every((i) => i > 0)).toBe(true);
    expect([...remainingAt].sort((a, b) => a - b)).toEqual(remainingAt);
    expect(directive).toMatch(/Start with item 3\b/);
  });

  it('a request with no list: tells the model not to write a second summary when nothing is left, and still never asks for "continue"', () => {
    const noList = buildHandoffDirective(summarizeChainProgress([
      { role: 'user', content: 'Write a briefing on heat adaptation for Lisbon, Rome and Athens, one search each, then send a short summary.', timestamp: at(1) },
      {
        role: 'assistant', content: '', timestamp: at(5),
        tool_calls: [{ id: 's1', function: { name: 'you_search_web', arguments: '{"query":"Lisbon heat plan"}' } }],
      },
      { role: 'tool', tool_call_id: 's1', name: 'you_search_web', content: '{"results":[]}', timestamp: at(6) },
    ], intent(), ROOT));
    expect(noList).toContain('Continue the unfinished work from the saved evidence above without restarting the request.');
    expect(noList).toMatch(/If nothing is left to do, do not repeat earlier work or write a second summary of it/);
    expect(noList).toMatch(/if you already gave the closing reply the request asked for, say in one line that everything is done; otherwise give only that closing reply/);
    expect(noList).toContain('Do not ask the user to reply "continue".');
  });

  it('a request with a list: research-only items already answered in the chat are not redone or re-summarised, and the remaining items are still worked in order', () => {
    expect(directive).toMatch(/An item that only needed reading or research may already be answered earlier in this chat: do not redo it or write a second summary of it, and carry on with the other remaining items in order; give the closing reply the request asked for only after the last one\./);
    expect(directive).toMatch(/This never applies to creating, editing or sending: those are done only if listed above under Already completed or Every write already done, and for a partly done item you finish only its missing part\./);
    // The ordered remaining items, the next item and the no-"continue" rule are still there.
    expect(directive).toMatch(/Start with item 3\b/);
    expect(directive).toContain('Do not ask the user to reply "continue".');
  });

  it('a read-only list has no "Already completed" section, so the write rule must not depend on one', () => {
    const readOnly = buildHandoffDirective(summarizeChainProgress([
      { role: 'user', content: 'Brief me on each city:\n1. Lisbon\n2. Rome\n3. Athens', timestamp: at(1) },
      {
        role: 'assistant', content: '', timestamp: at(5),
        tool_calls: [{ id: 's1', function: { name: 'you_search_web', arguments: '{"query":"Lisbon heat plan"}' } }],
      },
      { role: 'tool', tool_call_id: 's1', name: 'you_search_web', content: '{"results":[]}', timestamp: at(6) },
    ], intent(), ROOT));
    expect(readOnly).not.toContain('Already completed — do NOT repeat');
    expect(readOnly).toMatch(/Remaining items, in order:/);
    expect(readOnly).toMatch(/carry on with the other remaining items in order/);
    // It names "Every write already done" too, so the rule never points at a section that is absent.
    expect(readOnly).toMatch(/listed above under Already completed or Every write already done/);
  });

  it('a partly done compound item stays a remaining item marked "partly done", next to the new sentence', () => {
    const compound = buildHandoffDirective(summarizeChainProgress([
      { role: 'user', content: 'Do these:\n1. Create a lead list for Acme and add its leads\n2. Research Globex pricing', timestamp: at(1) },
      {
        role: 'assistant', content: '', timestamp: at(10),
        tool_calls: [{ id: 'w1', function: { name: 'create_lead_list', arguments: '{"name":"Acme"}' } }],
      },
      { role: 'tool', tool_call_id: 'w1', name: 'create_lead_list', content: '{"success":true,"listId":"L-9"}', timestamp: at(12) },
    ], intent({ writes: { a: { s: 'd', t: 'create_lead_list', k: 'create', e: ['acme'], r: 1, id: 'L-9' } } }), ROOT));
    expect(compound).toContain('Every write already done in this request');
    expect(compound).toMatch(/1\. Create a lead list for Acme and add its leads \(partly done — finish only the missing part\)/);
    expect(compound).not.toContain('Already completed — do NOT repeat');
    expect(compound).toMatch(/for a partly done item you finish only its missing part/);
  });
});

describe('decideNextRound — the stop ladder', () => {
  const base: DecideNextRoundInput = {
    enabled: true, round: 1, timeout: 'soft', cancelled: false, userInputSinceRoot: false, pausedBySessionLimit: false,
    asksUser: false, intent: 'ok', tainted: false, itemsKnown: true, remaining: 4, novelProgress: true, creditsAllowed: true, errored: false,
  };
  it('continues on a soft or hard timeout with real progress and clear unfinished work', () => {
    expect(decideNextRound(base)).toEqual({ action: 'continue' });
    expect(decideNextRound({ ...base, timeout: 'hard' })).toEqual({ action: 'continue' });
  });
  it.each([
    ['disabled', { enabled: false }],
    ['unknown_state', { intent: 'missing' as const }],
    ['unknown_state', { itemsKnown: false }],
    ['user_input', { userInputSinceRoot: true }],
    ['cancelled', { cancelled: true }],
    ['session_limit', { pausedBySessionLimit: true }],
    ['question_or_approval', { asksUser: true }],
    ['unresolved_target', { tainted: true }],
    ['done', { remaining: 0 }],
    ['not_timed_out', { timeout: null }],
    ['no_progress', { novelProgress: false }],
    ['fuse', { round: TIMEOUT_RESUME_MAX_ROUNDS }],
    ['org_credits', { creditsAllowed: false }],
    ['error', { errored: true }],
  ])('stops: %s', (reason, over) => {
    expect(decideNextRound({ ...base, ...(over as Partial<DecideNextRoundInput>) })).toEqual({ action: 'stop', reason });
  });
  it('the fuse is 100 rounds', () => {
    expect(TIMEOUT_RESUME_MAX_ROUNDS).toBe(100);
    expect(decideNextRound({ ...base, round: 99 })).toEqual({ action: 'continue' });
  });
});

describe('responseAsksUser', () => {
  it('detects a question deck, an approval deck, a halt, and a closing question', () => {
    expect(responseAsksUser({ pendingApprovalDeck: { deckId: 'd' } })).toBe(true);
    expect(responseAsksUser({ toolCalls: [{ name: 'ask_user_question' }] })).toBe(true);
    expect(responseAsksUser({ toolCalls: [{ name: 'x', result: { requiresApproval: true } }] })).toBe(true);
    expect(responseAsksUser({ content: 'Done two.\nWhich segment should I do next?' })).toBe(true);
    expect(responseAsksUser({ content: 'Verified: two lists created. Still missing: four.' })).toBe(false);
  });
});

describe('intent liveness and tail ownership', () => {
  it('a live active intent owns a dangling auto-continuation tail; stale or stopped intents do not', () => {
    const tail = [{ role: 'user', content: `${TIMEOUT_RESUME_DIRECTIVE_PREFIX} ...`, timestamp: at(50), metadata: { kind: 'auto-continuation' } }];
    expect(isTimeoutResumeIntentLive(intent(), ROOT + 60_000)).toBe(true);
    expect(isTimeoutResumeIntentLive(intent({ status: 'stopped' }), ROOT + 60_000)).toBe(false);
    expect(isTimeoutResumeIntentLive(intent(), ROOT + 31 * 60_000)).toBe(false);
    expect(timeoutResumeOwnsTail(intent({ status: 'stopped' }), tail)).toBe(true);
    expect(timeoutResumeOwnsTail(undefined, tail)).toBe(false);
    expect(timeoutResumeOwnsTail(intent({ rootAt: ROOT + 100_000 }), tail)).toBe(false);
  });
});
