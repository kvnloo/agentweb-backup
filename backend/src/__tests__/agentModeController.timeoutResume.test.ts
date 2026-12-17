/**
 * ENG-3394: portal /generate wiring of the timeout-resume chain.
 *
 * Through the real generateResponse handler (worker, DB and progress mocked, the session-intent store
 * replaced by the in-memory one with the same conditional semantics):
 *  - an org that has not opted in runs exactly as before: no chain armed, no scope sent to the worker;
 *  - an opted-in org's soft-timed-out turn after real progress resumes as a hidden auto-continuation
 *    round that starts at the first unfinished item, carries the chain scope, and gets its own deadline;
 *  - Stop ends a live chain.
 */
import { Request, Response } from 'express';
import { io } from '../server';

jest.mock('../services/chatbotService', () => ({
  chatbotDb: {
    createChatSession: jest.fn(),
    getChatSession: jest.fn(),
    getChatSessionRecord: jest.fn(),
    updateSessionLlmModel: jest.fn(),
    addMessageToSession: jest.fn(),
    addMessagesToSession: jest.fn(),
    updateSessionTitle: jest.fn(),
    getMessagesFromMessagesTable: jest.fn(),
  },
  updateTaskExecutionStatus: jest.fn(),
}));
jest.mock('../services/emailService', () => ({ emailService: { sendOncallAlert: jest.fn().mockResolvedValue(undefined) } }));
jest.mock('../services/generateMarketingResponseWorkerService', () => ({
  generateMarketingResponseWorkerService: { runInWorker: jest.fn(), cancelSession: jest.fn() },
}));
jest.mock('../services/agentModeService', () => ({
  agentModeService: {
    default_model: 'gpt-5-chat-2',
    getDefaultModel: jest.fn().mockResolvedValue('gpt-5-chat-2'),
    getReportsModel: jest.fn().mockResolvedValue('gpt-5-chat-2'),
    getCustomerSupportDefaultModel: jest.fn().mockResolvedValue('gpt-5-chat-2'),
    getSupportedModels: jest.fn().mockResolvedValue(['gpt-5-chat-2']),
    resolveGenerationModel: jest.fn((model: string) => ({ model, fellBack: false, requestedModel: model })),
    generateSessionTitle: jest.fn().mockResolvedValue('Test Title'),
    getMarketingSystemPrompt: jest.fn().mockResolvedValue('System prompt'),
    generateDiagnosticMessage: jest.fn().mockResolvedValue(null),
    getSkillsForDisplay: jest.fn().mockResolvedValue([]),
  },
  AgentModeService: jest.fn(),
}));
jest.mock('../services/llmUsagePolicyResolverService', () => ({
  getEffectiveLlmUsagePolicy: jest.fn().mockResolvedValue({
    billingUserId: 'user-owner', policy: null, costUsedMicroUsd: 0, tokenUsed: 0,
    mode: { usageMode: 'full_choice', reason: 'no_policy' },
  }),
}));
jest.mock('../services/tokenUsageService', () => ({
  checkTokenUsage: jest.fn().mockResolvedValue({
    allowed: true, warning: false, used: 0, allowance: null, bonus: 0, effectiveAllowance: null, percentUsed: 0, month: '2026-12',
  }),
}));
jest.mock('../utils/sseProgress', () => ({
  progressStore: { delete: jest.fn() },
  emitProgress: jest.fn(),
  hasActiveProgress: jest.fn().mockReturnValue(false),
  requestCancel: jest.fn(),
  clearCancel: jest.fn(),
  isCancelled: jest.fn().mockReturnValue(false),
  registerProgressCallback: jest.fn().mockReturnValue(() => {}),
  getLatestProgress: jest.fn().mockReturnValue(null),
  markProgressComplete: jest.fn(),
}));
jest.mock('../services/workPlanService', () => ({ workPlanService: { getWorkPlan: jest.fn().mockResolvedValue(null) } }));
jest.mock('../services/skillService', () => ({ skillService: { getInstalledSkills: jest.fn().mockResolvedValue([]) } }));
jest.mock('../services/subscriptionService', () => ({ getAllowedSkills: jest.fn().mockResolvedValue([]) }));
jest.mock('../utils/agentModeAlerts', () => ({ sendAgentModeOncallAlert: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../utils/agentModeErrors', () => ({
  ...jest.requireActual('../utils/agentModeErrors'),
  isContextLimitError: jest.fn().mockReturnValue(false),
  isSessionLimitError: jest.fn().mockReturnValue(false),
  isTransientLLMError: jest.fn().mockReturnValue(false),
  isWorkerShutdownError: jest.fn().mockReturnValue(false),
  isProviderNoEndpointsError: jest.fn().mockReturnValue(false),
}));
jest.mock('../server', () => ({ io: { to: jest.fn(() => ({ emit: jest.fn() })) } }));
const mockCron = { enabled: true };
jest.mock('../utils/instanceState', () => ({
  ...jest.requireActual('../utils/instanceState'),
  isCronEnabled: () => mockCron.enabled,
}));

jest.mock('../services/agentMode/sessionActiveRunGuardInstance', () => ({
  sessionActiveRunGuard: { claim: jest.fn(async () => ({ status: 'skipped' })), hasLiveRunElsewhere: jest.fn(async () => false) },
}));
import { sessionActiveRunGuard } from '../services/agentMode/sessionActiveRunGuardInstance';
import { createSessionActiveRunGuard } from '../services/agentMode/sessionActiveRunGuard';

const mockStoreBox: { store: any } = { store: undefined };
jest.mock('../services/agentMode/timeoutResumeGuard', () => {
  const actual = jest.requireActual('../services/agentMode/timeoutResumeGuard');
  return { ...actual, productionTimeoutResumeStore: jest.fn(async () => mockStoreBox.store) };
});

import { agentModeController, activeSessionGenerations, reconcileTimeoutResumeRounds } from '../controllers/agentModeController';
import { cronJobRegistry } from '../utils/cronJobRegistry';
import { TIMEOUT_RESUME_INSTANCE_ID } from '../services/agentMode/timeoutResumeRecovery';
import { chatbotDb } from '../services/chatbotService';
import { generateMarketingResponseWorkerService } from '../services/generateMarketingResponseWorkerService';
import { userDb, orgDb } from '../services/db';
import { createTimeoutResumeGuard, InMemoryTimeoutResumeStore } from '../services/agentMode/timeoutResumeGuard';
import { contentTokens, TIMEOUT_RESUME_OWNER_ALLOWLIST } from '../services/agentMode/timeoutResume';
import { isPersonTurn, resetPersonTurns } from '../services/personTurnMarker';

/** the static owner allowlist (#4516: no env gate) */
const ownerAllowlist = TIMEOUT_RESUME_OWNER_ALLOWLIST as Set<string>;
// The shipped pilot owners must not leak into these tests, which model their own owners one at a time.
const SHIPPED_OWNERS = [...ownerAllowlist];
beforeAll(() => { ownerAllowlist.clear(); });
afterAll(() => { SHIPPED_OWNERS.forEach((id) => ownerAllowlist.add(id)); });

const mockChatbotDb = chatbotDb as jest.Mocked<typeof chatbotDb>;
const mockWorker = generateMarketingResponseWorkerService as jest.Mocked<typeof generateMarketingResponseWorkerService>;

const ownerId = 'user-owner';
const sessionId = 'session-timeout-resume';
const ITEMS = ['Fintech CFOs', 'Healthcare CIOs', 'Retail CMOs', 'Logistics COOs', 'Insurance CTOs', 'Energy CEOs'];
const REQUEST = `Create these six lead lists:\n${ITEMS.map((t, i) => `${i + 1}. ${t}`).join('\n')}`;

let messages: any[] = [];

