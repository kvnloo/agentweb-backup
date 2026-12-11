import { AgentModeService } from '../services/agentModeService';
import { LEMLIST_EMMA_TOOL_NAMES } from '../services/lemlistFlags';

/**
 * Emma's eight Lemlist tools are foundation tools, but the integration ships dark: while LEMLIST_INTEGRATION_ENABLED is off the model must not be
 * offered them (it would read about a feature that refuses every call), and the prepareTurnContext golden recording must not change. The flag
 * is read on every turn, so these tests flip it between calls on one service instance.
 */

jest.mock('openai');
jest.mock('../services/settingsService');
jest.mock('../services/db');
jest.mock('../utils/secretsManager');
jest.mock('../services/skillService', () => ({
  skillService: { getPublishedSkills: jest.fn().mockResolvedValue([]), getSkillsByIds: jest.fn().mockResolvedValue([]) },
}));
jest.mock('../services/chatbotService', () => ({
  chatbotDb: { getChatSession: jest.fn(), addAssociatedSkills: jest.fn(), addMessagesToSession: jest.fn().mockResolvedValue(undefined) },
  searchPlatformKnowledgeBase: jest.fn().mockResolvedValue([]),
}));
jest.mock('../services/subscriptionService', () => ({
  getAllowedSkills: jest.fn().mockResolvedValue(['*']),
  getPublicAllowedSkills: jest.fn().mockResolvedValue([]),
  resolveSkillsToToolNames: jest.fn().mockResolvedValue(['*']),
  filterFunctionCalls: jest.fn(),
}));

const LEMLIST_TOOLS = [
  'list_lemlist_campaigns', 'get_lemlist_campaign_sequence', 'list_lemlist_senders', 'get_lemlist_campaign_stats',
  'get_lemlist_campaign_reply_settings', 'update_lemlist_campaign_reply_settings', 'preview_lemlist_push', 'start_lemlist_push',
];
const ALWAYS_OFFERED = ['wait_seconds', 'list_smartlead_campaigns', 'get_account_status'];

const sub = () => require('../services/subscriptionService');
const tool = (name: string) => ({ name, definition: { name, type: 'function', function: { name } } });

let svc: AgentModeService;
const withRegistry = (names: string[]) => { (svc as any).toolRegistry = { getAllTools: () => names.map(tool), getTool: jest.fn() }; };
const namesOf = (defs: any[]) => defs.map(d => d.name).sort();
const ctx = (over: { skills?: any[]; sessionSkillIds?: string[]; admin?: boolean } = {}) =>
  (svc as any).buildSkillContext(over.skills ?? [], ['*'], [], over.sessionSkillIds ?? [], over.admin === true).allowedToolNames as Set<string>;

beforeEach(() => {
  delete process.env.LEMLIST_INTEGRATION_ENABLED;
  svc = new AgentModeService();
  (AgentModeService as any).FOUNDATION_TOOLS = new Set(AgentModeService.DEFAULT_FOUNDATION_TOOLS);
  sub().resolveSkillsToToolNames.mockReset().mockResolvedValue(['*']);
  // real filtering semantics: only names in the allowed list survive, '*' lets everything through
  sub().filterFunctionCalls.mockReset().mockImplementation((defs: any[], allowed: string[]) => (allowed.includes('*') ? defs : defs.filter(d => allowed.includes(d.name))));
});
afterEach(() => { delete process.env.LEMLIST_INTEGRATION_ENABLED; });

describe('the Lemlist tool list in the flag helper', () => {
  it('names exactly the eight tools Emma registers', () => {
    expect([...LEMLIST_EMMA_TOOL_NAMES].sort()).toEqual([...LEMLIST_TOOLS].sort());
  });

  it('they are still foundation tools, so they are never handed out through the other-skills catch-all', () => {
    for (const t of LEMLIST_TOOLS) expect(AgentModeService.DEFAULT_FOUNDATION_TOOLS).toContain(t);
  });
});

