import { ToolRegistry } from '../mcp/client/toolRegistry';
import { markAgentServerDisabled, markAgentServerEnabled, resetDisabledAgentServers } from '../mcp/client/disabledAgentServers';
import { classifyToolErrorClass } from '../utils/toolErrorClassifier';
import { classifyToolFailureType } from '../utils/toolFailureType';

jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));

const ctx = { userId: 'u1', sessionId: 's1', llmModel: 'm', service: {} } as any;

async function failureOf(name: string): Promise<Error> {
  try {
    await new ToolRegistry().execute(name, { url: 'https://ai2030.org/about/our-vision/' }, ctx);
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected a throw');
}

describe('ENG-3215: calls to a switched-off MCP server tool', () => {
  afterEach(() => resetDisabledAgentServers());

  it('names the tool as switched off, and classifies it as a catalog gap rather than a tool bug', async () => {
    markAgentServerDisabled('playwright');
    const err = await failureOf('playwright_browser_navigate');
    expect(err.message).toMatch(/is switched off for the agent/);
    expect(err.message).toMatch(/Do not retry/);
    expect(classifyToolErrorClass(err)).toBe('tool_unavailable');
    expect(classifyToolFailureType(classifyToolErrorClass(err), err.message)).toBe('model_uninstalled_tool');
    // Message-only (backfill) path agrees.
    expect(classifyToolFailureType(undefined, err.message)).toBe('model_uninstalled_tool');
  });

  it('keeps a genuinely unknown tool as Unknown tool', async () => {
    markAgentServerDisabled('playwright');
    expect((await failureOf('playwrightx_navigate')).message).toBe('Unknown tool: playwrightx_navigate');
    expect((await failureOf('made_up_tool')).message).toBe('Unknown tool: made_up_tool');
  });

  it('stops refusing once the server is enabled again', async () => {
    markAgentServerDisabled('playwright');
    markAgentServerEnabled('playwright');
    expect((await failureOf('playwright_browser_navigate')).message).toBe('Unknown tool: playwright_browser_navigate');
  });
});
