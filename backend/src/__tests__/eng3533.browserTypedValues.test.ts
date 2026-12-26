/**
 * ENG-3533: a failed browser form call stored the typed password in Dev-AW-LoopEvents, because the
 * recorder masked by key name and form fields arrive as `{ name, ref, value }`.
 */
import { AgentRunRecorder } from '../loops/instances/agent-mode/runRecorder';
import type { DynamoAttributeMap, DynamoPort } from '../loops/core/ports';

const PASSWORD = `Made-up"Pa'ss$1\\9`;
const FILL = 'playwright_browser_fill_form';
const TYPE = 'playwright_browser_type';

async function recordFailure(toolName: string, args: unknown, error: unknown = new Error('Ref not found')) {
  const items: DynamoAttributeMap[] = [];
  const port: DynamoPort = {
    putItem: jest.fn(async (_table: string, item: DynamoAttributeMap) => { items.push(item); }),
    getItem: jest.fn(async () => null),
    query: jest.fn(async () => ({ items: [] })),
  };
  await new AgentRunRecorder(port, { now: () => new Date('2026-12-23T00:00:00Z') }).toolFailed('run-1', { toolName, error, args });
  const dimensions = (items[0] as any).dimensions;
  return { dimensions, args: dimensions.failedArgsJson && JSON.parse(dimensions.failedArgsJson), row: JSON.stringify(items[0]) };
}

it.each([
  ['one long text', 'hunter22 '.repeat(20_000)],
  ['JSON with many words', JSON.stringify(Array.from({ length: 10_000 }, (_, i) => `hunter${i}`))],
  ['JSON with many short words', JSON.stringify([...Array.from({ length: 10_000 }, (_, i) => i.toString(36)), 'hunter22'])],
])('a very long typed text is masked and its row is kept: %s', async (_label, text) => {
  const { args, dimensions } = await recordFailure(TYPE, { ref: 'target', text }, new Error(`Could not type "${text}" or "hunter22"`));
  expect(args).toEqual({ ref: 'target', text: '[redacted]' });
  expect(dimensions.errorMessage).toMatch(/^Could not type "\[redacted\]"/);
  expect(dimensions.errorMessage).not.toContain('hunter1');
});