const makeReq = () => ({
  user: { userId: ownerId },
  body: { sessionId, userMessage: REQUEST, llmModel: 'gpt-5-chat-2', attachments: [] },
  method: 'POST', path: '/api/agent-mode/generate', ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' }, on: jest.fn(),
} as unknown as Request);

const makeRes = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = jest.fn((code: number) => { res.statusCode = code; return res; });
  res.json = jest.fn((payload: any) => { res.body = payload; return res; });
  return res as Response & { statusCode: number; body: any };
};

const result = (extra: Record<string, unknown> = {}) => ({
  content: 'Progress so far.', toolCalls: [], knowledgeBaseQueries: [], sources: [], responseMessages: [], ...extra,
});

/** What the in-worker guard records when it completes item `i` (create, done, with the new id). */
function recordDone(i: number, round: number) {
  const intent = mockStoreBox.store.peek(sessionId);
  intent.writes[`k${i}`] = { s: 'd', t: 'create_lead_list', k: 'create', e: contentTokens(ITEMS[i]), r: round, id: `L-${101 + i}` };
}

async function until(cond: () => boolean, max = 200) {
  for (let i = 0; i < max && !cond(); i++) await new Promise((r) => setImmediate(r));
  expect(cond()).toBe(true);
}

function setOrgOptIn(enabled: boolean | undefined) {
  jest.spyOn(userDb, 'getUserById').mockResolvedValue({ userId: ownerId, orgId: 'org-1' } as any);
  jest.spyOn(orgDb, 'getOrgById').mockResolvedValue({ orgId: 'org-1', ...(enabled === undefined ? {} : { portalTimeoutResumeEnabled: enabled }) } as any);
}

