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
// The real shape: registerTools() wraps every Emma definition as { type: 'function', function: { name, ... } }.
const wire = (name: string) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object' } } });
const stackadaptTool = { name: NAME, definition: wire(NAME) };
const otherTool = { name: 'you_search_web', definition: wire('you_search_web') };
const namesOf = (tools: any[]) => tools.map((t: any) => t.function?.name);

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
    expect(namesOf(tools)).not.toContain(NAME);
    expect(namesOf(tools)).toContain('you_search_web');
    expect(allowed.has(NAME)).toBe(false);
  });

  it('is not offered when the org has no token and no skill filter is passed (every registered tool)', async () => {
    const tools = await service.getFilteredTools('user-plain', undefined, ['*']);
    expect(namesOf(tools)).toEqual(['you_search_web']);
  });

  it('is listed exactly once when connected and a skill already lists it', async () => {
    CONNECTED.add('user-connected');
    const allowed = new Set<string>(['you_search_web', NAME]);
    const tools = await service.getFilteredTools('user-connected', allowed, ['*']);
    expect(namesOf(tools).filter((n) => n === NAME)).toHaveLength(1);
    expect(tools.find((t: any) => t.function?.name === NAME)).toEqual(wire(NAME));
  });

  it('is offered and callable when the org has a token, even if no skill lists it', async () => {
    CONNECTED.add('user-connected');
    const subscriptionService = require('../services/subscriptionService');
    subscriptionService.resolveSkillsToToolNames.mockResolvedValueOnce(['you_search_web']);
    subscriptionService.filterFunctionCalls.mockImplementationOnce(
      (tools: any[], allowed: string[]) => tools.filter((t) => allowed.includes(t.function?.name)),
    );
    const allowed = new Set<string>(['you_search_web']);
    const tools = await service.getFilteredTools('user-connected', allowed, ['skill-narrow']);
    expect(namesOf(tools).filter((n) => n === NAME)).toHaveLength(1);
    expect(allowed.has(NAME)).toBe(true);
  });
});

describe('StackAdapt reporting is kept out of the __other_skills__ catch-all pool', () => {
  it('getUnassociatedTools never offers it, though no published skill lists it', () => {
    const { getUnassociatedTools } = jest.requireActual('../emma/impl/misc');
    const pool = getUnassociatedTools([], new Set<string>(), () => [otherTool, stackadaptTool]);
    expect(pool.map((t: any) => t.name)).toEqual(['you_search_web']);
  });
});