describe('typed browser values never reach the failed-call row', () => {
  it.each([
    ['fields with a ref', { fields: [{ name: 'Password', ref: 'e12', type: 'textbox', value: PASSWORD }] }],
    ['fields with a selector', { fields: [{ name: 'Password', selector: '#pw', value: PASSWORD }] }],
    ['fields with only a name', { fields: [{ name: 'Password', value: PASSWORD }] }],
    ['elements with a ref', { elements: [{ element: 'Password', ref: 'e12', value: PASSWORD }] }],
    ['elements with a selector', { elements: [{ selector: '#pw', text: PASSWORD }] }],
    ['elements with only a name', { elements: [{ name: 'Password', value: PASSWORD }] }],
    ['a value key nobody expected', { fields: [{ name: 'Password', ref: 'e12', fill_with: PASSWORD }] }],
    ['typed text under "type"', { fields: [{ name: 'Password', ref: 'e12', type: PASSWORD }] }],
    ['the field list as a JSON string', { fields: JSON.stringify([{ name: 'Password', ref: 'e12', value: PASSWORD }]) }],
    ['a field list that is not valid JSON', { fields: `[{name: Password, value: ${PASSWORD}` }],
  ])('%s', async (_label, args) => {
    const { row } = await recordFailure(FILL, args);
    expect(row).not.toContain('Made-up');
    expect(row).toContain('[redacted]');
  });

  it('playwright_browser_type', async () => {
    const { args, row } = await recordFailure(TYPE, { element: 'Password', ref: 'e12', text: PASSWORD, submit: true });
    expect(row).not.toContain('Made-up');
    expect(args).toEqual({ element: 'Password', ref: 'e12', text: '[redacted]', submit: true });
  });

  it.each(['name', 'element', 'selector'])('the password repeated in "%s"', async (key) => {
    const { args, row } = await recordFailure(FILL, { fields: [{ [key]: `Password field, type ${PASSWORD}`, ref: 'e12', value: PASSWORD }] });
    expect(row).not.toContain('Made-up');
    expect(args.fields[0]).toEqual({ [key]: 'Password field, type [redacted]', ref: 'e12', value: '[redacted]' });
  });

  it.each([
    ['a character key', 'playwright_browser_press_key', { key: 'q' }, { key: '[redacted]' }],
    ['a shifted character key', 'playwright_browser_press_key', { key: 'Shift+Q' }, { key: '[redacted]' }],
    ['a whole password sent as a key', 'playwright_browser_press_key', { key: PASSWORD }, { key: '[redacted]' }],
    ['a chosen option', 'playwright_browser_select_option', { element: 'Birth year', ref: 'e4', values: ['1984'] }, { element: 'Birth year', ref: 'e4', values: ['[redacted]'] }],
    ['a prompt answer', 'playwright_browser_handle_dialog', { accept: true, promptText: PASSWORD }, { accept: true, promptText: '[redacted]' }],
  ])('%s', async (_label, tool, input, expected) => {
    expect((await recordFailure(tool, input)).args).toEqual(expected);
  });

  it.each(['Enter', 'ArrowLeft', 'Shift+Tab', 'Control+a', 'F5'])('keeps the key name %s', async (key) => {
    expect((await recordFailure('playwright_browser_press_key', { key })).args).toEqual({ key });
  });

  it.each([
    ['typed text', TYPE, { ref: 'e1', text: '{"name":"hunter22"}' }],
    ['typed text with a field list inside', TYPE, { ref: 'e1', text: '{"fields":[{"name":"hunter22"}]}' }],
    ['a field value', FILL, { fields: [{ name: 'Config', ref: 'e1', value: '[{"label":"hunter22"}]' }] }],
    ['a field value sent as an object', FILL, { fields: [{ name: 'Config', ref: 'e1', value: { description: 'hunter22' } }] }],
    ['a chosen option', 'playwright_browser_select_option', { ref: 'e1', values: ['{"name":"hunter22"}'] }],
  ])('masks JSON the agent typed, also where the error quotes a part of it: %s', async (_label, tool, input) => {
    const { row } = await recordFailure(tool, input, new Error('Cannot use hunter22 here'));
    expect(row).not.toContain('hunter22');
    expect(row).toContain('Cannot use [redacted] here');
  });

  it.each([
    ['an object', TYPE, { ref: 'e1', text: { hunter22: 1 } }],
    ['an object inside a list', 'playwright_browser_select_option', { ref: 'e1', values: [{ hunter22: true }] }],
    ['an object as a field value', FILL, { fields: [{ name: 'Config', ref: 'e1', value: { hunter22: { on: true } } }] }],
    ['a JSON string', TYPE, { ref: 'e1', text: '{"hunter22":1}' }],
  ])('masks the keys of what was typed: %s', async (_label, tool, input) => {
    const { row } = await recordFailure(tool, input, new Error('Cannot use hunter22 here'));
    expect(row).not.toContain('hunter22');
    expect(row).toContain('Cannot use [redacted] here');
  });

  it.each([
    ['typed text', TYPE, { ref: 'e1', text: '{"user":"ada","pass":"hunter22"' }],
    ['typed text with an unquoted value', TYPE, { ref: 'e1', text: '{pass: hunter22}' }],
    ['a field value', FILL, { fields: [{ name: 'Config', ref: 'e1', value: '[{"pass":"hunter22"]' }] }],
    ['a field list sent as text', FILL, { fields: '[{"name":"Password","ref":"e1","value":"hunter22"}' }],
  ])('masks broken JSON the agent typed, also where the error quotes a part of it: %s', async (_label, tool, input) => {
    const { row } = await recordFailure(tool, input, new Error('Cannot use hunter22 here'));
    expect(row).not.toContain('hunter22');
    expect(row).toContain('Cannot use [redacted] here');
  });

  it('masks a parser quote that is cut in the middle of the typed text', async () => {
    const text = '{"pass":Made-up-pass-1234567890}';
    let message = '';
    try { JSON.parse(text); } catch (error) { message = (error as Error).message; }
    expect(message).toContain('Made-');
    const { dimensions } = await recordFailure(TYPE, { ref: 'e1', text }, new Error(message));
    expect(dimensions.errorMessage).not.toContain('Made-');
    expect(dimensions.errorMessage).toContain('is not valid JSON');
  });

  it('a typed sentence that starts with a bracket does not blank its words in the message', async () => {
    const { dimensions } = await recordFailure(TYPE, { ref: 'e1', text: '[Draft] Waiting for the team' }, 'Timeout waiting for the field');
    expect(dimensions.errorMessage).toBe('Timeout waiting for the field');
  });

  it('keeps the field names when the fields are sent as an object', async () => {
    const { args } = await recordFailure(FILL, { fields: { Password: PASSWORD } });
    expect(args).toEqual({ fields: { Password: '[redacted]' } });
  });

  it('masks a typed "false" in the description, but not a checkbox state', async () => {
    const typed = await recordFailure(TYPE, { ref: 'e1', element: 'Answer, type false', text: 'false' });
    expect(typed.args.element).toBe('Answer, type [redacted]');
    const box = await recordFailure(FILL, { fields: [{ name: 'Terms', type: 'checkbox', value: 'true' }] }, 'expected true');
    expect(box.dimensions.errorMessage).toBe('expected true');
  });

  it('masks a numeric code', async () => {
    const { args } = await recordFailure(TYPE, { ref: 'e3', text: 481516 });
    expect(args.text).toBe('[redacted]');
  });

  it('keeps what is needed to diagnose the failure', async () => {
    const { args } = await recordFailure(FILL, {
      fields: [
        { name: 'Password', ref: 'e12', selector: '#pw', type: 'textbox', value: PASSWORD },
        { name: 'Remember me', ref: 'e13', type: 'checkbox', value: true },
      ],
    });
    expect(args).toEqual({
      fields: [
        { name: 'Password', ref: 'e12', selector: '#pw', type: 'textbox', value: '[redacted]' },
        { name: 'Remember me', ref: 'e13', type: 'checkbox', value: true },
      ],
    });
  });
});