describe('ENG-3394: portal /generate timeout resume', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockWorker.runInWorker.mockReset();
    (sessionActiveRunGuard.claim as jest.Mock).mockReset().mockResolvedValue({ status: 'skipped' });
    ownerAllowlist.add(ownerId); // M1: the cheap default-off gate
    activeSessionGenerations.clear();
    mockCron.enabled = true;
    mockStoreBox.store = new InMemoryTimeoutResumeStore();
    messages = [];
    const session = () => ({
      sessionId, userId: ownerId, title: 'Lists', messages, timeoutResume: mockStoreBox.store.peek(sessionId),
      createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', portalType: 'agent', pageIdentifier: 'agent-mode', llmModel: 'gpt-5-chat-2',
    });
    mockChatbotDb.getChatSession.mockImplementation(async () => session() as any);
    (mockChatbotDb as any).getChatSessionRecord.mockImplementation(async () => session());
    (mockChatbotDb as any).getMessagesFromMessagesTable.mockImplementation(async () => messages);
    mockChatbotDb.addMessageToSession.mockImplementation(async (_sid: string, m: any) => { messages.push(m); return session() as any; });
    mockChatbotDb.addMessagesToSession.mockResolvedValue(undefined as any);
    mockChatbotDb.updateSessionTitle.mockResolvedValue(undefined as any);
    mockChatbotDb.updateSessionLlmModel.mockResolvedValue(session() as any);
  });

  afterEach(() => { ownerAllowlist.delete(ownerId); jest.restoreAllMocks(); });

  it('ENG-3401: /generate marks whether a person in the app started the turn; an MCP self-call on the same session clears it', async () => {
    setOrgOptIn(false); ownerAllowlist.delete(ownerId);
    resetPersonTurns();
    mockWorker.runInWorker.mockResolvedValue(result() as any);
    await agentModeController.generateResponse(makeReq(), makeRes());
    expect(isPersonTurn(sessionId)).toBe(true);
    activeSessionGenerations.clear();
    const selfCall = Object.assign(makeReq(), { isSelfCall: true });
    await agentModeController.generateResponse(selfCall, makeRes());
    expect(mockWorker.runInWorker).toHaveBeenCalledTimes(2);
    expect(isPersonTurn(sessionId)).toBe(false);
  });


  it.each(['recent', 'expired', 'future', 'missing', 'done'] as const)('small fix3 stored stopped user_input context has bounded lifetime: %s', async age => {
    setOrgOptIn(false); ownerAllowlist.delete(ownerId);
    const now = Date.now(); jest.spyOn(Date, 'now').mockReturnValue(now);
    mockStoreBox.store = new InMemoryTimeoutResumeStore({ [sessionId]: {
      chainId: 'prior', round: 2, status: 'stopped', stopReason: age === 'done' ? 'done' : 'user_input',
      rootAt: now - 1000, startedAt: now - 1000, v: 0,
      updatedAt: age === 'missing' ? undefined : now + (age === 'future' ? 1 : age === 'expired' ? -30 * 60 * 1000 - 1 : -30 * 60 * 1000),
    } as any });
    mockWorker.runInWorker.mockResolvedValue(result() as any);
    await agentModeController.generateResponse(makeReq(), makeRes());
    const content = (mockWorker.runInWorker.mock.calls[0][0] as any).messageContent;
    if (age === 'recent') {
      expect(content).toMatch(/earlier action may still finish/i);
      expect(content).toMatch(/not.*(?:consent|approval)/i);
    } else expect(content).not.toMatch(/earlier action may still finish/i);
  });

  it.each(['off', 'fail-open', 'busy-retry'] as const)('small fix5 actual first-send/followup/next-send sequence: %s', async mode => {
    setOrgOptIn(true);
    const t = Date.now();
    const scope = { chainId: 'first', round: 1, chainStartMs: t - 1000, owner: 'first-server', fence: 1 };
    mockStoreBox.store = new InMemoryTimeoutResumeStore({ [sessionId]: {
      chainId: scope.chainId, round: 1, status: 'active', rootAt: scope.chainStartMs,
      startedAt: scope.chainStartMs, updatedAt: t, v: 0, phase: 'running', owner: scope.owner, fence: 1,
    } });
    messages.push({ role: 'user', content: 'Send the requested emails', timestamp: new Date(scope.chainStartMs).toISOString() });
    const guard = createTimeoutResumeGuard({ store: mockStoreBox.store, sessionId, scope, history: messages, log: () => {} });
    expect((await guard.admit('send_email', { to: 'first@example.com' })).allow).toBe(true);
    if (mode === 'busy-retry') {
      (sessionActiveRunGuard.claim as jest.Mock).mockResolvedValueOnce({ status: 'busy' });
      const busy = makeRes(); await agentModeController.generateResponse(makeReq(), busy);
      expect(busy.statusCode).toBe(409);
      expect(mockStoreBox.store.peek(sessionId).stopReason).toBe('user_input');
    }
    if (mode === 'fail-open') (sessionActiveRunGuard.claim as jest.Mock).mockRejectedValueOnce(new Error('guard unavailable'));
    mockWorker.runInWorker.mockResolvedValue(result() as any);
    await agentModeController.generateResponse(makeReq(), makeRes());
    await cronJobRegistry.drain(1000);
    const followup = mockWorker.runInWorker.mock.calls[0][0] as any;
    expect((await guard.admit('send_email', { to: 'next@example.com' })).allow).toBe(true);
    expect(followup.messageContent).toMatch(/earlier action may still finish/i);
    expect(followup).not.toHaveProperty('timeoutResume');
    expect(mockStoreBox.store.peek(sessionId)).toMatchObject({ chainId: 'first', status: 'stopped', stopReason: 'user_input' });
    const resumed = createTimeoutResumeGuard({ store: mockStoreBox.store, sessionId, scope: { ...scope, round: 2 }, history: messages, log: () => {} });
    expect((await resumed.admit('send_email', {})).allow).toBe(false);
    mockStoreBox.store.peek(sessionId).fence = 2;
    expect((await guard.admit('send_email', {})).allow).toBe(false);
  });

  it.each(['success', 'soft', 'hard', 'error', 'cancelled', 'draining'] as const)('local4516 round 1 actual settlement clears overlap before the next real generate: %s', async outcome => {
    setOrgOptIn(true);
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    mockWorker.runInWorker.mockImplementationOnce(async () => {
      await blocked;
      if (outcome === 'draining') mockCron.enabled = false;
      if (['error', 'hard', 'draining'].includes(outcome)) throw Object.assign(new Error('worker stopped'), { isGenerationTimeout: outcome === 'hard' });
      return result({ truncatedByTimeBudget: outcome === 'soft', cancelled: outcome === 'cancelled' }) as any;
    }).mockResolvedValue(result() as any);
    const first = agentModeController.generateResponse(makeReq(), makeRes());
    await until(() => mockWorker.runInWorker.mock.calls.length === 1);
    const chainId = mockStoreBox.store.peek(sessionId).chainId;
    const followup = makeReq(); followup.body.userMessage = 'Actually use Europe';
    const busy = makeRes(); await agentModeController.generateResponse(followup, busy);
    expect(busy.statusCode).toBe(409);
    expect(mockStoreBox.store.peek(sessionId)).toMatchObject({ chainId, status: 'stopped', stopReason: 'user_input', phase: 'running' });
    // Model another instance accepting the retry while the first worker is still running.
    activeSessionGenerations.clear();
    const overlap = makeRes(); await agentModeController.generateResponse(followup, overlap);
    expect(overlap.statusCode).toBe(200);
    const retry = mockWorker.runInWorker.mock.calls[1][0] as any;
    expect(retry.messageContent).toMatch(/earlier action may still finish/i);
    expect(retry).not.toHaveProperty('timeoutResume');
    expect(mockStoreBox.store.peek(sessionId).phase).toBe('running');
    finish(); await first; await cronJobRegistry.drain(1000);
    expect(mockStoreBox.store.peek(sessionId)).toMatchObject({ chainId, status: 'stopped', stopReason: 'user_input' });
    expect(mockStoreBox.store.peek(sessionId)).not.toHaveProperty('phase');
    mockCron.enabled = true;
    const next = makeRes(); await agentModeController.generateResponse(makeReq(), next);
    await cronJobRegistry.drain(1000);
    expect(next.statusCode).toBe(200);
    const fresh = mockWorker.runInWorker.mock.calls[2][0] as any;
    expect(fresh.messageContent).not.toMatch(/earlier action may still finish/i);
    expect(fresh.timeoutResume).toMatchObject({ round: 1 });
    expect(fresh.timeoutResume.chainId).not.toBe(chainId);
  });

  it.each(['active', 'stopped'] as const)('q4516 settled soft-limit turn admits queued generate before round 2 claim: %s', async state => {
    setOrgOptIn(true);
    const store: InMemoryTimeoutResumeStore = mockStoreBox.store;
    const claim = jest.spyOn(store, 'claimRound');
    const stop = jest.spyOn(store, 'stop');
    mockWorker.runInWorker.mockImplementationOnce(async () => {
      recordDone(0, 1);
      return result({ truncatedByTimeBudget: true }) as any;
    }).mockResolvedValue(result() as any);
    // continueTimeoutResumeChain yields to setImmediate. The next real generate is queued
    // in this promise continuation, after generation settlement but before that round claim.
    await agentModeController.generateResponse(makeReq(), makeRes());
    const old = store.peek(sessionId)!;
    const chainId = old.chainId;
    expect(old).toMatchObject({ round: 1, status: 'active', phase: 'running' });
    expect(claim).not.toHaveBeenCalled();
    if (state === 'stopped') await store.stop(sessionId, chainId, 'user_input', Date.now());
    const followup = makeReq(); followup.body.userMessage = 'Actually use Europe';
    const response = makeRes();
    await agentModeController.generateResponse(followup, response);
    await cronJobRegistry.drain(1000);
    expect(response.statusCode).toBe(200);
    expect(stop).toHaveBeenCalledWith(sessionId, chainId, 'user_input', expect.any(Number));
    expect(old).toMatchObject({ round: 1, status: 'stopped', stopReason: 'user_input' });
    expect(mockWorker.runInWorker).toHaveBeenCalledTimes(2);
    const fresh = mockWorker.runInWorker.mock.calls[1][0];
    expect(fresh.messageContent).not.toMatch(/earlier action may still finish/i);
    expect(fresh.timeoutResume).toMatchObject({ round: 1 });
    expect(fresh.timeoutResume!.chainId).not.toBe(chainId);
  });

  it('local4516 a detached hard timeout retains overlap until the worker actually settles', async () => {
    setOrgOptIn(true);
    let finish!: () => void;
    let expire!: () => void;
    const realSetTimeout = global.setTimeout;
    const timerSpy = jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void, ms: number, ...args: any[]) => {
      if (ms === 600_000) expire = fn;
      return realSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout);
    mockWorker.runInWorker.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return result() as any;
    }).mockResolvedValue(result() as any);
    const first = agentModeController.generateResponse(makeReq(), makeRes());
    await until(() => mockWorker.runInWorker.mock.calls.length === 1);
    const chainId = mockStoreBox.store.peek(sessionId).chainId;
    const busy = makeRes(); await agentModeController.generateResponse(makeReq(), busy);
    expect(busy.statusCode).toBe(409);
    expire(); await first; await cronJobRegistry.drain(1000);
    timerSpy.mockRestore();
    expect(mockStoreBox.store.peek(sessionId)).toMatchObject({ chainId, status: 'stopped', stopReason: 'user_input', phase: 'running' });
    finish();
    await until(() => mockStoreBox.store.peek(sessionId).phase === undefined);
    const next = makeRes(); await agentModeController.generateResponse(makeReq(), next);
    await cronJobRegistry.drain(1000);
    expect(next.statusCode).toBe(200);
    const fresh = mockWorker.runInWorker.mock.calls[1][0] as any;
    expect(fresh.messageContent).not.toMatch(/earlier action may still finish/i);
    expect(fresh.timeoutResume.chainId).not.toBe(chainId);
  });

  it('local4516 late round 1 settlement cannot clear a replacement chain phase', async () => {
    setOrgOptIn(true);
    let finish!: () => void;
    mockWorker.runInWorker.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return result() as any;
    });
    const first = agentModeController.generateResponse(makeReq(), makeRes());
    await until(() => mockWorker.runInWorker.mock.calls.length === 1);
    const replacement = { ...mockStoreBox.store.peek(sessionId), chainId: 'replacement' };
    await mockStoreBox.store.arm(sessionId, replacement);
    finish(); await first; await cronJobRegistry.drain(1000);
    expect(mockStoreBox.store.peek(sessionId)).toEqual(replacement);
  });

  it('default off: an org that has not opted in arms nothing and sends no scope to the worker', async () => {
    setOrgOptIn(undefined);
    mockWorker.runInWorker.mockResolvedValue(result({ truncatedByTimeBudget: true }) as any);
    const res = makeRes();
    await agentModeController.generateResponse(makeReq(), res);
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(res.statusCode).toBe(200);
    expect(mockWorker.runInWorker).toHaveBeenCalledTimes(1);
    expect(mockWorker.runInWorker.mock.calls[0][0]).not.toHaveProperty('timeoutResume');
    expect(mockStoreBox.store.peek(sessionId)).toBeUndefined();
  });

  it.each(['list', 'no-list'] as const)('note4516 persists and pushes one progress note before generation, retained after response saves: %s', async mode => {
    setOrgOptIn(true);
    const note = 'Emma is continuing automatically. No need to reply. Sending a message stops automatic continuation.';
    const events: string[] = [];
    const emit = jest.fn((event: string, payload: any) => {
      if (event === 'session-message-appended' && payload.message.content === note) {
        events.push('socket');
        expect(messages.filter(m => m.content === note)).toHaveLength(1);
      }
    });
    (io.to as jest.Mock).mockReturnValue({ emit });
    const addOne = mockChatbotDb.addMessageToSession.getMockImplementation()!;
    mockChatbotDb.addMessageToSession.mockImplementation(async (...args) => {
      if (args[1].content === note) {
        events.push('persist');
        expect(mockStoreBox.store.peek(sessionId)).toMatchObject({ round: 2, phase: 'running' });
        expect(activeSessionGenerations.has(sessionId)).toBe(true);
      }
      return addOne(...args);
    });
    mockChatbotDb.addMessagesToSession.mockImplementation(async (_sid, batch) => {
      messages.push(...structuredClone(batch));
      return { messages: structuredClone(messages) } as any;
    });
    // Copies emulate storage reads: no shared-array alias can preserve a lost note accidentally.
    const getSession = mockChatbotDb.getChatSession.getMockImplementation()!;
    mockChatbotDb.getChatSession.mockImplementation(async (...args) => structuredClone(await getSession(...args)));
    const release = jest.fn(async () => {});
    (sessionActiveRunGuard.claim as jest.Mock).mockImplementation(async () => {
      if (mockStoreBox.store.peek(sessionId)?.round === 2) events.push('shared-lock');
      return { status: 'claimed', release };
    });
    mockWorker.runInWorker.mockImplementation(async (input: any) => {
      const round = input.timeoutResume.round;
      if (round === 1) expect(messages.some(m => m.content === note)).toBe(false);
      else {
        events.push(`generate-${round}`);
        // Check captured worker history after completion so assertion errors are not swallowed as worker failures.
      }
      if (mode === 'list') { recordDone((round - 1) * 2, round); recordDone((round - 1) * 2 + 1, round); }
      else messages.push(
        { role: 'assistant', tool_calls: [{ id: `read-${round}`, function: { name: 'web_search', arguments: JSON.stringify({ q: `market-${round}` }) } }] },
        { role: 'tool', tool_call_id: `read-${round}`, content: `Novel findings ${round}`, timestamp: new Date().toISOString() },
      );
      return result({ content: `Finished round ${round}.`, truncatedByTimeBudget: round < 3,
        responseMessages: [{ role: 'assistant', content: `Finished round ${round}.` }] }) as any;
    });
    const req = makeReq();
    if (mode === 'no-list') req.body.userMessage = 'Research the market';
    await agentModeController.generateResponse(req, makeRes());
    await until(() => mockStoreBox.store.peek(sessionId)?.status === 'stopped');
    await cronJobRegistry.drain(1000);
    expect(mockWorker.runInWorker).toHaveBeenCalledTimes(3);
    expect(events).toEqual(['shared-lock', 'persist', 'socket', 'generate-2', 'generate-3']);
    for (const [input] of mockWorker.runInWorker.mock.calls.slice(1)) {
      expect(input.sessionHistory.filter((m: any) => m.content === note)).toHaveLength(1);
    }
    const persisted = (await chatbotDb.getChatSession(sessionId, true))!.messages;
    expect(persisted.filter(m => m.content === note)).toEqual([expect.objectContaining({ role: 'assistant', metadata: expect.objectContaining({ timestamp: expect.any(String) }) })]);
    expect(persisted.find(m => m.content === note)!.metadata?.isErrorMessage).not.toBe(true);
    expect(persisted.findIndex(m => m.content === note)).toBeLessThan(persisted.findIndex(m => m.content === 'Finished round 2.'));
    expect(persisted.some(m => m.content === 'Finished round 3.')).toBe(true);
    expect(mockChatbotDb.addMessageToSession.mock.calls.filter(([, m]) => m.content === note)).toHaveLength(1);
    expect(emit.mock.calls.filter(([event, p]) => event === 'session-message-appended' && p.message.content === note)).toEqual([
      ['session-message-appended', { sessionId, message: { role: 'assistant', content: note } }],
    ]);
    expect(io.to).toHaveBeenCalledWith(`user:${ownerId}`);
    expect(release).toHaveBeenCalledTimes(3);
  });

  it.each(['shared-busy', 'local-busy', 'claim-lost', 'save-failed'] as const)('note4516 real adapter handles %s without a false socket announcement', async failure => {
    setOrgOptIn(true);
    const note = 'Emma is continuing automatically. No need to reply. Sending a message stops automatic continuation.';
    const emit = jest.fn();
    (io.to as jest.Mock).mockReturnValue({ emit });
    const start = jest.spyOn(mockStoreBox.store, 'startRound');
    if (failure === 'claim-lost') start.mockResolvedValue(false);
    if (failure === 'shared-busy') (sessionActiveRunGuard.claim as jest.Mock).mockResolvedValueOnce({ status: 'skipped' }).mockResolvedValue({ status: 'busy' });
    if (failure === 'local-busy') start.mockImplementation(async () => { throw new Error('start must not be reached'); });
    const addOne = mockChatbotDb.addMessageToSession.getMockImplementation()!;
    mockChatbotDb.addMessageToSession.mockImplementation(async (...args) => {
      if (args[1].content === note && failure === 'save-failed') throw new Error('save unavailable');
      return addOne(...args);
    });
    mockWorker.runInWorker.mockImplementationOnce(async () => {
      recordDone(0, 1);
      return result({ truncatedByTimeBudget: true }) as any;
    }).mockResolvedValue(result() as any);
    await agentModeController.generateResponse(makeReq(), makeRes());
    if (failure === 'local-busy') activeSessionGenerations.add(sessionId);
    await cronJobRegistry.drain(1000);
    expect(messages.filter(m => m.content === note)).toEqual([]);
    expect(emit.mock.calls.filter(([event, p]) => event === 'session-message-appended' && p.message.content === note)).toEqual([]);
    expect(mockWorker.runInWorker).toHaveBeenCalledTimes(failure === 'save-failed' ? 2 : 1);
    if (failure === 'local-busy') expect(start).not.toHaveBeenCalled();
  });

  it('opted in: a soft timeout after two of six resumes at item three as a hidden continuation, then stops when done', async () => {
    setOrgOptIn(true);
    mockWorker.runInWorker
      .mockImplementationOnce(async () => { recordDone(0, 1); recordDone(1, 1); return result({ truncatedByTimeBudget: true }) as any; })
      .mockImplementationOnce(async () => { for (let i = 2; i < 6; i++) recordDone(i, 2); return result({ content: 'All six lists are done.' }) as any; });

    const res = makeRes();
    await agentModeController.generateResponse(makeReq(), res);
    expect(res.statusCode).toBe(200);
    const round1 = mockWorker.runInWorker.mock.calls[0][0] as any;
    expect(round1.timeoutResume).toEqual(expect.objectContaining({ round: 1 }));

    await until(() => mockStoreBox.store.peek(sessionId)?.status === 'stopped');
    expect(mockWorker.runInWorker).toHaveBeenCalledTimes(2);
    const round2 = mockWorker.runInWorker.mock.calls[1][0] as any;
    expect(round2.timeoutResume).toEqual(expect.objectContaining({ chainId: round1.timeoutResume.chainId, round: 2 }));
    expect(round2.messageContent).toMatch(/Start with item 3\b/);
    expect(round2.messageContent).toContain('L-101');
    expect(typeof round2.turnStartMs).toBe('number');
    // persisted with the existing hidden marker (divider), never as a customer bubble
    const directive = messages.find((m) => m.role === 'user' && /Start with item 3/.test(m.content));
    expect(directive?.metadata?.kind).toBe('auto-continuation');
    expect(mockStoreBox.store.peek(sessionId).stopReason).toBe('done');
  });

  it('opted in: a turn that finishes inside its time budget stops the chain without another round', async () => {
    setOrgOptIn(true);
    mockWorker.runInWorker.mockResolvedValue(result() as any);
    await agentModeController.generateResponse(makeReq(), makeRes());
    await until(() => mockStoreBox.store.peek(sessionId)?.status === 'stopped');
    expect(mockWorker.runInWorker).toHaveBeenCalledTimes(1);
    expect(mockStoreBox.store.peek(sessionId).stopReason).toBe('not_timed_out');
  });

  // #4516 review regressions
  it('M1: without the default-off allowlist, nothing is read and nothing is armed (org opted in)', async () => {
    ownerAllowlist.delete(ownerId);
    setOrgOptIn(true);
    mockWorker.runInWorker.mockResolvedValue(result({ truncatedByTimeBudget: true }) as any);
    await agentModeController.generateResponse(makeReq(), makeRes());
    expect(userDb.getUserById).not.toHaveBeenCalledWith(ownerId, expect.anything());
    expect(orgDb.getOrgById).not.toHaveBeenCalled();
    expect(mockWorker.runInWorker.mock.calls[0][0]).not.toHaveProperty('timeoutResume');
    expect(mockStoreBox.store.peek(sessionId)).toBeUndefined();
  });

  it('M2: an MCP self-call never arms a chain', async () => {
    setOrgOptIn(true);
    mockWorker.runInWorker.mockResolvedValue(result({ truncatedByTimeBudget: true }) as any);
    const req = makeReq() as any;
    req.isSelfCall = true;
    await agentModeController.generateResponse(req, makeRes());
    expect(mockWorker.runInWorker.mock.calls[0][0]).not.toHaveProperty('timeoutResume');
    expect(mockStoreBox.store.peek(sessionId)).toBeUndefined();
  });

  it('no-list: an opted-in portal request arms the existing chain', async () => {
    setOrgOptIn(true);
    mockWorker.runInWorker.mockResolvedValue(result({ truncatedByTimeBudget: true }) as any);
    const req = makeReq() as any;
    req.body.userMessage = 'Research our competitors and write a summary';
    await agentModeController.generateResponse(req, makeRes());
    expect(mockWorker.runInWorker.mock.calls[0][0]).toHaveProperty('timeoutResume');
    await until(() => mockStoreBox.store.peek(sessionId)?.status === 'stopped');
    expect(mockStoreBox.store.peek(sessionId).stopReason).toBe('no_progress');
  });

  it('no-list portal soft timeout resumes saved reads, then normal completion stops', async () => {
    setOrgOptIn(true);
    mockWorker.runInWorker.mockImplementationOnce(async () => {
      messages.push({ role: 'assistant', tool_calls: [{ id: 'read', function: { name: 'web_search', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'read', content: 'Market findings', timestamp: new Date().toISOString() });
      return result({ truncatedByTimeBudget: true }) as any;
    }).mockResolvedValue(result({ content: 'Research complete.' }) as any);
    const req = makeReq() as any;
    req.body.userMessage = 'Research the market';
    await agentModeController.generateResponse(req, makeRes());
    await until(() => mockStoreBox.store.peek(sessionId)?.status === 'stopped');
    expect(mockWorker.runInWorker).toHaveBeenCalledTimes(2);
    const resumed = mockWorker.runInWorker.mock.calls[1][0] as any;
    expect(resumed.timeoutResume.round).toBe(2);
    expect(resumed.messageContent).toContain('Market findings');
    expect(resumed.messageContent).not.toContain('Remaining items');
    expect(mockStoreBox.store.peek(sessionId).stopReason).toBe('not_timed_out');
  });

  it('Stop ends a live chain', async () => {
    mockStoreBox.store = new InMemoryTimeoutResumeStore({
      [sessionId]: { chainId: 'c-live', round: 2, status: 'active', rootAt: Date.now() - 1000, startedAt: Date.now() - 1000, updatedAt: Date.now(), v: 0, writes: {} },
    });
    const res = makeRes();
    await agentModeController.stopGeneration({ user: { userId: ownerId }, body: { sessionId }, params: { sessionId } } as any, res);
    await until(() => mockStoreBox.store.peek(sessionId)?.status === 'stopped');
    expect(mockStoreBox.store.peek(sessionId).stopReason).toBe('cancelled');
  });

  it('arming leases round 1 to this instance with the context another instance needs, and the scope carries the fence', async () => {
    setOrgOptIn(true);
    let seen: any;
    mockWorker.runInWorker.mockImplementationOnce(async (params: any) => { seen = { ...mockStoreBox.store.peek(sessionId) }; void params; return result() as any; });
    await agentModeController.generateResponse(makeReq(), makeRes());
    expect(seen).toEqual(expect.objectContaining({
      phase: 'running', owner: TIMEOUT_RESUME_INSTANCE_ID, fence: 1, run: expect.objectContaining({ userId: ownerId, model: 'gpt-5-chat-2' }),
    }));
    expect((mockWorker.runInWorker.mock.calls[0][0] as any).timeoutResume).toEqual(expect.objectContaining({ fence: 1, owner: TIMEOUT_RESUME_INSTANCE_ID }));
  });

  it('draining: a soft-timed-out turn persists round 2 released and runs nothing; recovery then runs it from settled history', async () => {
    setOrgOptIn(true);
    mockWorker.runInWorker
      .mockImplementationOnce(async () => { recordDone(0, 1); recordDone(1, 1); mockCron.enabled = false; return result({ truncatedByTimeBudget: true }) as any; })
      .mockImplementationOnce(async () => {
        await round2Gate;
        for (let i = 2; i < 6; i++) recordDone(i, 2);
        return result({ content: 'All six lists are done.' }) as any;
      });
    let openRound2!: () => void;
    const round2Gate = new Promise<void>((r) => { openRound2 = r; });
    await agentModeController.generateResponse(makeReq(), makeRes());
    // the round-1 handoff is drain-tracked from the moment the handler returns (no untracked tick)
    expect(cronJobRegistry.snapshot().timeoutResumeRound).toBeGreaterThanOrEqual(1);
    await until(() => mockStoreBox.store.peek(sessionId)?.round === 2);
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(mockWorker.runInWorker).toHaveBeenCalledTimes(1);
    expect(mockStoreBox.store.peek(sessionId)).toEqual(expect.objectContaining({ status: 'active', phase: 'pending' }));
    expect(mockStoreBox.store.peek(sessionId).owner).toBeUndefined();

    // while draining, this instance adopts nothing
    expect(await reconcileTimeoutResumeRounds([sessionId])).toEqual({ scanned: 0, adopted: 0 });

    // the next instance (simulated: drain over) adopts and runs it, tracked by the drain registry
    mockCron.enabled = true;
    expect((await reconcileTimeoutResumeRounds([sessionId])).adopted).toBe(1);
    await until(() => mockWorker.runInWorker.mock.calls.length === 2);
    // the running round is in-flight work the graceful drain waits for
    expect(cronJobRegistry.snapshot().timeoutResumeRound).toBeGreaterThanOrEqual(1);
    expect(mockStoreBox.store.peek(sessionId).phase).toBe('running');
    openRound2();
    const round2 = mockWorker.runInWorker.mock.calls[1][0] as any;
    expect(round2.timeoutResume).toEqual(expect.objectContaining({ round: 2, fence: 2, owner: TIMEOUT_RESUME_INSTANCE_ID }));
    expect(round2.messageContent).toMatch(/Start with item 3\b/);
    expect(round2.messageContent).toContain('L-101');
    await until(() => mockStoreBox.store.peek(sessionId)?.status === 'stopped');
    expect(mockStoreBox.store.peek(sessionId).stopReason).toBe('done');
  });

  it('M1 × recovery: with the allowlist unset the reconciler never runs the global listing query', async () => {
    ownerAllowlist.delete(ownerId);
    const list = jest.spyOn(mockStoreBox.store, 'listActive');
    expect(await reconcileTimeoutResumeRounds()).toEqual({ scanned: 0, adopted: 0 });
    expect(list).not.toHaveBeenCalled();
    ownerAllowlist.add(ownerId);
    await reconcileTimeoutResumeRounds();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('recovery of a round that died with a write in flight appends a visible warning and runs nothing', async () => {
    const t = Date.now();
    mockStoreBox.store = new InMemoryTimeoutResumeStore({
      [sessionId]: {
        chainId: 'c-dead', round: 2, status: 'active', rootAt: t - 600_000, startedAt: t - 600_000, updatedAt: t - 60_000, v: 1,
        phase: 'running', owner: 'dead-instance', hb: t - 10 * 60_000, fence: 1, rs: t - 300_000, run: { userId: ownerId, model: 'gpt-5-chat-2' },
        writes: { k2: { s: 'p', t: 'create_lead_list', k: 'create', e: contentTokens(ITEMS[2]), r: 2 } },
      } as any,
    });
    messages.push({ role: 'user', content: REQUEST, timestamp: new Date(t - 599_000).toISOString() });
    expect((await reconcileTimeoutResumeRounds([sessionId])).adopted).toBe(1);
    expect(mockWorker.runInWorker).not.toHaveBeenCalled();
    expect(mockStoreBox.store.peek(sessionId).stopReason).toBe('inflight_unknown');
    const warning = messages.find((m) => m.role === 'assistant' && m.metadata?.isErrorMessage);
    expect(warning?.content).toMatch(/did not repeat it/);
  });
});

// ---------------------------------------------------------------------------------------------
// #4516 second review (controller wiring)
describe('ENG-3394 #4516 second review: /generate wiring', () => {
  const allowSet = (): Set<string> | undefined => (require('../services/agentMode/timeoutResume') as any).TIMEOUT_RESUME_OWNER_ALLOWLIST;
  /** opt the owner in through the static allowlist */
  const enableOwner = () => { allowSet()!.add(ownerId); };

  beforeEach(() => {
    jest.clearAllMocks();
    mockWorker.runInWorker.mockReset();
    (sessionActiveRunGuard.claim as jest.Mock).mockReset().mockResolvedValue({ status: 'skipped' });
    delete process.env.PORTAL_TIMEOUT_RESUME_ALLOWLIST;
    delete process.env.PORTAL_TIMEOUT_RESUME;
    activeSessionGenerations.clear();
    mockCron.enabled = true;
    mockStoreBox.store = new InMemoryTimeoutResumeStore();
    messages = [];
    const session = () => ({
      sessionId, userId: ownerId, title: 'Lists', messages, timeoutResume: mockStoreBox.store.peek(sessionId),
      createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', portalType: 'agent', pageIdentifier: 'agent-mode', llmModel: 'gpt-5-chat-2',
    });
    mockChatbotDb.getChatSession.mockImplementation(async () => session() as any);
    (mockChatbotDb as any).getChatSessionRecord.mockImplementation(async () => session());
    (mockChatbotDb as any).getMessagesFromMessagesTable.mockImplementation(async () => messages);
    mockChatbotDb.addMessageToSession.mockImplementation(async (_sid: string, m: any) => { messages.push(m); return session() as any; });
    mockChatbotDb.addMessagesToSession.mockResolvedValue(undefined as any);
    mockChatbotDb.updateSessionTitle.mockResolvedValue(undefined as any);
    mockChatbotDb.updateSessionLlmModel.mockResolvedValue(session() as any);
  });

  afterEach(() => {
    allowSet()?.delete(ownerId);
    delete process.env.PORTAL_TIMEOUT_RESUME_ALLOWLIST;
    jest.restoreAllMocks();
  });

  const hardTimeoutAfterWork = () => async () => {
    const ts = new Date().toISOString();
    if (mockStoreBox.store.peek(sessionId)) recordDone(0, 1);
    messages.push({ role: 'assistant', content: 'Creating the first list.', timestamp: ts, metadata: { timestamp: ts } });
    messages.push({ role: 'tool', name: 'create_lead_list', content: '{"id":"L-101"}', timestamp: ts });
    const err: any = new Error('Generation timed out');
    err.isGenerationTimeout = true;
    throw err;
  };

  it('issue 1: a hard timeout that hands off to the chain does not tell the user to reply "continue"', async () => {
    enableOwner();
    setOrgOptIn(true);
    mockWorker.runInWorker.mockImplementationOnce(hardTimeoutAfterWork()).mockResolvedValue(result() as any);
    const res = makeRes();
    await agentModeController.generateResponse(makeReq(), res);
    expect(res.statusCode).toBe(200);
    expect(res.body?.partialWorkDelivery).toBe(true);
    expect(res.body.content).not.toMatch(/Reply "continue"/);
    expect(res.body.content).not.toMatch(/continuing automatically/i);
  });

  it('issue 1: without a chain the hard-timeout salvage still invites "continue" (unchanged)', async () => {
    setOrgOptIn(true); // org on, owner not allowlisted: no chain
    mockWorker.runInWorker.mockImplementationOnce(hardTimeoutAfterWork());
    const res = makeRes();
    await agentModeController.generateResponse(makeReq(), res);
    expect(res.body?.partialWorkDelivery).toBe(true);
    expect(res.body.content).toMatch(/Reply "continue"/);
  });

  it.each(['write', 'no_progress', 'question'])('addendum original hard timeout %s uses ordinary manual salvage without a second note', async kind => {
    enableOwner(); setOrgOptIn(true);
    const req = makeReq(); req.body.userMessage = 'Research companies and create useful lists.';
    mockWorker.runInWorker.mockImplementationOnce(async () => {
      const ts = new Date().toISOString();
      if (kind === 'write') mockStoreBox.store.peek(sessionId).tainted = true;
      messages.push({ role: 'assistant', content: kind === 'question' ? 'Which region?' : 'Work so far.', timestamp: ts });
      throw Object.assign(new Error('timeout'), { isGenerationTimeout: true });
    });
    const res = makeRes(); await agentModeController.generateResponse(req, res);
    await cronJobRegistry.drain(1000);
    expect(res.body.partialWorkDelivery).toBe(true);
    expect(res.body.content).toMatch(/Reply "continue"/);
    expect(res.body.content).not.toMatch(/automatically/);
    expect(messages.filter(m => /I stopped continuing/.test(m.content || ''))).toEqual([]);
  });

  it.each(['write', 'no_progress', 'question', 'read'])('addendum resumed hard timeout %s saves the appropriate timeout reply', async kind => {
    enableOwner(); setOrgOptIn(true);
    const req = makeReq(); req.body.userMessage = 'Research companies and create useful lists.';
    let count = 0;
    mockWorker.runInWorker.mockImplementation(async () => {
      count++;
      const ts = new Date().toISOString();
      if (count === 1 || kind === 'read') messages.push(
        { role: 'assistant', timestamp: ts, tool_calls: [{ id: `r${count}`, function: { name: 'web_search', arguments: JSON.stringify({ query: count }) } }] },
        { role: 'tool', tool_call_id: `r${count}`, content: `Evidence ${count}`, timestamp: ts },
      );
      if (count === 1) {
        // Distinct round timestamps: an earlier read is not progress in round 2.
        await new Promise(resolve => setTimeout(resolve, 5));
        return result({ truncatedByTimeBudget: true }) as any;
      }
      if (count > 2) return result() as any;
      if (kind === 'write') mockStoreBox.store.peek(sessionId).tainted = true;
      messages.push({ role: 'assistant', content: kind === 'question' ? 'Which region?' : 'Work this round.', timestamp: ts });
      throw Object.assign(new Error('timeout'), { isGenerationTimeout: true });
    });
    await agentModeController.generateResponse(req, makeRes());
    await until(() => mockStoreBox.store.peek(sessionId)?.status === 'stopped');
    await cronJobRegistry.drain(1000);
    const replies = messages.filter(m => m.metadata?.kind === 'generation-timeout-continuation');
    expect(replies).toHaveLength(1);
    if (kind === 'read') expect(replies[0].content).not.toMatch(/Reply "continue"/);
    else expect(replies[0].content).toMatch(/Reply "continue"/);
    expect(replies[0].content).not.toMatch(/automatically/);
    expect(messages.filter(m => /I stopped continuing/.test(m.content || ''))).toEqual([]);
    expect(count).toBe(kind === 'read' ? 3 : 2);
  });

  it('issue 4: a round-1 error that is not a timeout stops the chain', async () => {
    enableOwner();
    setOrgOptIn(true);
    mockWorker.runInWorker.mockRejectedValueOnce(new Error('provider exploded'));
    await agentModeController.generateResponse(makeReq(), makeRes());
    await until(() => mockStoreBox.store.peek(sessionId)?.status === 'stopped');
    expect(mockStoreBox.store.peek(sessionId).stopReason).toBe('error');
  });

  it('issue 4: while draining, a round-1 error leaves the chain for recovery', async () => {
    enableOwner();
    setOrgOptIn(true);
    mockWorker.runInWorker.mockImplementationOnce(async () => { mockCron.enabled = false; throw new Error('worker shut down'); });
    await agentModeController.generateResponse(makeReq(), makeRes());
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(mockStoreBox.store.peek(sessionId)?.status).toBe('active');
  });

  it('issue 5: any genuine follow-up (not a list) stops a live chain persistently before it runs', async () => {
    const t = Date.now();
    mockStoreBox.store = new InMemoryTimeoutResumeStore({
      [sessionId]: { chainId: 'c-live', round: 3, status: 'active', rootAt: t - 600_000, startedAt: t - 600_000, updatedAt: t, v: 0, writes: {}, phase: 'running', owner: 'other-instance', fence: 1, hb: t } as any,
    });
    let statusSeenByWorker: string | undefined;
    mockWorker.runInWorker.mockImplementationOnce(async () => { statusSeenByWorker = mockStoreBox.store.peek(sessionId)?.status; return result() as any; });
    const req = makeReq() as any;
    req.body.userMessage = 'Actually, make them all for Europe only';
    await agentModeController.generateResponse(req, makeRes());
    expect(statusSeenByWorker).toBe('stopped');
    expect(mockStoreBox.store.peek(sessionId)).toEqual(expect.objectContaining({ chainId: 'c-live', status: 'stopped', stopReason: 'user_input' }));
  });

  it.each([undefined, true])('handover 5 accepted resumed followup preserves uncertainty with round1Finished=%s', async round1Finished => {
    const t = Date.now();
    mockStoreBox.store = new InMemoryTimeoutResumeStore({ [sessionId]: {
      chainId: 'prior', round: 2, status: 'active', rootAt: t - 1000, startedAt: t - 1000, updatedAt: t, v: 0,
      tainted: true, phase: 'running', owner: 'other', fence: 1, round1Finished,
    } });
    mockWorker.runInWorker.mockResolvedValue(result() as any);
    const req = makeReq() as any; req.body.userMessage = 'Actually stop sending';
    await agentModeController.generateResponse(req, makeRes());
    const content = (mockWorker.runInWorker.mock.calls[0][0] as any).messageContent;
    expect(content).toMatch(/earlier action may still finish/i);
    expect(content).toMatch(/do not claim.*(?:not done|not run|did not)/i);
    expect(content).toMatch(/not.*(?:consent|approval)/i);
  });

  it.each(['success', 'failure', 'hard', 'lease_lost'] as const)('handover 5 resumed shared guard owns heartbeat and releases after %s', async outcome => {
    enableOwner(); setOrgOptIn(true);
    let active: any;
    let sequence = 0;
    const timers = new Map<any, () => void>();
    const cleared: any[] = [];
    let now = Date.now();
    const makeGuard = (instanceId: string) => createSessionActiveRunGuard({
      instanceId, newRunId: () => `${instanceId}-${++sequence}`, now: () => now,
      tableName: () => 'fake', getSetting: async () => ({ settingValue: 'true' } as any), log: () => {},
      setInterval: fn => { const timer = {} as any; timers.set(timer, fn); return timer; },
      clearInterval: timer => { cleared.push(timer); timers.delete(timer); },
      update: async (p: any) => {
        const v = p.ExpressionAttributeValues;
        const lost = () => { throw Object.assign(new Error('busy'), { code: 'ConditionalCheckFailedException' }); };
        if (p.UpdateExpression === 'SET activeRun = :r') {
          if (active && active.instanceId !== v[':instanceId'] && active.heartbeatAt >= v[':staleBefore']) lost();
          active = v[':r'];
        } else {
          if (active?.runId !== v[':me']) lost();
          if (p.UpdateExpression === 'REMOVE activeRun') active = undefined;
          else active.heartbeatAt = v[':now'];
        }
      },
    });
    const a = makeGuard('A'), b = makeGuard('B');
    (sessionActiveRunGuard.claim as jest.Mock).mockImplementation(a.claim);
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    mockWorker.runInWorker.mockImplementationOnce(async () => { recordDone(0, 1); return result({ truncatedByTimeBudget: true }) as any; })
      .mockImplementationOnce(async () => {
        await blocked;
        if (outcome === 'failure' || outcome === 'hard') throw Object.assign(new Error('failed'), { isGenerationTimeout: outcome === 'hard' });
        return result() as any;
      });
    if (outcome === 'lease_lost') jest.spyOn(mockStoreBox.store, 'startRound').mockResolvedValue(false);
    await agentModeController.generateResponse(makeReq(), makeRes());
    if (outcome === 'lease_lost') {
      await until(() => (sessionActiveRunGuard.claim as jest.Mock).mock.calls.length === 2 && timers.size === 0);
      expect(mockWorker.runInWorker).toHaveBeenCalledTimes(1);
    } else {
      await until(() => mockWorker.runInWorker.mock.calls.length === 2);
      expect(active?.instanceId).toBe('A');
      expect(timers.size).toBe(1);
      now += 100;
      for (const beat of timers.values()) beat();
      await Promise.resolve(); expect(active.heartbeatAt).toBe(now);
      expect((await b.claim(sessionId)).status).toBe('busy');
      finish();
      await until(() => timers.size === 0);
    }
    expect(cleared).toHaveLength(2);
    expect(activeSessionGenerations.has(sessionId)).toBe(false);
    const next = await b.claim(sessionId); expect(next.status).toBe('claimed');
    if (next.status === 'claimed') await next.release();
  });

  it('handover 5 user stop is durable before idempotency busy refusal', async () => {
    const runStore = require('../services/agentMode/runStore');
    jest.spyOn(runStore, 'isRunStoreEnabled').mockReturnValue(true);
    jest.spyOn(runStore, 'claimIdempotency').mockImplementation(async () => {
      expect(mockStoreBox.store.peek(sessionId).stopReason).toBe('user_input');
      return { claimed: false };
    });
    const t = Date.now();
    mockStoreBox.store = new InMemoryTimeoutResumeStore({ [sessionId]: { chainId: 'A', round: 2, status: 'active', rootAt: t, startedAt: t, updatedAt: t, v: 0 } });
    const res = makeRes(); await agentModeController.generateResponse(makeReq(), res);
    expect(res.statusCode).toBe(409);
    expect(mockStoreBox.store.peek(sessionId).stopReason).toBe('user_input');
  });

  it('handover 6 initial no-list worker crash after taint warns to check unfinished action', async () => {
    enableOwner(); setOrgOptIn(true);
    mockWorker.runInWorker.mockImplementationOnce(async () => {
      mockStoreBox.store.peek(sessionId).tainted = true;
      throw new Error('worker died during write');
    });
    const req = makeReq() as any; req.body.userMessage = 'Send an email';
    await agentModeController.generateResponse(req, makeRes());
    await until(() => messages.some(m => /check it first/.test(m.content)));
    expect(mockStoreBox.store.peek(sessionId).status).toBe('stopped');
  });

  it('handover 5 stale session snapshot cannot hide the other server chain before busy refusal', async () => {
    enableOwner(); setOrgOptIn(true);
    const t = Date.now();
    mockStoreBox.store = new InMemoryTimeoutResumeStore({ [sessionId]: {
      chainId: 'fresh-A', round: 2, status: 'active', rootAt: t - 1000, startedAt: t - 1000, updatedAt: t, v: 0,
      owner: 'A', fence: 1, phase: 'running',
    } });
    const readSession = mockChatbotDb.getChatSession.getMockImplementation()!;
    mockChatbotDb.getChatSession.mockImplementation(async (...args: any[]) => ({ ...await (readSession as any)(...args), timeoutResume: undefined }));
    (sessionActiveRunGuard.claim as jest.Mock).mockResolvedValue({ status: 'busy' });
    const req = makeReq() as any; req.body.userMessage = 'Stop'; const res = makeRes();
    await agentModeController.generateResponse(req, res);
    expect(res.statusCode).toBe(409);
    expect(mockStoreBox.store.peek(sessionId).stopReason).toBe('user_input');
  });

  it('handover 5 second server stop precedes shared busy refusal', async () => {
    const t = Date.now();
    mockStoreBox.store = new InMemoryTimeoutResumeStore({ [sessionId]: {
      chainId: 'A', round: 2, status: 'active', rootAt: t - 1000, startedAt: t - 1000, updatedAt: t, v: 0,
      owner: 'A', fence: 1, phase: 'running',
    } });
    (sessionActiveRunGuard.claim as jest.Mock).mockImplementation(async () => {
      expect(mockStoreBox.store.peek(sessionId).stopReason).toBe('user_input');
      return { status: 'busy' };
    });
    const req = makeReq() as any; req.body.userMessage = 'Stop'; const res = makeRes();
    await agentModeController.generateResponse(req, res);
    expect(res.statusCode).toBe(409); expect(res.body.userMessageSaved).toBe(false);
    expect(mockWorker.runInWorker).not.toHaveBeenCalled();
    expect(activeSessionGenerations.has(sessionId)).toBe(false);
  });

  it('handover 5 resumed round cannot enter while another server owns the shared guard', async () => {
    enableOwner(); setOrgOptIn(true);
    const release = jest.fn(async () => {});
    (sessionActiveRunGuard.claim as jest.Mock).mockResolvedValueOnce({ status: 'claimed', release }).mockResolvedValue({ status: 'busy' });
    mockWorker.runInWorker.mockImplementationOnce(async () => { recordDone(0, 1); return result({ truncatedByTimeBudget: true }) as any; }).mockResolvedValue(result() as any);
    await agentModeController.generateResponse(makeReq(), makeRes());
    await until(() => mockStoreBox.store.peek(sessionId)?.status === 'stopped');
    expect(mockStoreBox.store.peek(sessionId).stopReason).toBe('busy');
    expect(mockWorker.runInWorker).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(activeSessionGenerations.has(sessionId)).toBe(false);
  });

  it('issue 5: a turn with no live chain touches no chain state', async () => {
    const t = Date.now();
    mockStoreBox.store = new InMemoryTimeoutResumeStore({
      [sessionId]: { chainId: 'c-old', round: 2, status: 'stopped', stopReason: 'done', rootAt: t - 600_000, startedAt: t - 600_000, updatedAt: t - 1000, v: 0, writes: {} },
    });
    const stop = jest.spyOn(mockStoreBox.store, 'stop');
    mockWorker.runInWorker.mockResolvedValue(result() as any);
    const req = makeReq() as any;
    req.body.userMessage = 'Thanks!';
    await agentModeController.generateResponse(req, makeRes());
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(stop).not.toHaveBeenCalled();
    expect(mockStoreBox.store.peek(sessionId).stopReason).toBe('done');
  });

  it('a failed chain-record read never fails the turn of a listed owner whose org flag is unset', async () => {
    enableOwner();
    setOrgOptIn(false);
    const read = jest.spyOn(mockStoreBox.store, 'read').mockRejectedValue(new Error('dynamo unavailable'));
    mockWorker.runInWorker.mockResolvedValue(result() as any);
    const res = makeRes();
    await agentModeController.generateResponse(makeReq(), res);
    expect(read).toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(mockWorker.runInWorker).toHaveBeenCalledTimes(1);
    expect(mockStoreBox.store.peek(sessionId)).toBeUndefined();
  });

  it('a failed chain-record read still stops a live chain from the session snapshot and warns the model', async () => {
    enableOwner();
    setOrgOptIn(false);
    const t = Date.now();
    mockStoreBox.store = new InMemoryTimeoutResumeStore({
      [sessionId]: {
        chainId: 'c-live', round: 2, status: 'active', rootAt: t - 60_000, startedAt: t - 60_000, updatedAt: t - 1_000, v: 1,
        phase: 'running', owner: 'other-instance', hb: t - 1_000, fence: 1, rs: t - 30_000, run: { userId: ownerId, model: 'gpt-5-chat-2' }, writes: {},
      } as any,
    });
    jest.spyOn(mockStoreBox.store, 'read').mockRejectedValueOnce(new Error('dynamo unavailable'));
    mockWorker.runInWorker.mockResolvedValue(result() as any);
    const res = makeRes();
    await agentModeController.generateResponse(makeReq(), res);
    expect(res.statusCode).toBe(200);
    expect(mockStoreBox.store.peek(sessionId)).toMatchObject({ chainId: 'c-live', status: 'stopped', stopReason: 'user_input' });
    expect((mockWorker.runInWorker.mock.calls[0][0] as any).messageContent).toMatch(/earlier action may still finish/i);
  });

  it('skips request parsing entirely for disabled owners', async () => {
    const parser = jest.spyOn(require('../services/agentMode/timeoutResume'), 'extractRequestItems');
    try {
      mockWorker.runInWorker.mockResolvedValue(result({ truncatedByTimeBudget: true }) as any);
      await agentModeController.generateResponse(makeReq(), makeRes());
      expect(parser).not.toHaveBeenCalled();
    } finally { parser.mockRestore(); }
  });

  it('issue 8: the env allowlist no longer enables anything, and a disabled turn reads nothing', async () => {
    process.env.PORTAL_TIMEOUT_RESUME_ALLOWLIST = ownerId;
    setOrgOptIn(true);
    mockWorker.runInWorker.mockResolvedValue(result({ truncatedByTimeBudget: true }) as any);
    await agentModeController.generateResponse(makeReq(), makeRes());
    expect(orgDb.getOrgById).not.toHaveBeenCalled();
    expect(mockWorker.runInWorker.mock.calls[0][0]).not.toHaveProperty('timeoutResume');
    expect(mockStoreBox.store.peek(sessionId)).toBeUndefined();
  });

  it('issue 8: the env allowlist no longer makes the reconciler list chains', async () => {
    process.env.PORTAL_TIMEOUT_RESUME_ALLOWLIST = ownerId;
    const list = jest.spyOn(mockStoreBox.store, 'listActive');
    await reconcileTimeoutResumeRounds();
    expect(list).not.toHaveBeenCalled();
  });

  it('issue 8: a statically allowlisted owner of an opted-in org arms a chain', async () => {
    expect(allowSet()).toBeInstanceOf(Set);
    allowSet()!.add(ownerId);
    setOrgOptIn(true);
    mockWorker.runInWorker.mockResolvedValue(result() as any);
    await agentModeController.generateResponse(makeReq(), makeRes());
    expect(mockWorker.runInWorker.mock.calls[0][0]).toHaveProperty('timeoutResume');
  });
});
