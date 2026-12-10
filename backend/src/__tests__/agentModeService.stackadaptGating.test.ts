/**
 * ENG-2491: Emma is offered call_stackadapt_reporting_api only when the user's org has a StackAdapt token, and the
 * turn's dispatch allow-set is kept in step so an offered tool can actually be called.
 */
const CONNECTED = new Set<string>();
jest.mock('../services/stackadapt/stackadaptConnection', () => ({
  hasStackAdaptConnection: jest.fn(async (userId: unknown) => CONNECTED.has(String(userId))),
}));

import { AgentModeService } from '../services/agentModeService';

// Mock all dependencies
jest.mock('openai');
jest.mock('../services/settingsService');
jest.mock('../services/db');
jest.mock('../utils/secretsManager');

jest.mock('../services/skillService', () => ({
  skillService: {
    getPublishedSkills: jest.fn().mockResolvedValue([]),
    getSkillsByIds: jest.fn().mockResolvedValue([]),
    getAllSkills: jest.fn().mockResolvedValue([]),
    createSkill: jest.fn().mockResolvedValue(undefined),
    updateSkill: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('../services/chatbotService', () => ({
  chatbotDb: {
    getChatSession: jest.fn(),
    addAssociatedSkills: jest.fn(),
    addMessagesToSession: jest.fn().mockResolvedValue(undefined),
  },
  searchPlatformKnowledgeBase: jest.fn().mockResolvedValue([]),
}));

jest.mock('../services/subscriptionService', () => ({
  getAllowedSkills: jest.fn().mockResolvedValue(['*']),
  getPublicAllowedSkills: jest.fn().mockResolvedValue([]),
  resolveSkillsToToolNames: jest.fn().mockResolvedValue(['*']),
  filterFunctionCalls: jest.fn().mockImplementation((tools) => tools),
}));

jest.mock('../mcp/client/mcpClientService', () => ({
  McpClientService: jest.fn().mockImplementation(() => ({
    initialize: jest.fn(),
    getTools: jest.fn().mockReturnValue([]),
    shutdown: jest.fn(),
    refresh: jest.fn(),
  })),
}));

jest.mock('../mcp/client/toolRegistry', () => ({
  ToolRegistry: jest.fn().mockImplementation(() => ({
    register: jest.fn(),
    unregister: jest.fn(),
    getAllTools: jest.fn().mockReturnValue([]),
    getTool: jest.fn(),
    getToolDefinitions: jest.fn().mockReturnValue([]),
  })),
}));


const NAME = 'call_stackadapt_reporting_api';
const stackadaptTool = { name: NAME, definition: { name: NAME } };
const otherTool = { name: 'you_search_web', definition: { name: 'you_search_web' } };

describe('Emma tool list: StackAdapt reporting ships dark (ENG-2491)', () => {
  let service: AgentModeService;
  beforeEach(() => {
    CONNECTED.clear();
    service = new AgentModeService();
    (service as any).toolRegistry = {
      getAllTools: jest.fn().mockReturnValue([otherTool, stackadaptTool]),
      getTool: jest.fn((n: string) => (n === NAME ? stackadaptTool : n === otherTool.name ? otherTool : undefined)),
    };
  });

  it('is not offered (and not callable) when the org has no StackAdapt token, even on a wildcard plan', async () => {
    const allowed = new Set<string>(['you_search_web', NAME]);
    const tools = await service.getFilteredTools('user-plain', allowed, ['*']);
    expect(tools.map((t: any) => t.name)).not.toContain(NAME);
    expect(tools.map((t: any) => t.name)).toContain('you_search_web');
    expect(allowed.has(NAME)).toBe(false);
  });

  it('is offered and callable when the org has a token, even if no skill lists it', async () => {
    CONNECTED.add('user-connected');
    const subscriptionService = require('../services/subscriptionService');
    subscriptionService.resolveSkillsToToolNames.mockResolvedValueOnce(['you_search_web']);
    subscriptionService.filterFunctionCalls.mockImplementationOnce(
      (tools: any[], allowed: string[]) => tools.filter((t) => allowed.includes(t.name)),
    );
    const allowed = new Set<string>(['you_search_web']);
    const tools = await service.getFilteredTools('user-connected', allowed, ['skill-narrow']);
    expect(tools.filter((t: any) => t.name === NAME)).toHaveLength(1);
    expect(allowed.has(NAME)).toBe(true);
  });
});
