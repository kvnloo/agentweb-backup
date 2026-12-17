/**
 * ENG-3401: the check that decides whether a sequence step would reach a lead with literal {{...}} text. It renders the
 * template the way the drip worker does and reads what is left, so these include hostile / near-miss spellings that a
 * name list would wave through.
 */

import {
  unrenderedTokens,
  unsupportedVariablesInStep,
  unsupportedVariablesInSteps,
  unsupportedVariablesError,
  SUPPORTED_VARIABLE_SPELLINGS,
} from '../utils/emailVariables';

describe('unrenderedTokens', () => {
  it('supported spellings render away', () => {
    const t = '{{firstName}} {{lastName}} {{email}} {{company}} {{title}} {{senderName}} {{senderEmail}} {{first name}} {{Last Name}} {{customFields.region}} {{customFields.any thing}}';
    expect(unrenderedTokens(t, 'subject')).toEqual([]);
    expect(unrenderedTokens(t, 'body')).toEqual([]);
  });

  it('unknown names are reported as written', () => {
    expect(unrenderedTokens('Hi {{companyName}}, {{signature}} {{company_name}} {{FirstName}}', 'body'))
      .toEqual(['{{companyName}}', '{{signature}}', '{{company_name}}', '{{FirstName}}']);
  });

  it('near misses the renderer does not replace are reported (spaces inside the braces, an empty token)', () => {
    expect(unrenderedTokens('Hi {{ firstName }} {{}}', 'subject')).toEqual(['{{ firstName }}', '{{}}']);
  });

  it('{{unsubscribeUrl}} / {{unsubscribe_url}} are fine in a body, not in a subject or a LinkedIn message', () => {
    expect(unrenderedTokens('<a href="{{unsubscribeUrl}}">x</a> {{unsubscribe_url}}', 'body')).toEqual([]);
    expect(unrenderedTokens('{{unsubscribeUrl}}', 'subject')).toEqual(['{{unsubscribeUrl}}']);
    expect(unrenderedTokens('{{unsubscribe_url}}', 'text')).toEqual(['{{unsubscribe_url}}']);
  });

  it('an unclosed "{{" is reported; minified CSS ending in "}}" is not', () => {
    expect(unrenderedTokens('Hi {{firstName', 'subject')).toEqual(['{{firstName']);
    expect(unrenderedTokens('<style>@media(max-width:600px){.a{width:100%}}</style><p>Hi {{firstName}}</p>', 'body')).toEqual([]);
  });

  it('nested braces around a supported name still leave literal braces, and are reported', () => {
    expect(unrenderedTokens('{{{{firstName}}}}', 'subject')).toEqual(['{{}}']);
  });

  it('a long token is truncated in the report; non-strings and empty input are clean', () => {
    const long = `{{${'x'.repeat(200)}}}`;
    expect(unrenderedTokens(long, 'body')[0].length).toBeLessThanOrEqual(80);
    expect(unrenderedTokens('', 'body')).toEqual([]);
    expect(unrenderedTokens(undefined as any, 'body')).toEqual([]);
    expect(unrenderedTokens({ toString: () => '{{x}}' } as any, 'body')).toEqual([]);
  });
});

describe('unsupportedVariablesInStep / InSteps', () => {
  it('an email step is judged on subject + body; a stale messageText on it is ignored', () => {
    expect(unsupportedVariablesInStep({ channel: 'email', subject: '{{a}}', bodyHtml: '{{b}} {{a}}', messageText: '{{c}}' })).toEqual(['{{a}}', '{{b}}']);
  });

  it('a LinkedIn step (any casing / spacing of the channel) is judged on messageText only', () => {
    expect(unsupportedVariablesInStep({ channel: ' LinkedIn ', subject: '{{a}}', messageText: 'Hey {{c}}' })).toEqual(['{{c}}']);
  });

  it('a step with no channel is an email step (the worker default)', () => {
    expect(unsupportedVariablesInStep({ subject: 'x', bodyHtml: '{{signature}}' })).toEqual(['{{signature}}']);
  });

  it('non-string fields and junk steps are not crashes', () => {
    expect(unsupportedVariablesInStep({ channel: 'email', subject: 42, bodyHtml: ['{{x}}'] } as any)).toEqual([]);
    expect(unsupportedVariablesInStep(null)).toEqual([]);
    expect(unsupportedVariablesInSteps('nope')).toEqual([]);
    expect(unsupportedVariablesInSteps([null, 7, { bodyHtml: '{{x}}' }, { bodyHtml: '{{x}} {{y}}' }])).toEqual(['{{x}}', '{{y}}']);
  });
});

describe('unsupportedVariablesError', () => {
  it('names the tokens and every supported spelling', () => {
    const e = unsupportedVariablesError(['{{companyName}}'], 'enroll leads');
    expect(e.code).toBe('unsupported_variables');
    expect(e.unsupported).toEqual(['{{companyName}}']);
    expect(e.message).toContain('Cannot enroll leads');
    for (const s of SUPPORTED_VARIABLE_SPELLINGS) expect(e.message).toContain(s);
    expect(SUPPORTED_VARIABLE_SPELLINGS).toEqual(expect.arrayContaining(['{{firstName}}', '{{company}}', '{{first name}}']));
  });
});

describe('hostile length', () => {
  it('a long run of unclosed custom-field tokens is judged in linear time, and still reported', () => {
    const started = Date.now();
    expect(unrenderedTokens('{{customFields.'.repeat(60_000), 'body').length).toBeGreaterThan(0);
    expect(Date.now() - started).toBeLessThan(1500);
  });
});
