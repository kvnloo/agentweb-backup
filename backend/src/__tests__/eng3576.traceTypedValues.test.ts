/**
 * ENG-3576: the admin agent run page showed passwords the agent typed into a web form. The trace is
 * built from chat history, which keeps the original call, and masked arguments by key name only.
 */
import { buildAgentRunSummaries, type AgentRunEventRow } from '../services/agentRunInspectorService';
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

it('still shows the trace when one stored call is nested too deeply to mask, and hides what that call typed', () => {
  const deep = `${'{"a":'.repeat(21000)}"${PASSWORD}"${'}'.repeat(21000)}`;
  const [call] = traceOf(FILL, deep, `typed ${PASSWORD}`).calls;
  expect(call.argsJson).toBe('[redacted]');
  expect(call.result).toBe('[redacted]');
});

it('gives the length of the masked result, so the size and the cut mark match the text shown', () => {
  const typeOne = { element: 'Code', ref: 'e5', text: '1' };
  const short = traceOf(TYPE, typeOne, '1 '.repeat(100)).calls[0];
  expect(short.resultChars).toBe(short.result!.length);
  expect(short.resultTruncated).toBe(false);
  const long = traceOf(TYPE, typeOne, '1 '.repeat(TRACE_LIMITS.resultChars / 2 - 10)).calls[0];
  expect(long.resultTruncated).toBe(true);
  expect(long.resultChars).toBeGreaterThan(long.result!.length);
});

describe('Diagnostics, for rows saved before typed text was masked', () => {
  const row = (eventType: string, dimensions: AgentRunEventRow['dimensions']) =>
    buildAgentRunSummaries([{ eventType, subjectId: 'r1', ts: '2026-12-01T00:00:00Z', dimensions } as AgentRunEventRow])[0];
  const failed = (dimensions: AgentRunEventRow['dimensions']) => row('agent_tool_failed', { toolName: FILL, ...dimensions });

  it('hides the typed text in a failed call and keeps the rest of the message', () => {
    const run = failed({ failedArgsJson: JSON.stringify(fill), errorMessage: `Could not fill e12 with ${PASSWORD}` });
    expect(JSON.stringify(run)).not.toContain(PASSWORD);
    expect(run.outcomes[0].errorMessage).toBe('Could not fill e12 with [redacted]');
    expect(run.outcomes[0].failedArgsJson).toContain('Password');
  });

  it.each([
    ['missing', undefined],
    ['cut', JSON.stringify(fill).slice(0, -4)],
    ['nested too deeply', `${'{"a":'.repeat(21000)}"${PASSWORD}"${'}'.repeat(21000)}`],
  ])('hides the whole message when the arguments are %s', (_name, failedArgsJson) => {
    const run = failed({ ...(failedArgsJson ? { failedArgsJson } : {}), errorMessage: `Could not fill e12 with ${PASSWORD}` });
    expect(JSON.stringify(run)).not.toContain(PASSWORD);
    expect(run.outcomes[0].errorMessage).toBe('[redacted]');
  });

  it('hides the half of the typed text that the stored message was cut in', () => {
    const stored = `${'x '.repeat(146)}${PASSWORD}`.slice(0, 300);
    expect(stored).toContain('made-up');
    expect(JSON.stringify(failed({ failedArgsJson: JSON.stringify(fill), errorMessage: stored }))).not.toContain('made');
  });

  describe('ENG-3601: a stored message of 300 characters, cut inside the typed text', () => {
    const PHRASE = 'correct horse battery staple';
    /** What Diagnostics shows when the stored message keeps only `kept` of the typed text, or of the quoted form of it. */
    const shown = (kept: string, typed: unknown = PHRASE, length = 300) => {
      const errorMessage = `${'x '.repeat(150).slice(0, length - 11 - kept.length)} fill with ${kept}`;
      expect(errorMessage).toHaveLength(length);
      return failed({ failedArgsJson: JSON.stringify({ element: 'Password', text: typed }), errorMessage }).outcomes[0].errorMessage;
    };

    it.each(Array.from({ length: PHRASE.length }, (_, i) => PHRASE.slice(0, i + 1)))('shows no part of "%s"', (kept) => {
      expect(shown(kept)).toMatch(/ fill with \[redacted\]$/);
    });

    it('hides a start that holds another typed value, a quoted form, and half an emoji', () => {
      expect(shown('correct horse ba', ['correct', PHRASE])).toMatch(/ fill with \[redacted\]$/);
      expect(shown('say \\"open ses', 'say "open sesame"')).toMatch(/ fill with \[redacted\]$/);
      // The table stores half a surrogate pair as U+FFFD.
      expect(shown('blue \uFFFD', 'blue \u{1F600} sky')).toMatch(/ fill with \[redacted\]$/);
      expect(shown('blue \uD83D', 'blue \u{1F600} sky')).toMatch(/ fill with \[redacted\]$/);
    });

    // The end can also hold typed text in a form the masker does not know.
    it.each([
      ['in another case', 'hunter22x', 'Hunter22x'],
      ['URL-encoded', 'hunter22x%40acme.com', 'hunter22x@acme.com'],
    ])('hides the last word when it is the typed text %s', (_label, kept, typed) => {
      expect(shown(kept, typed)).toMatch(/ fill with …$/);
    });

    it('hides the last word when the typed text was saved only as the label of the field', () => {
      const errorMessage = `${'x '.repeat(145)} hunter22x`;
      expect(errorMessage).toHaveLength(300);
      const run = failed({ failedArgsJson: JSON.stringify({ fields: [{ label: 'hunter22x', ref: 'e1' }] }), errorMessage });
      expect(run.outcomes[0].errorMessage).toMatch(/ x {2}…$/);
    });

    it('keeps a message that was cut somewhere else, up to its last word', () => {
      expect(shown('a locator')).toMatch(/ fill with a …$/);
    });

    it('leaves a shorter message as it is', () => {
      expect(shown('correct horse', PHRASE, 299)).toMatch(/ fill with correct horse$/);
    });
  });

  it('hides it in the arguments of a decision', () => {
    const preview = JSON.stringify([{ tool: FILL, args: fill }, { tool: 'list_leads', args: { status: 'ACTIVE' } }]);
    const run = row('agent_decision', { toolNames: `${FILL},list_leads`, toolArgsPreview: preview });
    expect(JSON.stringify(run)).not.toContain(PASSWORD);
    expect(run.decisions[0].toolArgsPreview).toContain('ACTIVE');
    expect(row('agent_decision', { toolNames: FILL, toolArgsPreview: `${preview.slice(0, 130)}...` }).decisions[0].toolArgsPreview).toBe('[redacted]');
  });

  it('leaves other tools and already masked rows as they are', () => {
    const other = { toolName: 'list_leads', failedArgsJson: '{"value":"ACTIVE"}', errorMessage: 'ACTIVE is not allowed' };
    expect(row('agent_tool_failed', other).outcomes[0]).toMatchObject({ errorMessage: other.errorMessage, failedArgsJson: other.failedArgsJson });
    const parse = 'Failed to parse arguments: [redacted] is not valid JSON';
    expect(failed({ errorMessage: parse }).outcomes[0].errorMessage).toBe(parse);
  });
});
