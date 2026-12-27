/**
 * ENG-2840: an Emma turn that outlives our 5-minute wait. The turn keeps running on the server, so the four tools that send one must answer
 * "still working, do not send it again" with the session to follow, never a bare error that invites a retry.
 */
const mockMcpFetch = jest.fn();
jest.mock('../mcp/server/httpClient', () => ({
  mcpFetch: (...args: any[]) => mockMcpFetch(...args),
  generateSelfCallToken: jest.fn().mockReturnValue('mock-token'),
  clearUserCache: jest.fn(),
}));

import { mcpToolRegistry } from '../mcp/server/registry';
import '../mcp/server/apiTools';
import '../mcp/server/workflowTools';
import { SelfCallTimeoutError } from '../mcp/server/selfCallTimeoutError';
import { EMMA_STILL_WORKING_MESSAGE } from '../mcp/server/emmaTurnCall';
import { sanitizePublicToolResult } from '../mcp/server/publicResponseSanitizer';

const CALLER = { userId: 'user-1', externalMcp: true };
const GENERATE = '/api/agent-mode/generate';

const run = (name: string, args: Record<string, unknown>) => mcpToolRegistry.getTool(name)!.execute(args, CALLER as any);
/** What an outside agent actually receives: the sanitised result, decoded. */
const decode = (name: string, result: any) => JSON.parse(sanitizePublicToolResult(result, name).content[0].text);

const TURN_TOOLS: Array<[string, Record<string, unknown>]> = [
  ['emma_send_message', { session_id: 'sess-9', message: 'find leads and invite them' }],
  ['emma_answer_question_deck', { session_id: 'sess-9', deck_id: 'deck-1', item_id: 'item-1', option_id: 'yes' }],
  ['emma_answer_work_plan_input', { session_id: 'sess-9', request_id: 'req-1', values: { goal: 'x' } }],
];

beforeEach(() => mockMcpFetch.mockReset());

describe.each(TURN_TOOLS)('%s when the wait runs out', (name, args) => {
  it('says Emma may still be working and which session to follow, and sends the turn once', async () => {
    mockMcpFetch.mockRejectedValueOnce(new SelfCallTimeoutError('MCP self-call POST /api/agent-mode/generate failed'));

    const answer = decode(name, await run(name, args));

    expect(answer).toEqual({ content: EMMA_STILL_WORKING_MESSAGE, stillBuilding: true, waitTimedOut: true, sessionId: 'sess-9' });
    expect(mockMcpFetch).toHaveBeenCalledTimes(1);
    expect(mockMcpFetch.mock.calls[0][0]).toMatchObject({ method: 'POST', path: GENERATE });
  });

  it('still fails on any other error', async () => {
    mockMcpFetch.mockRejectedValueOnce(new Error('API error (409): This session is already generating'));

    await expect(run(name, args)).rejects.toThrow('already generating');
  });
});

describe('emma_run_marketing_task when the wait runs out', () => {
  it('returns the new task id as running, so the caller can follow it instead of starting a second one', async () => {
    mockMcpFetch
      .mockResolvedValueOnce({ sessionId: 'sess-new' })
      .mockRejectedValueOnce(new SelfCallTimeoutError('MCP self-call POST /api/agent-mode/generate failed'));

    const answer = decode('emma_run_marketing_task', await run('emma_run_marketing_task', { goal: 'invite 20 traders' }));

    expect(answer).toMatchObject({ task_id: 'sess-new', status: 'running', completion_confirmed: false, result: EMMA_STILL_WORKING_MESSAGE });
    expect(answer.next).toContain('Do not call this tool again');
    expect(answer.next).toContain('false with no new reply does not mean the work finished');
    // No session read: an unfinished turn has nothing to confirm yet.
    expect(mockMcpFetch.mock.calls.map((c) => c[0].path)).toEqual(['/api/agent-mode/sessions', GENERATE]);
  });

  // ENG-3839: the session exists by then, and Emma may have done part of the work in it.
  it.each([
    ['a new session', {}, 'sess-new'],
    ['the caller\'s own task_id', { task_id: 'sess-own' }, 'sess-own'],
  ])('names %s when the turn fails, and is a failed call', async (_label, args, taskId) => {
    if (taskId === 'sess-new') mockMcpFetch.mockResolvedValueOnce({ sessionId: 'sess-new' });
    mockMcpFetch.mockRejectedValueOnce(new Error('API error (500): boom'));

    const result: any = await run('emma_run_marketing_task', { goal: 'invite 20 traders', ...args });

    expect(result.isError).toBe(true);
    expect(sanitizePublicToolResult(result, 'emma_run_marketing_task').isError).toBe(true);
    expect(decode('emma_run_marketing_task', result)).toEqual({ status: 'unconfirmed', task_id: taskId, completion_confirmed: false, error: 'API error (500): boom' });
    expect(mockMcpFetch.mock.calls[mockMcpFetch.mock.calls.length - 1][0].path).toBe(GENERATE);
  });

  it('still throws when the session request fails, because nothing was made', async () => {
    mockMcpFetch.mockRejectedValueOnce(new Error('API error (500): boom'));

    await expect(run('emma_run_marketing_task', { goal: 'invite 20 traders' })).rejects.toThrow('API error (500): boom');
    expect(mockMcpFetch).toHaveBeenCalledTimes(1);
  });

  it('keeps the long-build wording when the route itself says it detached', async () => {
    mockMcpFetch
      .mockResolvedValueOnce({ sessionId: 'sess-new' })
      .mockResolvedValueOnce({ content: 'still building', stillBuilding: true, runId: 'run-1' });

    const answer = decode('emma_run_marketing_task', await run('emma_run_marketing_task', { goal: 'build a page' }));

    expect(answer).toMatchObject({ status: 'running', run_id: 'run-1' });
    expect(answer.next).toContain('detached into a longer build');
  });
});

