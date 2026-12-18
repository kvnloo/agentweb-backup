/**
 * ENG-2840 (W2-11a): `createHtmlTemplate` (emma/impl/htmlCreation.ts) with `createLimits` (the MCP new-html-template route) and without
 * (Emma). With limits it only creates: no update, no link fetch, no name in use, the stored list stays under its count and size limits,
 * and the write is conditional on the value it read, so nothing saved meanwhile is lost. Without limits Emma's save is unchanged
 * (it still replaces a template of the same name). The model, settings store, user and org lookups are doubles.
 */
const mockGenerateHTML = jest.fn();
jest.mock('../utils/llmService', () => ({ createLLMService: jest.fn(() => ({ generateHTML: (...a: unknown[]) => mockGenerateHTML(...a) })) }));
const mockSettings = {
  getSetting: jest.fn(),
  getSettingConsistent: jest.fn(),
  setSetting: jest.fn(),
  setSettingIfValueMatches: jest.fn(),
  setSettingIfAbsent: jest.fn(),
};
jest.mock('../services/settingsService', () => ({ settingsService: mockSettings }));
const mockGetUser = jest.fn();
jest.mock('../services/db', () => ({ userDb: { getUserById: (...a: unknown[]) => mockGetUser(...a) }, orgDb: { getOrgById: jest.fn().mockResolvedValue({ orgId: 'org-1' }) } }));
const mockCanManage = jest.fn();
jest.mock('../services/orgShareService', () => ({ canManageOrgFeature: (...a: unknown[]) => mockCanManage(...a) }));
const mockFetchUrl = jest.fn();
jest.mock('../utils/callerUrlFetch', () => ({ ...jest.requireActual('../utils/callerUrlFetch'), fetchCallerUrlText: (...a: unknown[]) => mockFetchUrl(...a) }));

import { createHtmlTemplate } from '../emma/impl/htmlCreation';
import { AGENT_TEMPLATE_LIMITS } from '../emma/impl/shared/htmlTemplateLimits';

const HTML = '<table><tr><td>Hello Ann</td></tr></table>';
const ENHANCED = '<table><tr><td>Hello {{first_name}}</td></tr></table>';
const LIMITS = { ...AGENT_TEMPLATE_LIMITS };
const save = (opts: { name?: string; html?: string; templateId?: string; limits?: any } = {}) => createHtmlTemplate(
  opts.html ?? HTML, opts.templateId, opts.name ?? 'Welcome email', 'Hi {{first_name}}', '', 'user-1', undefined as any, ['email'],
  'limits' in opts ? opts.limits : LIMITS,
);
const storedValue = (templates: unknown[]) => JSON.stringify(templates);
const written = () => JSON.parse(mockSettings.setSettingIfValueMatches.mock.calls[0]?.[1] ?? mockSettings.setSettingIfAbsent.mock.calls[0]?.[1]);

beforeEach(() => {
  jest.clearAllMocks();
  mockGenerateHTML.mockResolvedValue(ENHANCED);
  mockGetUser.mockResolvedValue({ userId: 'user-1' });
  mockCanManage.mockReturnValue(true);
  mockSettings.getSettingConsistent.mockResolvedValue(null);
  mockSettings.setSettingIfAbsent.mockResolvedValue(true);
  mockSettings.setSettingIfValueMatches.mockResolvedValue(undefined);
});