describe('buildSkillContext: the tool names a turn may use', () => {
  it('flag off: none of the Lemlist tools, every other foundation tool still there', () => {
    const names = ctx();
    for (const t of LEMLIST_TOOLS) expect(names.has(t)).toBe(false);
    for (const t of ALWAYS_OFFERED) expect(names.has(t)).toBe(true);
  });

  it('flag on: all eight', () => {
    process.env.LEMLIST_INTEGRATION_ENABLED = 'true';
    const names = ctx();
    for (const t of LEMLIST_TOOLS) expect(names.has(t)).toBe(true);
  });

  it('is read on every turn: off, then on, then off again, on one service', () => {
    expect(ctx().has('start_lemlist_push')).toBe(false);
    process.env.LEMLIST_INTEGRATION_ENABLED = 'true';
    expect(ctx().has('start_lemlist_push')).toBe(true);
    process.env.LEMLIST_INTEGRATION_ENABLED = 'false';
    expect(ctx().has('start_lemlist_push')).toBe(false);
  });

  it('only the exact value "true" turns it on', () => {
    for (const v of ['1', 'TRUE', 'yes', 'on', '']) {
      process.env.LEMLIST_INTEGRATION_ENABLED = v;
      expect(ctx().has('preview_lemlist_push')).toBe(false);
    }
  });

  it('flag off: a skill that lists a Lemlist tool, and an admin session, do not bring it back', () => {
    const skill = { skillId: 's1', name: 'Outreach', toolNames: ['start_lemlist_push', 'read_brand_guidelines'] };
    const names = ctx({ skills: [skill], sessionSkillIds: ['s1'], admin: true });
    expect(names.has('read_brand_guidelines')).toBe(true);
    for (const t of LEMLIST_TOOLS) expect(names.has(t)).toBe(false);
  });

  it('flag on: a persisted foundation_tools override that already names the tools changes nothing', async () => {
    const settings = require('../services/settingsService');
    settings.settingsService = { getSetting: jest.fn().mockResolvedValue({ settingValue: JSON.stringify(['wait_seconds', ...LEMLIST_TOOLS]) }) };
    await svc.loadFoundationTools();
    expect(ctx().has('start_lemlist_push')).toBe(false); // flag off: stripped although the stored override names it
    process.env.LEMLIST_INTEGRATION_ENABLED = 'true';
    expect(ctx().has('start_lemlist_push')).toBe(true);
  });
});

describe('getFilteredTools: the tool definitions the model receives', () => {
  const registry = [...LEMLIST_TOOLS, 'wait_seconds', 'read_brand_guidelines'];

  it('flag off: no Lemlist definition for a session with no skill filter and a subscription that allows everything', async () => {
    withRegistry(registry);
    const defs = await svc.getFilteredTools('u1', undefined, ['*']);
    expect(namesOf(defs)).toEqual(['read_brand_guidelines', 'wait_seconds']);
  });

  it('flag off: none even when the skill filter itself names them', async () => {
    withRegistry(registry);
    const defs = await svc.getFilteredTools('u1', new Set([...LEMLIST_TOOLS, 'wait_seconds']), ['*']);
    expect(namesOf(defs)).toEqual(['wait_seconds']);
  });

  it('flag off: none for a narrow subscription either (foundation names are added to its allowed list)', async () => {
    withRegistry(registry);
    sub().resolveSkillsToToolNames.mockResolvedValue(['read_brand_guidelines']);
    const defs = await svc.getFilteredTools('u1', undefined, ['narrow']);
    expect(namesOf(defs).filter(n => n.includes('lemlist'))).toEqual([]);
    expect(namesOf(defs)).toEqual(['read_brand_guidelines', 'wait_seconds']);
  });

  it('flag off: none on the fail-closed path for an unresolved entitlement', async () => {
    withRegistry(registry);
    sub().resolveSkillsToToolNames.mockResolvedValue(null);
    const defs = await svc.getFilteredTools('u1', undefined, null);
    expect(namesOf(defs).filter(n => n.includes('lemlist'))).toEqual([]);
    expect(namesOf(defs)).toContain('wait_seconds');
  });

  it('flag on: all eight definitions are offered', async () => {
    process.env.LEMLIST_INTEGRATION_ENABLED = 'true';
    withRegistry(registry);
    const defs = await svc.getFilteredTools('u1', undefined, ['*']);
    expect(namesOf(defs).filter(n => n.includes('lemlist')).sort()).toEqual([...LEMLIST_TOOLS].sort());
    const withSkills = await svc.getFilteredTools('u1', ctx(), ['*']);
    expect(namesOf(withSkills).filter(n => n.includes('lemlist')).sort()).toEqual([...LEMLIST_TOOLS].sort());
  });

  it('is read on every call: the same service stops offering the tools the moment the flag goes off', async () => {
    withRegistry(registry);
    process.env.LEMLIST_INTEGRATION_ENABLED = 'true';
    expect(namesOf(await svc.getFilteredTools('u1', undefined, ['*'])).filter(n => n.includes('lemlist'))).toHaveLength(8);
    delete process.env.LEMLIST_INTEGRATION_ENABLED;
    expect(namesOf(await svc.getFilteredTools('u1', undefined, ['*'])).filter(n => n.includes('lemlist'))).toHaveLength(0);
  });
});