describe('emma_get_session on a long session, as an outside agent receives it', () => {
  const history = (count: number) => Array.from({ length: count }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user', content: `message ${i}`, timestamp: `t${i}`, metadata: { timestamp: `t${i}`, n: i },
  }));
  const read = async (session: Record<string, unknown>, context: Record<string, unknown> = CALLER) => {
    mockMcpFetch.mockResolvedValueOnce(session);
    const result = await mcpToolRegistry.getTool('emma_get_session')!.execute({ session_id: 'sess-9' }, context as any);
    return context.externalMcp ? decode('emma_get_session', result) : JSON.parse((result as any).content[0].text);
  };

  it('keeps the working state and the newest messages, and counts the earlier ones it left out', async () => {
    const messages = history(3000);
    // isGenerating follows the messages, as the session route sends it.
    const answer = await read({ sessionId: 'sess-9', userId: 'user-1', messages, isGenerating: true });

    expect(answer.isGenerating).toBe(true);
    expect(answer.userId).toBe('user-1');
    expect(answer.completion_confirmed).toBe(false);
    expect(answer.omittedEarlierMessages).toBeGreaterThan(0);
    expect(answer.omittedEarlierMessages + answer.messages.length).toBe(3000);
    expect(answer.messages[answer.messages.length - 1]).toEqual(messages[2999]);
    // Nothing left in the answer ran past the sanitiser's budget.
    expect(answer.messages.every((m: any) => m && m.content && m.metadata?.n !== null)).toBe(true);
  });

  it('leaves a short session whole', async () => {
    const messages = history(4);
    const answer = await read({ sessionId: 'sess-9', messages, isGenerating: false });

    expect(answer.messages).toEqual(messages);
    expect(answer).not.toHaveProperty('omittedEarlierMessages');
    expect(answer.isGenerating).toBe(false);
  });

  it('still shows what the newest reply says when that reply alone is over the budget', async () => {
    const huge = { metadata: { rows: Array.from({ length: 3000 }, (_, i) => ({ a: i, b: i, c: i })) }, content: 'the final reply', role: 'assistant', timestamp: 't' };
    const answer = await read({ sessionId: 'sess-9', messages: [...history(5), huge], isGenerating: false });

    expect(answer.isGenerating).toBe(false);
    expect(answer.messages).toHaveLength(6);
    expect(answer.messages[5]).toEqual({ role: 'assistant', content: 'the final reply', timestamp: 't', detailsOmitted: true });
    expect(answer.messages.slice(0, 5)).toEqual(history(5));
    expect(answer).not.toHaveProperty('omittedEarlierMessages');
  });

  it('keeps the text of a heavy reply behind a newer message, and everything older', async () => {
    const question = { role: 'user', content: 'invite the traders', timestamp: 't1' };
    const reply = { role: 'assistant', content: 'invited 12 of 20', timestamp: 't2', metadata: { rows: Array.from({ length: 1200 }, (_, i) => ({ a: i, b: i, c: i, d: i, e: i, f: i, g: i, h: i })) } };
    const followUp = { role: 'user', content: 'and the rest?', timestamp: 't3' };
    const answer = await read({ sessionId: 'sess-9', messages: [question, reply, followUp], isGenerating: true });

    expect(answer.isGenerating).toBe(true);
    expect(answer.messages).toEqual([question, { role: 'assistant', content: 'invited 12 of 20', timestamp: 't2', detailsOmitted: true }, followUp]);
    expect(answer).not.toHaveProperty('omittedEarlierMessages');
  });

  it('gives in-process callers the whole session', async () => {
    const answer = await read({ sessionId: 'sess-9', messages: history(3000), isGenerating: true }, { userId: 'user-1' });

    expect(answer.messages).toHaveLength(3000);
    expect(answer).not.toHaveProperty('omittedEarlierMessages');
  });
});

// ENG-3902: an empty goal left an empty chat behind and answered "unconfirmed"; spaces started a real turn on nothing.
describe('a goal or message without text', () => {
  it.each([undefined, null, 7, '', ' \n\t'])('%j is refused before a chat is made or a turn starts', async (blank) => {
    await expect(run('emma_run_marketing_task', { goal: blank })).rejects.toThrow('emma_run_marketing_task: goal must not be empty. Nothing was changed.');
    await expect(run('emma_run_marketing_task', { goal: blank, task_id: 'sess-9' })).rejects.toThrow('goal must not be empty');
    await expect(run('emma_send_message', { session_id: 'sess-9', message: blank, media_urls: [] })).rejects.toThrow('emma_send_message: message must not be empty. Nothing was changed.');
    expect(mockMcpFetch).not.toHaveBeenCalled();
  });

  it('spaces still go with an image, and a message is sent as it was given', async () => {
    mockMcpFetch.mockResolvedValue({ content: 'ok' });
    await run('emma_send_message', { session_id: 'sess-9', message: ' ', media_urls: ['https://x.test/a.png'] });
    await run('emma_send_message', { session_id: 'sess-9', message: ' hi ' });
    expect(mockMcpFetch.mock.calls.map((c) => c[0].body.userMessage)).toEqual([' ', ' hi ']);
  });
});