describe('typed browser values never reach the stored error message', () => {
  const fields = { fields: [{ name: 'Password', ref: 'e12', value: PASSWORD }] };

  it.each([
    ['as typed', `Could not type ${PASSWORD} into e12`],
    ['quoted as JSON', `Invalid input: ${JSON.stringify({ value: PASSWORD })}`],
    ['quoted in a locator call', `locator.fill('${PASSWORD.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}') timed out`],
  ])('%s', async (_label, message) => {
    const { dimensions } = await recordFailure(FILL, fields, new Error(message));
    expect(dimensions.errorMessage).not.toContain('Made-up');
    expect(dimensions.errorMessage).toContain('[redacted]');
  });

  it('when the 300-character cut falls inside the password', async () => {
    const { dimensions } = await recordFailure(FILL, fields, `${'x'.repeat(292)}${PASSWORD}`);
    expect(dimensions.errorMessage).not.toContain('Made');
  });

  it.each([
    ['in the middle', '{"ref":"e1","text":hunter22}'],
    ['from the start', 'hunter22'],
    ['before a line break', '{"text":\n"hunter22" hunter22\n}'],
  ])('when the arguments are not valid JSON and the parser quotes them: %s', async (_label, sent) => {
    let message = '';
    try { JSON.parse(sent); } catch (error) { message = `Failed to parse arguments: ${(error as Error).message}`; }
    const { dimensions } = await recordFailure(TYPE, undefined, new Error(message));
    expect(dimensions.errorMessage).toMatch(/^Failed to parse arguments: /);
    expect(dimensions.errorMessage).not.toContain('hunter');
    expect(dimensions.errorMessage).toContain('JSON');
  });

  it('keeps a message without arguments that quotes nothing', async () => {
    const { dimensions } = await recordFailure(TYPE, undefined, new Error('Browser is not available'));
    expect(dimensions.errorMessage).toBe('Browser is not available');
  });

  it('a short value is masked on its own but not inside other words', async () => {
    const { dimensions } = await recordFailure(TYPE, { ref: 'e3', text: 'a' }, 'Cannot type "a" into a text area');
    expect(dimensions.errorMessage).toBe('Cannot type "[redacted]" into [redacted] text area');
  });
});

it('stores neither the arguments nor the message when they cannot be masked', async () => {
  const args = { fields: [{ name: 'Password', get value(): string { throw new Error('unreadable'); } }] };
  const { dimensions } = await recordFailure(FILL, args, new Error(`Could not type ${PASSWORD}`));
  expect(dimensions.failedArgsJson).toBeUndefined();
  expect(dimensions.errorMessage).toBe('[redacted: could not be masked]');
});

it('leaves other tools alone', async () => {
  const input = { filters: [{ field: 'status', value: 'ACTIVE' }], text: 'hello' };
  const { args, dimensions } = await recordFailure('call_meta_marketing_api', input, new Error('ACTIVE is not allowed'));
  expect(args).toEqual(input);
  expect(dimensions.errorMessage).toBe('ACTIVE is not allowed');
});
