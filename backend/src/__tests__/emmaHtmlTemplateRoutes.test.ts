/**
 * ENG-2840 (W2-11a): `POST /api/emma/new-html-template` (routes/emmaHtmlTemplateRoutes.ts). The body is checked by name and value; the
 * name, count and size limits are checked first from the stored list (no model call when refused); Emma's own tool runs through her
 * registry with `{ userId: req.user.userId, htmlTemplateCreateLimits }` only; the answer is built from fixed fields and Emma's raw error
 * never leaves.
 */
import express, { Router } from 'express';
import request from 'supertest';

const mockExecute = jest.fn();
jest.mock('../emma/registry', () => ({ emmaToolRegistry: { execute: (...args: unknown[]) => mockExecute(...args) } }));
jest.mock('../emma/tools', () => ({}));
const mockGetSetting = jest.fn();
jest.mock('../services/settingsService', () => ({ settingsService: { getSetting: (...a: unknown[]) => mockGetSetting(...a) } }));

import { registerHtmlTemplateRoutes, checkHtmlTemplateArgs, MAX_TEMPLATE_HTML_BYTES } from '../routes/emmaHtmlTemplateRoutes';
import { AGENT_TEMPLATE_LIMITS } from '../emma/impl/shared/htmlTemplateLimits';
import { EvaluationDenied } from '../services/evaluationPolicy';

const router = Router();
router.use((req: any, _res: any, next: any) => {
  req.user = { userId: 'caller-1', email: 'caller@example.com', isAdmin: true };
  req.delegateInfo = { adminUserId: 'admin-9', isDelegated: true };
  next();
});
registerHtmlTemplateRoutes(router);
const app = express();
app.use(express.json({ limit: '2mb' }));
app.use('/api/emma', router);
const post = (body: unknown) => request(app).post('/api/emma/new-html-template').send(body as any);

const HTML = '<table><tr><td>Hello Ann</td></tr></table>';
const VALID = { template_name: 'Welcome email', html: HTML };
const OK_RESULT = {
  success: true,
  template_id: 'tpl-1',
  template_name: 'Welcome email',
  type: ['email'],
  subject: 'Hi {{first_name}}',
  variables: ['first_name'],
  arrayVariables: [],
  message: 'should never leave',
  preview_note: 'should never leave',
  error: 'should never leave',
};
const stored = (templates: unknown[]) => ({ settingName: 'templates_caller-1', settingValue: JSON.stringify(templates) });

beforeEach(() => {
  mockExecute.mockReset();
  mockGetSetting.mockReset().mockResolvedValue(null);
});