describe('with limits (an outside agent)', () => {
  it('adds a new template to the stored list, written only if the list is still what was read', async () => {
    const existing = storedValue([{ template_id: 'old', template_name: 'Other', html_content: '<p>x</p>' }]);
    mockSettings.getSettingConsistent.mockResolvedValue({ settingName: 'templates_user-1', settingValue: existing });
    const result = await save();
    expect(result).toMatchObject({ success: true, template_name: 'Welcome email', type: ['email'], subject: 'Hi {{first_name}}', variables: ['first_name'] });
    expect(mockSettings.getSettingConsistent).toHaveBeenCalledWith('templates_user-1');
    const [name, value, expected, , updatedBy] = mockSettings.setSettingIfValueMatches.mock.calls[0];
    expect([name, expected, updatedBy]).toEqual(['templates_user-1', existing, 'user-1']);
    const list = JSON.parse(value);
    expect(list).toHaveLength(2);
    expect(list[0]).toEqual({ template_id: 'old', template_name: 'Other', html_content: '<p>x</p>' });
    expect(Object.keys(list[1])).toEqual(['template_id', 'template_name', 'type', 'subject', 'html_content', 'variables', 'arrayVariables', 'created_at', 'updated_at']);
    expect(list[1]).toMatchObject({ template_id: result.template_id, html_content: ENHANCED });
    expect(mockSettings.setSetting).not.toHaveBeenCalled();
  });

  it('creates the stored list only if there is none yet', async () => {
    await save();
    expect(mockSettings.setSettingIfAbsent).toHaveBeenCalledWith('templates_user-1', expect.any(String), 'User templates', 'user-1');
    expect(written()).toHaveLength(1);
  });

  it('refuses a name already in use (ignoring case) instead of replacing it, and writes nothing', async () => {
    mockSettings.getSettingConsistent.mockResolvedValue({ settingValue: storedValue([{ template_id: 'old', template_name: ' WELCOME email ' }]) });
    const result = await save();
    expect(result).toMatchObject({ success: false, code: 'template_name_taken' });
    expect(result.message).toMatch(/already exists/);
    expect(mockSettings.setSettingIfValueMatches).not.toHaveBeenCalled();
    expect(mockSettings.setSetting).not.toHaveBeenCalled();
  });

  it('refuses a list at its count limit, and one the new template would push past the size limit', async () => {
    mockSettings.getSettingConsistent.mockResolvedValueOnce({ settingValue: storedValue(Array.from({ length: 25 }, (_, i) => ({ template_name: `t${i}` }))) });
    expect(await save()).toMatchObject({ success: false, code: 'template_limit' });
    mockSettings.getSettingConsistent.mockResolvedValueOnce({ settingValue: storedValue([{ template_name: 'big', html_content: 'x'.repeat(299_900) }]) });
    expect(await save()).toMatchObject({ success: false, code: 'template_limit' });
    expect(mockSettings.setSettingIfValueMatches).not.toHaveBeenCalled();
  });

  it('measures the size limit on the model\'s output, not on the HTML it was given', async () => {
    mockSettings.getSettingConsistent.mockResolvedValue({ settingValue: storedValue([{ template_name: 'big', html_content: 'x'.repeat(250_000) }]) });
    mockGenerateHTML.mockResolvedValue(`<table>${'y'.repeat(60_000)}</table>`);
    expect(await save()).toMatchObject({ success: false, code: 'template_limit' });
  });

  it('saves nothing when the list changed meanwhile (the conditional write fails), or appeared meanwhile', async () => {
    mockSettings.getSettingConsistent.mockResolvedValueOnce({ settingValue: storedValue([]) });
    mockSettings.setSettingIfValueMatches.mockRejectedValueOnce(Object.assign(new Error('The conditional request failed'), { code: 'ConditionalCheckFailedException' }));
    expect(await save()).toMatchObject({ success: false, code: 'templates_changed' });
    mockSettings.setSettingIfAbsent.mockResolvedValueOnce(false);
    expect(await save()).toMatchObject({ success: false, code: 'templates_changed' });
    expect(mockSettings.setSetting).not.toHaveBeenCalled();
  });

  it('never writes over a stored value that is not a list', async () => {
    mockSettings.getSettingConsistent.mockResolvedValue({ settingValue: '{"not":"a list"}' });
    expect(await save()).toMatchObject({ success: false, code: 'templates_unreadable' });
    expect(mockSettings.setSettingIfValueMatches).not.toHaveBeenCalled();
    expect(mockSettings.setSetting).not.toHaveBeenCalled();
  });

  it('refuses an update and a link before any lookup, model call or fetch', async () => {
    expect(await save({ templateId: 'tpl-9' })).toMatchObject({ success: false, code: 'template_update_refused' });
    expect(await save({ html: 'https://169.254.169.254/latest/meta-data/' })).toMatchObject({ success: false, code: 'template_source_refused' });
    expect(await save({ limits: { maxTemplates: 0, maxSettingBytes: 1 } })).toMatchObject({ success: false, code: 'template_limit_invalid' });
    expect(await save({ limits: null })).toMatchObject({ success: false, code: 'template_limit_invalid' });
    expect(mockFetchUrl).not.toHaveBeenCalled();
    expect(mockGetUser).not.toHaveBeenCalled();
    expect(mockGenerateHTML).not.toHaveBeenCalled();
  });

  it('still applies the org gate', async () => {
    mockGetUser.mockResolvedValue({ userId: 'user-1', orgId: 'org-1', orgRole: 'member' });
    mockCanManage.mockReturnValue(false);
    expect(await save()).toMatchObject({ success: false, message: 'Templates are managed by your org admin' });
    expect(mockGenerateHTML).not.toHaveBeenCalled();
  });
});

describe('without limits (Emma): unchanged', () => {
  it('reads with getSetting, replaces a template of the same name, and writes with setSetting', async () => {
    mockSettings.getSetting.mockResolvedValue({ settingValue: storedValue([{ template_id: 'old', template_name: 'Welcome email', created_at: '2026-01-01' }]) });
    mockSettings.setSetting.mockResolvedValue({});
    const result = await save({ limits: undefined });
    expect(result).toMatchObject({ success: true, template_id: 'old' });
    const [name, value, description, updatedBy] = mockSettings.setSetting.mock.calls[0];
    expect([name, description, updatedBy]).toEqual(['templates_user-1', 'User templates', 'user-1']);
    expect(JSON.parse(value)).toHaveLength(1);
    expect(mockSettings.getSettingConsistent).not.toHaveBeenCalled();
    expect(mockSettings.setSettingIfValueMatches).not.toHaveBeenCalled();
    expect(mockSettings.setSettingIfAbsent).not.toHaveBeenCalled();
  });
});
