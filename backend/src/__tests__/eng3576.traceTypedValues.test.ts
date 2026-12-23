/**
 * ENG-3576: the admin agent run page showed passwords the agent typed into a web form. The trace is
 * built from chat history, which keeps the original call, and masked arguments by key name only.
 */
import { buildAgentRunTrace, TRACE_LIMITS } from '../services/agentRunTrace';
import { renderTraceForJudge } from '../services/taskSuccessJudge';

const PASSWORD = 'made-up-pass';
const FILL = 'playwright_browser_fill_form';
const TYPE = 'playwright_browser_type';

function traceOf(name: string, args: unknown, result: string, metaError?: string) {
  return buildAgentRunTrace({
    sessionId: 's1',
    messages: [
      { messageIndex: 0, message: { role: 'user', content: 'Log in.' } },
      { messageIndex: 1, message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } }] } },
      { messageIndex: 2, message: { role: 'tool', tool_call_id: 'c1', content: result } },
      { messageIndex: 3, message: { role: 'assistant', content: 'Done.', ...(metaError ? { metadata: { toolCalls: [{ id: 'c1', error: metaError }] } } : {}) } },
    ],
  });
}

const fill = { fields: [{ name: 'Password', ref: 'e12', type: 'textbox', value: PASSWORD }] };
const type = { element: 'Password', ref: 'e12', text: PASSWORD };

describe.each([[FILL, fill], [TYPE, type]])('%s', (tool, args) => {
  it('hides the typed text in the arguments and the result, and keeps the field name', () => {
    const trace = traceOf(tool, args, `Ran Playwright code:\nawait page.getByRole('textbox').fill('${PASSWORD}');`);
    const [call] = trace.calls;
    expect(JSON.stringify(trace)).not.toContain(PASSWORD);
    expect(call.argsJson).toContain('Password');
    expect(call.argsJson).toContain('[redacted]');
    expect(call.argsPreview).toContain('Password');
    expect(call.result).toContain("fill('[redacted]')");
  });

  it.each([
    ['from the result', `Tool Error: ${tool}\nReason: Could not type ${PASSWORD} into e12`, undefined],
    ['from the timing record', 'no answer', `Could not type ${PASSWORD} into e12`],
  ])('hides it in the error of a failed call, %s', (_label, result, metaError) => {
    const trace = traceOf(tool, args, result, metaError);
    expect(trace.calls[0].status).toBe('failed');
    expect(trace.calls[0].error).toBe('Could not type [redacted] into e12');
    expect(JSON.stringify(trace)).not.toContain(PASSWORD);
  });

  it('hides it in the text the success judge reads', () => {
    const text = renderTraceForJudge(traceOf(tool, args, `typed ${PASSWORD}`));
    expect(text).toContain(tool);
    expect(text).not.toContain(PASSWORD);
  });
});

it('hides the typed text when the cut falls inside it', () => {
  const filler = 'x '.repeat(TRACE_LIMITS.resultChars / 2 - 2);
  expect(traceOf(TYPE, type, `${filler}${PASSWORD}`).calls[0].result).not.toContain('made');
});

it('hides arguments that are not valid JSON, and the part of them the parser quotes', () => {
  const sent = '{"ref":"e1","text":hunter22}';
  let message = '';
  try { JSON.parse(sent); } catch (error) { message = (error as Error).message; }
  const trace = traceOf(TYPE, sent, `Tool Error: ${TYPE}\nReason: Failed to parse arguments: ${message}`);
  expect(JSON.stringify(trace)).not.toContain('hunter');
  expect(trace.calls[0].argsJson).toBe('[redacted]');
  expect(trace.calls[0].error).toContain('Failed to parse arguments: [redacted]');
});

it('shows the arguments, result and error of other tools as before', () => {
  const [call] = traceOf('list_leads', { filters: [{ field: 'status', value: 'ACTIVE' }] }, 'Tool Error: list_leads\nReason: ACTIVE is not allowed').calls;
  expect(JSON.parse(call.argsJson)).toEqual({ filters: [{ field: 'status', value: 'ACTIVE' }] });
  expect(call.error).toBe('ACTIVE is not allowed');
  expect(traceOf('list_leads', '{broken', 'ok').calls[0].argsJson).toBe('{broken');
});