describe('arguments', () => {
  it.each([
    [{ ...VALID, userId: 'victim' }, /not accepted/],
    [{ ...VALID, template_id: 'tpl-9' }, /not accepted/],
    [{ ...VALID, html_source: HTML }, /not accepted/],
    [{ ...VALID, session_id: 's' }, /not accepted/],
    [{ html: HTML }, /template_name is required/],
    [{ ...VALID, template_name: 'x'.repeat(101) }, /at most 100/],
    [{ ...VALID, template_name: ' Welcome' }, /without surrounding spaces/],
    [{ ...VALID, template_name: 'Wel\ncome' }, /one line/],
    [{ ...VALID, template_name: `Wel${String.fromCharCode(0x202e)}come` }, /control or invisible/],
    [{ ...VALID, template_name: `Wel${String.fromCharCode(0x200b)}come` }, /control or invisible/],
    [{ template_name: 'x' }, /html is required/],
    [{ ...VALID, html: 'https://example.com/template.html' }, /links are not fetched/],
    [{ ...VALID, html: '  HTTPS://169.254.169.254/latest' }, /links are not fetched/],
    [{ ...VALID, html: 's3://bucket/key.html' }, /links are not fetched/],
    [{ ...VALID, html: 'Plain text, no markup' }, /links are not fetched/],
    [{ ...VALID, html: `<p>${'x'.repeat(MAX_TEMPLATE_HTML_BYTES)}</p>` }, /bytes; at most 90000/],
    [{ ...VALID, html: `<p>a${String.fromCharCode(0)}b</p>` }, /control characters/],
    [{ ...VALID, subject: 'x'.repeat(301) }, /at most 300/],
    [{ ...VALID, subject: 'Hi\nthere' }, /subject must be one line/],
    [{ ...VALID, additional_instructions: 'x'.repeat(2001) }, /at most 2000/],
    [{ ...VALID, types: ['pdf'] }, /types must be/],
    [{ ...VALID, types: [] }, /types must be/],
    [{ ...VALID, types: ['email', 'email'] }, /each at most once/],
    [{ ...VALID, types: 'email' }, /types must be/],
  ])('refuses %j with 400 and reads or runs nothing', async (body, message) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(message);
    expect(mockGetSetting).not.toHaveBeenCalled();
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('counts the HTML limit in bytes and keeps invisible characters and line breaks inside the HTML', () => {
    expect(checkHtmlTemplateArgs({ ...VALID, html: `<p>${'é'.repeat(45_000)}</p>` }).ok).toBe(false);
    expect(checkHtmlTemplateArgs({ ...VALID, html: `<p>a${String.fromCharCode(0x200d)}b</p>\n<p>c</p>` }).ok).toBe(true);
    expect(checkHtmlTemplateArgs({ ...VALID, additional_instructions: 'One\n\tTwo', types: ['landing_page', 'email'] })).toEqual({
      ok: true, args: { ...VALID, additional_instructions: 'One\n\tTwo', types: ['landing_page', 'email'] },
    });
  });
});

describe('limits checked before Emma runs', () => {
  it('refuses a name already in use, ignoring case, with 409 and no model call', async () => {
    mockGetSetting.mockResolvedValue(stored([{ template_id: 'old', template_name: 'welcome EMAIL' }]));
    const res = await post(VALID);
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/A template named "Welcome email" already exists/);
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('reads the caller\'s own templates only', async () => {
    mockExecute.mockResolvedValue(OK_RESULT);
    await post(VALID);
    expect(mockGetSetting).toHaveBeenCalledWith('templates_caller-1');
  });

  it('refuses a full library (count) with 409', async () => {
    mockGetSetting.mockResolvedValue(stored(Array.from({ length: AGENT_TEMPLATE_LIMITS.maxTemplates }, (_, i) => ({ template_name: `t${i}` }))));
    const res = await post(VALID);
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/25 saved templates/);
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('refuses when the stored list plus this HTML would pass the size limit, with 409', async () => {
    mockGetSetting.mockResolvedValue(stored([{ template_name: 'big', html_content: 'x'.repeat(230_000) }]));
    const res = await post({ ...VALID, html: `<p>${'y'.repeat(80_000)}</p>` });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/more than the 300 KB/);
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('answers a stored value that is not a list, or a failed read, with a fixed 500 and no model call', async () => {
    mockGetSetting.mockResolvedValueOnce({ settingValue: '{not json' });
    expect((await post(VALID)).status).toBe(500);
    mockGetSetting.mockRejectedValueOnce(new Error('DynamoDB throttled sk-123'));
    const res = await post(VALID);
    expect(res.status).toBe(500);
    expect(res.body.message).toBe('The template could not be saved. Try again later.');
    expect(mockExecute).not.toHaveBeenCalled();
  });
});

describe('running Emma', () => {
  it('runs Emma\'s tool with the mapped arguments and { userId, htmlTemplateCreateLimits } only (no session, no delegate, no template_id)', async () => {
    mockExecute.mockResolvedValue(OK_RESULT);
    const res = await post({ ...VALID, subject: 'Hi {{first_name}}', additional_instructions: 'Add a CTA', types: ['email'] });
    expect(res.status).toBe(200);
    const [name, args, context] = mockExecute.mock.calls[0];
    expect(name).toBe('create_html_template');
    expect(args).toStrictEqual({ html_source: HTML, template_name: 'Welcome email', subject: 'Hi {{first_name}}', additional_instructions: 'Add a CTA', types: ['email'] });
    expect(context).toStrictEqual({ userId: 'caller-1', htmlTemplateCreateLimits: { maxTemplates: 25, maxSettingBytes: 300_000 } });
  });

  it('answers from fixed fields only', async () => {
    mockExecute.mockResolvedValue({ ...OK_RESULT, type: ['email', 'evil'], variables: ['first_name', 7] });
    const res = await post(VALID);
    expect(res.body).toStrictEqual({
      success: true, template_id: 'tpl-1', template_name: 'Welcome email', type: ['email'], subject: 'Hi {{first_name}}', variables: ['first_name'], arrayVariables: [],
    });
  });

  it.each([
    [{ success: false, code: 'template_name_taken', message: 'A template named "Welcome email" already exists. Choose another name: this tool never replaces a template.' }, 409, /already exists/],
    [{ success: false, code: 'template_limit', message: 'Your saved templates would take about 310 KB, more than the 300 KB that can be used this way.' }, 409, /300 KB/],
    [{ success: false, code: 'templates_changed', message: 'raw sk-123' }, 409, /changed while this one was being made/],
    [{ success: false, message: 'Templates are managed by your org admin', error: 'Permission denied' }, 403, /^Templates are managed by your org admin$/],
    [{ success: false, message: 'Failed to create HTML template', error: 'Bedrock sk-123 raw' }, 500, /could not be saved/],
    [{ success: false, code: 'templates_unreadable', message: 'x' }, 500, /could not be saved/],
    [{ success: true, template_id: '' }, 500, /could not be saved/],
  ])('maps Emma\'s answer %j to a fixed answer (%i) without her raw error', async (result, status, text) => {
    mockExecute.mockResolvedValue(result);
    const res = await post(VALID);
    expect(res.status).toBe(status);
    expect(res.body.message).toMatch(text);
    expect(JSON.stringify(res.body)).not.toMatch(/sk-123|raw|Permission denied/);
  });

  it('refuses a sandbox workspace (403) and hides a thrown error behind a fixed text (500)', async () => {
    mockExecute.mockRejectedValueOnce(new EvaluationDenied());
    expect((await post(VALID)).status).toBe(403);
    mockExecute.mockRejectedValueOnce(new Error('dynamo exploded with secret'));
    const res = await post(VALID);
    expect(res.status).toBe(500);
    expect(res.body.message).toBe('The template could not be saved. Try again later.');
  });
});

describe('public template names', () => {
  const lists = (own: unknown, shared: unknown) => mockGetSetting.mockImplementation(async (name: string) => {
    const value = name === 'templates_public' ? shared : own;
    return value === null ? null : { settingName: name, settingValue: typeof value === 'string' ? value : JSON.stringify(value) };
  });

  it.each(['multi_campaign_performance_report', 'MULTI_CAMPAIGN_PERFORMANCE_REPORT'])('refuses %s with 409 before any model call', async (template_name) => {
    lists(null, [{ template_id: 'public-1', template_name: ' Multi_Campaign_Performance_Report ' }]);
    const res = await post({ ...VALID, template_name });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe(`AgentWeb already provides a template named "${template_name}". Choose another name.`);
    expect(mockExecute).not.toHaveBeenCalled();
  });

  const at = (...codes: number[]) => String.fromCodePoint(...codes);
  it.each([
    ['a word joiner after it', `Weekly Report${at(0x2060)}`],
    ['a soft hyphen inside it', `Week${at(0xad)}ly Report`],
    ['an emoji selector and a tag character', `Weekly Report${at(0xfe0f, 0xe0041)}`],
    ['a Hangul filler', `Weekly${at(0x3164)} Report`],
    ['a non-breaking space', `Weekly${at(0xa0)}Report`],
    ['a wide space', `Weekly${at(0x2003)}Report`],
    ['two spaces', 'Weekly  Report'],
    ['a full-width first letter', `${at(0xff37)}eekly Report`],
  ])('refuses a public name written with %s', async (_label, template_name) => {
    lists(null, [{ template_id: 'public-2', template_name: 'Weekly Report' }]);
    const res = await post({ ...VALID, template_name });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/^AgentWeb already provides a template named/);
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it.each([
    ['an accent split off by a word joiner', `Cafe${String.fromCodePoint(0x2060, 0x301)} menu`],
    ['a blank braille pattern for the space', `Caf${String.fromCodePoint(0xe9)}${String.fromCodePoint(0x2800)}menu`],
    ['a blank braille pattern after it', `Caf${String.fromCodePoint(0xe9)} menu${String.fromCodePoint(0x2800)}`],
  ])('refuses an accented public name written with %s', async (_label, template_name) => {
    lists(null, [{ template_id: 'public-3', template_name: `Caf${String.fromCodePoint(0xe9)} menu` }]);
    const res = await post({ ...VALID, template_name });
    expect(res.status).toBe(409);
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('compares the caller\'s own names the same way', async () => {
    lists([{ template_id: 'mine', template_name: 'Welcome email' }], null);
    const res = await post({ ...VALID, template_name: `Welcome${String.fromCodePoint(0xa0)}email` });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/already exists/);
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('lets another name through', async () => {
    lists([], [{ template_id: 'public-1', template_name: 'multi_campaign_performance_report' }]);
    mockExecute.mockResolvedValue(OK_RESULT);
    expect((await post(VALID)).status).toBe(200);
    expect(mockExecute).toHaveBeenCalledTimes(1);
  });

  it.each(['not json', '{"a":1}'])('saves when the public setting is not a list (%s): it shows no public templates', async (shared) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    lists([], shared);
    mockExecute.mockResolvedValue(OK_RESULT);
    expect((await post(VALID)).status).toBe(200);
    expect(warn).toHaveBeenCalledWith('[emma new-html-template] templates_public is not a list: no public names compared');
    warn.mockRestore();
  });

  it('fails when the public setting cannot be read, and runs nothing', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockGetSetting.mockImplementation(async (name: string) => {
      if (name === 'templates_public') throw new Error('read failed');
      return null;
    });
    const res = await post(VALID);
    expect(res.status).toBe(500);
    expect(res.body.message).toBe('The template could not be saved. Try again later.');
    expect(mockExecute).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it.each([
    ['a dotted capital I against a plain i', `${String.fromCodePoint(0x130)}stanbul Report`, 'istanbul Report'],
    ['a plain i with a dot written above it', 'multi_report', `mult${'i'}${String.fromCodePoint(0x307)}_report`],
    ['a j with a dot written above it', 'project report', `proj${String.fromCodePoint(0x307)}ect report`],
  ])('refuses %s', async (_label, publicName, template_name) => {
    lists(null, [{ template_id: 'public-4', template_name: publicName }]);
    const res = await post({ ...VALID, template_name });
    expect(res.status).toBe(409);
    expect(mockExecute).not.toHaveBeenCalled();
  });
});
