/**
 * ENG-2840 (W2-11a): Emma's registered `perform_deep_research` and `create_html_template` (emma/tools.ts) pass the MCP routes' context
 * field (`deepResearchRun`, `htmlTemplateCreateLimits`) to the impl only when it is present. Emma's own context never has it, and then
 * the impl gets exactly the arguments it got before (no extra trailing argument).
 */
jest.mock('../emma/impl/htmlCreation', () => ({ createHtmlFile: jest.fn(), createHtmlTemplate: jest.fn() }));
jest.mock('../emma/impl/searchResearch', () => ({ ...jest.requireActual('../emma/impl/searchResearch'), performDeepResearchTool: jest.fn() }));
jest.mock('../services/agentModeService', () => ({
  agentModeService: new Proxy({}, { get: () => jest.fn().mockResolvedValue({ success: true }) }),
}));

import { emmaToolRegistry } from '../emma/registry';
import * as htmlCreationImpl from '../emma/impl/htmlCreation';
import * as searchResearchImpl from '../emma/impl/searchResearch';
import '../emma/tools';

const research = searchResearchImpl.performDeepResearchTool as jest.Mock;
const template = htmlCreationImpl.createHtmlTemplate as jest.Mock;
const EMMA_CONTEXT = { userId: 'u1', sessionId: 's1', llmModel: 'm', service: {} };

beforeEach(() => jest.clearAllMocks());

it('perform_deep_research: Emma\'s call keeps its six arguments', async () => {
  await emmaToolRegistry.getTool('perform_deep_research')!.execute({ topic: 'T', depth: 'overview', focus_areas: ['a'] }, EMMA_CONTEXT);
  expect(research.mock.calls[0]).toStrictEqual(['T', undefined, 'professional', 'overview', ['a'], 'u1']);
});

it('perform_deep_research: the route\'s run is passed as the seventh argument', async () => {
  const run = { deadlineAt: 123, includeReport: true };
  await emmaToolRegistry.getTool('perform_deep_research')!.execute({ topic: 'T', tone: 'casual' }, { userId: 'u1', deepResearchRun: run });
  expect(research.mock.calls[0]).toStrictEqual(['T', undefined, 'casual', 'detailed', undefined, 'u1', run]);
});

it('create_html_template: Emma\'s call keeps its eight arguments', async () => {
  await emmaToolRegistry.getTool('create_html_template')!.execute({ html_source: '<p>x</p>', template_name: 'n' }, EMMA_CONTEXT);
  expect(template.mock.calls[0]).toStrictEqual(['<p>x</p>', undefined, 'n', undefined, '', 'u1', 's1', undefined]);
});

it('create_html_template: the route\'s limits are passed as the ninth argument', async () => {
  const limits = { maxTemplates: 25, maxSettingBytes: 300_000 };
  await emmaToolRegistry.getTool('create_html_template')!.execute(
    { html_source: '<p>x</p>', template_name: 'n', types: ['email'] }, { userId: 'u1', htmlTemplateCreateLimits: limits },
  );
  expect(template.mock.calls[0]).toStrictEqual(['<p>x</p>', undefined, 'n', undefined, '', 'u1', undefined, ['email'], limits]);
});
