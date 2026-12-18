import { AgentModeService } from '../../../services/agentModeService';
import { buildLLMResponse, installStandardMockDeps } from './harness';
import { InMemoryTimeoutResumeStore, runInTimeoutResumeScope } from '../../../services/agentMode/timeoutResumeGuard';
import { TIMEOUT_RESUME_OWNER_ALLOWLIST } from '../../../services/agentMode/timeoutResume';
import { userDb, orgDb } from '../../../services/db';
import { TURN_TIME_BUDGET_FALLBACK_CONTENT } from '../../../utils/turnTimeBudget';
jest.mock('openai');
jest.mock('../../../services/settingsService');
jest.mock('../../../services/db');
jest.mock('../../../services/chatbotService');
jest.mock('../../../utils/secretsManager');
jest.mock('../../../services/skillService', () => ({
  skillService: {
    getPublishedSkills: jest.fn().mockResolvedValue([]),
    getSkillsByIds: jest.fn().mockResolvedValue([]),
  },
}));
jest.mock('../../../services/subscriptionService', () => ({
  getAllowedSkills: jest.fn().mockResolvedValue(['*']),
  resolveSkillsToToolNames: jest.fn().mockResolvedValue(['*']),
  filterFunctionCalls: jest.fn().mockImplementation((tools: any) => tools),
}));


const box: { store: any } = { store: undefined };
jest.mock('../../../services/agentMode/timeoutResumeGuard', () => ({
  ...jest.requireActual('../../../services/agentMode/timeoutResumeGuard'),
  productionTimeoutResumeStore: jest.fn(async () => box.store),
}));
jest.mock('../../../services/tokenUsageService', () => ({ checkTokenUsage: jest.fn(async () => ({ allowed: true })) }));

const ROOT = 1700000000000;
const request = 'Research companies and make useful lists.';
const manual = /reply "continue"/i;

afterEach(() => { jest.restoreAllMocks(); (TIMEOUT_RESUME_OWNER_ALLOWLIST as Set<string>).clear(); });

it.each([1, 2].flatMap(round => ['read', 'write', 'no_progress', 'question'].flatMap(kind => [60000, 20000].map(stepMs => ({ round, kind, stepMs })))))(
  'addendum real soft timeout round $round $kind ($stepMs ms calls)', async ({ round, kind, stepMs }) => {
      jest.restoreAllMocks(); jest.clearAllMocks(); installStandardMockDeps();
      (TIMEOUT_RESUME_OWNER_ALLOWLIST as Set<string>).add('test-user');
      (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'test-user', orgId: 'org', isAdmin: true });
      (orgDb as any).getOrgById = jest.fn(async () => ({ portalTimeoutResumeEnabled: true }));
      let now = ROOT + (round - 1) * 1000000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      const start = now;
      const history: any[] = [{ role: 'user', content: request, timestamp: new Date(ROOT).toISOString() }];
      if (round > 1) history.push({ role: 'user', content: '[SYSTEM] Continue from where it stopped.', timestamp: new Date(start).toISOString(), metadata: { kind: 'auto-continuation' } });
      box.store = new InMemoryTimeoutResumeStore({ 'test-session': { chainId: 'c', status: 'active', round, rootAt: ROOT, startedAt: ROOT, updatedAt: start, v: 0 } });
      const service = new AgentModeService();
      const instructions: string[] = [];
      let calls = 0;
      jest.spyOn(service as any, 'callLLM').mockImplementation(async (...args: any[]) => {
        const ms = args[1];
        const nudge = ms.find((m: any) => m.role === 'system' && /SYSTEM WARNING.*time limit/.test(m.content || ''));
        const plain = !args[2]?.tools;
        if (nudge || plain) instructions.push(plain ? ms.at(-1).content : nudge.content);
        now += stepMs;
        const id = `r${calls++}`;
        const write = kind === 'write' && calls === 1;
        return buildLLMResponse({ content: '', tool_calls: [{ id, name: write ? 'create_lead_list' : 'web_search',
          arguments: JSON.stringify(write ? { name: 'First list' } : { query: id }) }] });
      });
      jest.spyOn(service as any, 'executeTool').mockImplementation(async () => {
        if (kind === 'question' && !history.some(m => m.content === 'Which region?')) history.push({ role: 'assistant', content: 'Which region?' });
        return kind === 'no_progress' ? '{}' : JSON.stringify({ data: `evidence-${calls}` });
      });
      jest.spyOn(service as any, 'generateSuggestedReplies').mockResolvedValue([]);
      const result = await runInTimeoutResumeScope({ chainId: 'c', round, chainStartMs: ROOT, roundStartMs: start }, () => service.generateMarketingResponse(
        request, history, 'test-user', service.default_model, 'test-session', false,
        undefined, undefined, false, undefined, undefined, undefined, false, false, start,
      ));
      if (kind === 'write') expect(box.store.peek('test-session').tainted).toBe(true);
      expect(result.truncatedByTimeBudget).toBe(true);
      expect(instructions.length).toBeGreaterThanOrEqual(stepMs === 20000 ? 2 : 1);
      if (kind === 'read') {
        expect(result.content).not.toMatch(manual);
        for (const text of instructions) expect(text).not.toMatch(/(?:can|they can|I can) reply "continue"/i);
      } else {
        expect(result.content).toBe(TURN_TIME_BUDGET_FALLBACK_CONTENT);
        for (const text of instructions) expect(text).toMatch(manual);
      }
      expect(result.content).not.toMatch(/continue automatically|continuing automatically|I stopped continuing/i);
});
