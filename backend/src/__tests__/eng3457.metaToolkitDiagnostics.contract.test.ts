/**
 * ENG-3457 — metaToolkitDiagnostics.ts: tool names, the error explainer, the activity-log read and its
 * failure result.
 *
 * eng2921.metaToolkitDiagnostics.test.ts covers the main path of both tools, partly through the gateway.
 * This file calls the module directly and covers the table, the Page-permission rule, argument refusals
 * and every failure shape. The Graph client is a jest mock; nothing here opens a socket.
 */
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import {
  ACTIVITY_FIELDS,
  DIAGNOSTICS_READ_DEFINITIONS,
  executeActivityLogRead,
  explainMetaError,
  isDiagnosticsRead,
  META_ERROR_EXPLANATIONS,
  metaReadFailureResult,
} from '../mcp/metaToolkitDiagnostics';
import { metaPageAccessFixSteps } from '../mcp/metaPageAccessRefusal';
import { META_ADS_NO_PAGES_MESSAGE } from '../utils/metaAdsScope';
import { META_PERMISSION_MESSAGE, META_RECONNECT_MESSAGE } from '../utils/metaReadErrorClass';

const TOKEN = 'EAAB-secret-token';
const credentials = { accountId: '123', accessToken: TOKEN };
const BASE = 'https://graph.facebook.com/v25.0';
const TRANSIENT_SUFFIX = 'Meta is temporarily unavailable or throttling; try again shortly.';

const graphOf = (answer: unknown) => ({ get: answer instanceof Error ? jest.fn().mockRejectedValue(answer) : jest.fn().mockResolvedValue({ data: answer }) });
const read = (args: unknown, graph: { get: jest.Mock }, creds: any = credentials) => executeActivityLogRead(args, creds, graph as any);
const paramsOf = (graph: { get: jest.Mock }) => graph.get.mock.calls[0][1].params;

/** An axios-shaped HTTP failure. Its config carries the token, as a real one does. */
const httpError = (status: number, error?: Record<string, unknown>) => Object.assign(new Error(`Request failed with status code ${status}`), {
  response: { status, data: error ? { error } : {} },
  config: { url: `${BASE}/act_123/activities?access_token=${TOKEN}`, params: { access_token: TOKEN } },
});

const savedVersion = process.env.META_API_VERSION;
beforeEach(() => { delete process.env.META_API_VERSION; });
afterAll(() => {
  if (savedVersion === undefined) delete process.env.META_API_VERSION;
  else process.env.META_API_VERSION = savedVersion;
});

// ---------------------------------------------------------------------------------------------
// Tool names and definitions
// ---------------------------------------------------------------------------------------------

describe('isDiagnosticsRead and the tool definitions', () => {
  it('there are exactly two diagnostics reads', () => {
    expect(DIAGNOSTICS_READ_DEFINITIONS.map((d) => d.name)).toEqual(['ads_account_get_activity_logs', 'ads_get_errors']);
  });

  it.each(DIAGNOSTICS_READ_DEFINITIONS.map((d) => d.name))('%s is a diagnostics read', (name) => {
    expect(isDiagnosticsRead(name)).toBe(true);
  });

  it.each([
    '', ' ', 'ads_get_error', 'ads_get_errors ', ' ads_get_errors', 'ADS_GET_ERRORS', 'ads_account_get_activity_log',
    'ads_get_datasets', 'ads_get_help_article', 'constructor', 'toString', '__proto__', 'length', '0',
  ])('%p is not', (name) => {
    expect(isDiagnosticsRead(name)).toBe(false);
  });

  it.each(DIAGNOSTICS_READ_DEFINITIONS.map((d) => [d.name, d] as const))('%s has a description and a closed input schema with no token property', (_name, def) => {
    expect(def.description.length).toBeGreaterThan(20);
    expect(def.inputSchema.type).toBe('object');
    expect(def.inputSchema.additionalProperties).toBe(false);
    expect(Object.keys(def.inputSchema.properties)).not.toContain('access_token');
  });

  it('the activity log takes an account, a window and a page; the explainer takes a required code and a message', () => {
    const [log, errors] = DIAGNOSTICS_READ_DEFINITIONS;
    expect(Object.keys(log.inputSchema.properties).sort()).toEqual(['account_id', 'after', 'limit', 'since', 'until']);
    expect((log.inputSchema as { required?: string[] }).required).toBeUndefined();
    expect(Object.keys(errors.inputSchema.properties).sort()).toEqual(['code', 'message']);
    expect((errors.inputSchema as { required?: string[] }).required).toEqual(['code']);
  });

  it('the activity fields are the documented list, with no token or secret field', () => {
    expect(ACTIVITY_FIELDS).toBe('event_time,event_type,translated_event_type,actor_id,actor_name,object_id,object_name,object_type,extra_data,date_time_in_timezone');
    expect(ACTIVITY_FIELDS).not.toMatch(/token|secret/i);
  });
});

// ---------------------------------------------------------------------------------------------
// explainMetaError
// ---------------------------------------------------------------------------------------------

describe('explainMetaError: the built-in table', () => {
  const CODES = Object.keys(META_ERROR_EXPLANATIONS);

  it('holds the fifteen codes it is documented to explain', () => {
    expect(CODES.sort((a, b) => Number(a) - Number(b))).toEqual(['1', '2', '4', '10', '17', '100', '190', '200', '272', '294', '368', '613', '2635', '80004', '1487390']);
  });

  it.each(Object.entries(META_ERROR_EXPLANATIONS))('code %s has a meaning and an action', (code, entry) => {
    expect(code).toMatch(/^\d+$/);
    expect(entry.meaning.trim().length).toBeGreaterThan(10);
    expect(entry.action.trim().length).toBeGreaterThan(10);
    expect(Object.keys(entry).sort()).toEqual(['action', 'meaning']);
  });

  it.each(Object.keys(META_ERROR_EXPLANATIONS))('code %s is explained from the table, exactly', (code) => {
    expect(explainMetaError({ code })).toEqual({ code, known: true, ...META_ERROR_EXPLANATIONS[code] });
  });

  it('an expired token is told to reconnect, a throttle to back off', () => {
    expect(explainMetaError({ code: '190' })).toMatchObject({ meaning: 'Access token expired or invalid.', action: 'Reconnect the Meta account.' });
    expect(explainMetaError({ code: '17' }).action).toMatch(/back off/i);
    expect(explainMetaError({ code: '613' }).action).toMatch(/back off/i);
  });

  it.each(['0', '3', '99', '191', '999999', '283000', '12345678901234567890'])('code %s is not in the table, and no meaning is invented', (code) => {
    expect(explainMetaError({ code })).toEqual({
      code, known: false, meaning: 'Not in the built-in table.',
      action: 'Read error.message and error_user_msg from the original response; see Meta\'s Marketing API error reference.',
    });
  });

  it.each([[190, '190'], [' 190 ', '190'], ['190\n', '190']])('a code of %p is read as %p', (given, code) => {
    expect(explainMetaError({ code: given })).toMatchObject({ code, known: true });
  });

  it('account_id is accepted and has no effect', () => {
    expect(explainMetaError({ code: '190', account_id: 'act_999' })).toEqual(explainMetaError({ code: '190' }));
  });

  it('a message does not change the answer for a code that is not a permission code', () => {
    expect(explainMetaError({ code: '190', message: 'Error validating access token for this Facebook Page' })).toEqual(explainMetaError({ code: '190' }));
    expect(explainMetaError({ code: '100', message: 'Invalid parameter: page_id' })).toEqual(explainMetaError({ code: '100' }));
  });

  it('gives the same answer every time, and never changes the table', () => {
    const before = JSON.stringify(META_ERROR_EXPLANATIONS);
    const first = explainMetaError({ code: '200' });
    (first as any).meaning = 'changed by the caller';
    expect(explainMetaError({ code: '200' }).meaning).toBe('Missing permission for this object or action.');
    expect(JSON.stringify(META_ERROR_EXPLANATIONS)).toBe(before);
  });
});

describe('explainMetaError: Facebook Page permission refusals', () => {
  const pageAnswer = (code: string) => ({
    code, known: true, page_access: 'missing', meaning: META_ADS_NO_PAGES_MESSAGE,
    action: metaPageAccessFixSteps().map((step, i) => `${i + 1}. ${step}`).join('\n'),
  });

  it('the Page answer is numbered steps, one per line', () => {
    const lines = (explainMetaError({ code: '283' }) as any).action.split('\n');
    expect(lines.length).toBe(metaPageAccessFixSteps().length);
    lines.forEach((line: string, i: number) => expect(line.startsWith(`${i + 1}. `)).toBe(true));
  });

  it.each([
    ['283', undefined],
    ['283', ''],
    ['283', '   '],
    ['283', '(#283) Requires pages_read_engagement permission'],
    ['10', '(#10) This endpoint requires the pages_show_list permission'],
    ['200', '(#200) The user does not have access to this Facebook Page'],
    ['200', 'Invalid page_id for this ad account'],
    ['200', '(#200) Requires PAGES_MANAGE_ADS permission'],
    ['250', 'No permission on that facebook page'],
    ['299', 'pages_manage_metadata is required'],
  ])('code %s with message %p is a Page refusal', (code, message) => {
    expect(explainMetaError(message === undefined ? { code } : { code, message })).toEqual(pageAnswer(code));
  });

  it.each([
    ['283', '(#283) Requires extended permission: ads_management'],
    ['283', 'The landing page is not reachable'],
  ])('code 283 with a message that names no Page (%p) is not a Page refusal, and 283 is not in the table', (code, message) => {
    expect(explainMetaError({ code, message })).toMatchObject({ code, known: false });
  });

  it.each([
    ['10', undefined, META_ERROR_EXPLANATIONS['10']],
    ['10', '', META_ERROR_EXPLANATIONS['10']],
    ['10', 'Application does not have permission for this action', META_ERROR_EXPLANATIONS['10']],
    ['200', '(#200) Requires ads_management permission', META_ERROR_EXPLANATIONS['200']],
    ['200', 'The landing page was rejected', META_ERROR_EXPLANATIONS['200']], // a bare "page" is not a Facebook Page
  ])('code %s with message %p keeps the generic answer', (code, message, entry) => {
    expect(explainMetaError(message === undefined ? { code } : { code, message })).toEqual({ code, known: true, ...entry });
  });

  it('a table code in the 200 to 299 range becomes a Page refusal when the message names a Page', () => {
    expect(explainMetaError({ code: '272', message: 'This Facebook Page is restricted' })).toEqual(pageAnswer('272'));
    expect(explainMetaError({ code: '294', message: 'pages_show_list' })).toEqual(pageAnswer('294'));
  });

  it.each([['199', 'Facebook Page'], ['300', 'Facebook Page'], ['2830', 'page_id'], ['100', 'pages_show_list'], ['190', 'Facebook Page']])(
    'code %s is outside the Page rule even when the message names a Page',
    (code, message) => {
      expect(explainMetaError({ code, message })).not.toHaveProperty('page_access');
    },
  );
});

describe('explainMetaError: refusals', () => {
  const refused = (args: unknown, message: string) => {
    let err: any;
    try { explainMetaError(args); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(MetaToolkitRefusal);
    expect(err.message).toBe(message);
  };

  it.each([[undefined], [null], [{}], [{ code: '' }], [{ code: '  ' }], [{ code: null }], [{ code: 'abc' }], [{ code: '19a' }], [{ code: '-190' }], [{ code: '1.5' }], [{ code: '1e3' }], [{ code: '#190' }], [{ code: {} }]])(
    'arguments %j have no numeric code',
    (args) => {
      refused(args, 'code must be a numeric Meta error code.');
    },
  );

  it.each([
    [{ code: '190', access_token: 'x' }, 'access_token'],
    [{ code: '190', subcode: '460' }, 'subcode'],
    [{ access_token: 'x' }, 'access_token'], // the extra argument is reported before the missing code
    [{ code: '190', zeta: 1, alpha: 2 }, 'zeta'], // the first extra key, in the order given
  ])('arguments %j carry an argument it does not take', (args, key) => {
    refused(args, `Unsupported error-explainer argument: ${key}`);
  });

  it.each([[7], [null], [['Facebook Page']], [{ text: 'x' }], [true]])('a message of %p is not text', (message) => {
    refused({ code: '200', message }, 'message must be a string.');
  });
});

// ---------------------------------------------------------------------------------------------
// executeActivityLogRead
// ---------------------------------------------------------------------------------------------

describe('executeActivityLogRead: what is asked of Graph', () => {
  it('reads the account\'s activities edge with the activity fields, 50 per page, and a 15 second timeout', async () => {
    const graph = graphOf({ data: [{ event_type: 'update_ad_set_budget' }] });
    await expect(read({}, graph)).resolves.toEqual({ data: [{ event_type: 'update_ad_set_budget' }] });
    expect(graph.get).toHaveBeenCalledTimes(1);
    expect(graph.get).toHaveBeenCalledWith(`${BASE}/act_123/activities`, { params: { fields: ACTIVITY_FIELDS, limit: 50, access_token: TOKEN }, timeout: 15000 });
  });

  it('passes the window, the page size and the cursor through as given', async () => {
    const graph = graphOf({ data: [] });
    await read({ since: '2026-11-01', until: '1794336000', limit: 100, after: 'CURSOR' }, graph);
    expect(paramsOf(graph)).toEqual({ fields: ACTIVITY_FIELDS, limit: 100, since: '2026-11-01', until: '1794336000', after: 'CURSOR', access_token: TOKEN });
  });

  it.each([undefined, null])('arguments of %p are treated as none', async (args) => {
    const graph = graphOf({ data: [] });
    await read(args, graph);
    expect(paramsOf(graph)).toEqual({ fields: ACTIVITY_FIELDS, limit: 50, access_token: TOKEN });
  });

  it('blank optional text is dropped', async () => {
    const graph = graphOf({ data: [] });
    await read({ since: '', until: '  ', after: '\t', account_id: ' ' }, graph);
    expect(Object.keys(paramsOf(graph)).sort()).toEqual(['access_token', 'fields', 'limit']);
  });

  it('account_id is never sent to Graph: the account comes from the resolved credentials', async () => {
    const graph = graphOf({ data: [] });
    await read({ account_id: 'act_123' }, graph);
    expect(paramsOf(graph)).not.toHaveProperty('account_id');
    expect(graph.get.mock.calls[0][0]).toBe(`${BASE}/act_123/activities`);
  });

  it.each([['123'], ['act_123'], [123]])('a resolved account id of %p reads act_123', async (accountId) => {
    const graph = graphOf({ data: [] });
    await read({}, graph, { accountId, accessToken: TOKEN });
    expect(graph.get.mock.calls[0][0]).toBe(`${BASE}/act_123/activities`);
  });

  it('uses META_API_VERSION when it is set', async () => {
    process.env.META_API_VERSION = 'v99.0';
    const graph = graphOf({ data: [] });
    await read({}, graph);
    expect(graph.get.mock.calls[0][0]).toBe('https://graph.facebook.com/v99.0/act_123/activities');
  });

  it.each([1, 50, 100])('a limit of %p is sent as is', async (limit) => {
    const graph = graphOf({ data: [] });
    await read({ limit }, graph);
    expect(paramsOf(graph).limit).toBe(limit);
  });

  it.each(['0', '1', '1794336000', '9999999999', '2026-11-01', '2026-11-01T10:00', '2026-11-01T10:00:00Z', '2026-11-01T10:00:00.000Z', '2026-11-01T10:00:00+05:30', '2026-11-01T10:00:00-0800', '2028-02-29'])(
    'a time of %p is accepted',
    async (time) => {
      const graph = graphOf({ data: [] });
      await read({ since: time }, graph);
      expect(paramsOf(graph).since).toBe(time);
    },
  );

  it('a window that starts and ends at the same moment is accepted', async () => {
    const graph = graphOf({ data: [] });
    await read({ since: '1767225600', until: '2026-01-01T00:00:00Z' }, graph);
    expect(graph.get).toHaveBeenCalledTimes(1);
  });

  // ENG-3916: Meta reads a day as its first second, and ignores until when there is no since.
  it('a window that ends on a day includes that day', async () => {
    const graph = graphOf({ data: [] });
    await read({ since: '2026-12-31', until: '2026-12-31' }, graph);
    expect(paramsOf(graph)).toMatchObject({ since: '2026-12-31', until: '2027-01-01' });
  });

  it.each([['2026-12-14', '2026-12-15', '2026-12-08T00:00:00Z'], ['2026-12-14T10:00:00Z', '2026-12-14T10:00:00Z', '2026-12-07T10:00:00Z'], ['1797292800', '1797292800', '2026-12-08T00:00:00Z']])(
    'only until %p reads the week before it',
    async (until, sent, from) => {
      const graph = graphOf({ data: [] });
      await read({ until }, graph);
      expect(paramsOf(graph)).toMatchObject({ until: sent, since: String(Date.parse(from) / 1000) });
    },
  );
});

describe('executeActivityLogRead: the page that comes back', () => {
  const next = `${BASE}/act_123/activities?access_token=${TOKEN}&after=B`;
  const previous = `${BASE}/act_123/activities?access_token=${TOKEN}&before=A`;

  it('paging URLs are removed, cursors kept, and each direction reported', async () => {
    const out: any = await read({}, graphOf({ data: [{ event_type: 'x' }], paging: { cursors: { before: 'A', after: 'B' }, next, previous } }));
    expect(out).toEqual({ data: [{ event_type: 'x' }], paging: { cursors: { before: 'A', after: 'B' }, has_next: true, has_previous: true } });
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });

  it.each([
    [{ cursors: { after: 'B' }, next }, { cursors: { after: 'B' }, has_next: true, has_previous: false }],
    [{ cursors: { before: 'A' }, previous }, { cursors: { before: 'A' }, has_next: false, has_previous: true }],
    [{ cursors: { before: 'A', after: 'B' } }, { cursors: { before: 'A', after: 'B' }, has_next: false, has_previous: false }],
    [{ next: '' }, { has_next: false, has_previous: false }],
    [{}, { has_next: false, has_previous: false }],
  ])('paging %j becomes %j', async (paging, expected) => {
    expect(((await read({}, graphOf({ data: [], paging }))) as any).paging).toEqual(expected);
  });

  it.each([[{ data: [] }], [{ data: [{ event_type: 'x' }], summary: { total: 1 } }], [{}], [[]]])('a body with no paging (%j) comes back as it was', async (body) => {
    expect(await read({}, graphOf(body))).toEqual(body);
  });

  it.each([null, '', '<html></html>'])('ENG-3663: a body that is not JSON (%j) is a failed read, not a result', async (body) => {
    expect(await read({}, graphOf(body))).toMatchObject({ success: false, errorClass: 'invalid_output', message: `Meta's answer could not be read. ${TRANSIENT_SUFFIX}` });
  });

  it('every other field of the body is kept', async () => {
    const out: any = await read({}, graphOf({ data: [{ event_type: 'x' }], summary: { total: 1 }, paging: { cursors: { after: 'B' }, next } }));
    expect(out.summary).toEqual({ total: 1 });
    expect(out.data).toEqual([{ event_type: 'x' }]);
  });
});

describe('executeActivityLogRead: refusals before any Graph call', () => {
  const refused = async (args: unknown, message: string, creds: any = credentials) => {
    const graph = graphOf({ data: [] });
    const err = await read(args, graph, creds).then(() => undefined, (e) => e);
    expect(err).toBeInstanceOf(MetaToolkitRefusal);
    expect(err.message).toBe(message);
    expect(graph.get).not.toHaveBeenCalled();
  };

  it.each([
    [{ access_token: 'evil' }, 'access_token'],
    [{ fields: 'access_token' }, 'fields'],
    [{ before: 'A' }, 'before'],
    [{ pixel_id: '456' }, 'pixel_id'],
    [{ code: '190' }, 'code'],
    [{ limit: 10, time_range: {} }, 'time_range'],
  ])('arguments %j carry an argument it does not take', async (args, key) => {
    await refused(args, `Unsupported activity-log argument: ${key}`);
  });

  it.each([0, -1, 101, 1000, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '10', true, null, [10]])('a limit of %p', async (limit) => {
    await refused({ limit }, 'limit must be an integer from 1 to 100.');
  });

  it.each([
    [{ since: 1794336000 }, 'since'], [{ since: null }, 'since'], [{ until: ['2026-11-01'] }, 'until'], [{ until: { iso: 'x' } }, 'until'],
    [{ after: 5 }, 'after'], [{ after: null }, 'after'], [{ after: ['C'] }, 'after'],
  ])('arguments %j carry a value that is not text', async (args, key) => {
    await refused(args, `${key} must be a string.`);
  });

  it.each([
    'yesterday', 'now', '2026/11/01', '11-01-2026', '2026-11-1', '2026-11-01 10:00', '12345678901', '-1794336000', '1794336000.5',
    '2026-11-01T', '2026-11-01T10:00:00 UTC', '2026-11-01; DROP', '2026-11-01&access_token=x',
    '2026-13-45', '2026-11-31', '2026-02-29', '2026-11-31T10:00:00Z', // ENG-3714: Meta moves these to another day
  ])('a time of %p', async (time) => {
    await refused({ since: time }, 'since must be an ISO date or unix seconds.');
    await refused({ until: time }, 'until must be an ISO date or unix seconds.');
  });

  it.each([
    ['1767225600', '1767139200'],
    ['2026-11-02', '2026-11-01'],
    ['2026-11-01T10:00:00Z', '2026-11-01T09:59:59Z'],
    ['2026-01-01T00:00:01Z', '1767225600'], // ISO against unix seconds
  ])('a window from %p to %p is the wrong way round', async (since, until) => {
    await refused({ since, until }, 'since must be on or before until.');
  });

  it.each([[''], ['act_'], ['abc'], ['12a'], ['../me'], ['123/../456'], ['123?x=1'], ['act_act_123'], ['ACT_123'], [' 123'], [null], [undefined], [{}], [12.5]])(
    'a resolved account id of %p is not valid',
    async (accountId) => {
      await refused({}, 'The selected Meta ad account id is not valid.', { accountId, accessToken: TOKEN });
    },
  );

  it('the argument checks come before the account check', async () => {
    await refused({ limit: 0 }, 'limit must be an integer from 1 to 100.', { accountId: '../me', accessToken: TOKEN });
  });
});

describe('executeActivityLogRead: when the read fails', () => {
  it('an expired token is a result that asks the user to reconnect', async () => {
    const graph = graphOf(httpError(400, { code: 190, message: 'Error validating access token: Session has expired' }));
    await expect(read({}, graph)).resolves.toEqual({
      success: false, message: `Error validating access token: Session has expired. ${META_RECONNECT_MESSAGE}`,
      errorClass: 'auth', errorType: 'configuration',
    });
  });

  it('a missing permission is a configuration problem that reconnecting does not fix', async () => {
    const out: any = await read({}, graphOf(httpError(403, { code: 200, message: '(#200) Requires ads_read permission' })));
    expect(out).toEqual({ success: false, message: `(#200) Requires ads_read permission. ${META_PERMISSION_MESSAGE}`, errorClass: 'auth', errorType: 'configuration' });
    expect(out.message).not.toContain('reconnect Meta');
  });

  it.each([
    ['a 500', httpError(500), 'upstream_5xx', 'Request failed with status code 500'],
    ['a 429', httpError(429), 'rate_limit', 'Request failed with status code 429'],
    ['Graph throttle code 17', httpError(400, { code: 17, message: 'User request limit reached' }), 'rate_limit', 'User request limit reached'],
    ['a timeout', Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' }), 'timeout', 'timeout of 15000ms exceeded'],
    ['a connection reset', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), 'network_error', 'socket hang up'],
  ])('%s is reported as transient, and is not retried', async (_what, error, errorClass, base) => {
    const graph = graphOf(error);
    await expect(read({}, graph)).resolves.toEqual({ success: false, message: `${base}. ${TRANSIENT_SUFFIX}`, errorClass, errorType: 'transient' });
    expect(graph.get).toHaveBeenCalledTimes(1);
  });

  it('a request Meta rejects comes back with Meta\'s message and nothing added', async () => {
    const out = await read({}, graphOf(httpError(400, { code: 100, message: 'Unsupported get request.' })));
    expect(out).toEqual({ success: false, message: 'Unsupported get request.', errorClass: 'upstream_rejected', errorType: 'handler' });
  });

  it.each([
    ['a TypeError', new TypeError('Cannot read properties of undefined'), 'Cannot read properties of undefined'],
    ['an Error with no response', new Error('boom'), 'boom'],
    ['a thrown string', 'boom', 'Meta refused the activity-log read'],
    ['a thrown null', null, 'Meta refused the activity-log read'],
    ['a thrown undefined', undefined, 'Meta refused the activity-log read'],
    ['an Error with an empty message', new Error(''), 'Meta refused the activity-log read'],
  ])('%s from the client never escapes: it is a failure result', async (_what, thrown, message) => {
    const graph = { get: jest.fn().mockRejectedValue(thrown) };
    await expect(read({}, graph)).resolves.toEqual({ success: false, message, errorClass: 'upstream_rejected', errorType: 'handler' });
  });

  it('a client that throws instead of rejecting is handled the same way', async () => {
    const graph = { get: jest.fn(() => { throw httpError(500); }) };
    await expect(read({}, graph)).resolves.toMatchObject({ success: false, errorClass: 'upstream_5xx' });
  });

  it('no failure result carries the access token or the request URL', async () => {
    for (const error of [httpError(400, { code: 100, message: 'Bad request.' }), httpError(400, { code: 190 }), httpError(500), httpError(401), httpError(403)]) {
      const out = await read({}, graphOf(error));
      expect(out).toMatchObject({ success: false });
      expect(JSON.stringify(out)).not.toContain(TOKEN);
      expect(JSON.stringify(out)).not.toContain('graph.facebook.com');
    }
  });
});

describe('metaReadFailureResult', () => {
  it('always has exactly success, message, errorClass and errorType', () => {
    for (const error of [undefined, null, {}, 'text', 7, new Error('x'), httpError(500), httpError(400, { code: 190, message: 'm' })]) {
      const out = metaReadFailureResult(error);
      expect(Object.keys(out).sort()).toEqual(['errorClass', 'errorType', 'message', 'success']);
      expect(out.success).toBe(false);
      expect(typeof out.message).toBe('string');
      expect(out.message.length).toBeGreaterThan(0);
      expect(['auth', 'rate_limit', 'timeout', 'upstream_5xx', 'invalid_output', 'upstream_rejected']).toContain(out.errorClass);
      expect(['configuration', 'transient', 'handler']).toContain(out.errorType);
    }
  });

  it('prefers Meta\'s message, then the error\'s own, then a generic one', () => {
    expect(metaReadFailureResult(httpError(400, { code: 100, message: 'Meta said this.' })).message).toBe('Meta said this.');
    expect(metaReadFailureResult(httpError(400, { code: 100 })).message).toBe('Request failed with status code 400');
    expect(metaReadFailureResult(httpError(400, { code: 100, message: '' })).message).toBe('Request failed with status code 400');
    expect(metaReadFailureResult({}).message).toBe('Meta refused the activity-log read');
  });

  it('the type is configuration for a credential problem, never the word credential', () => {
    for (const error of [httpError(401), httpError(403), httpError(400, { code: 190 }), httpError(400, { code: 10 }), httpError(400, { code: 272 })]) {
      expect(metaReadFailureResult(error)).toMatchObject({ errorClass: 'auth', errorType: 'configuration' });
    }
  });

  it.each([
    ['Graph code 190', httpError(400, { code: 190, message: 'm' }), META_RECONNECT_MESSAGE],
    ['HTTP 401', httpError(401, { message: 'm' }), META_RECONNECT_MESSAGE],
    ['an access-token message', new Error('Access token expired'), META_RECONNECT_MESSAGE],
    ['a credential-resolution failure', Object.assign(new Error('m'), { isMetaAuthError: true }), META_RECONNECT_MESSAGE],
    ['Graph code 200', httpError(400, { code: 200, message: 'm' }), META_PERMISSION_MESSAGE],
    ['Graph code 10', httpError(400, { code: 10, message: 'm' }), META_PERMISSION_MESSAGE],
    ['HTTP 403', httpError(403, { message: 'm' }), META_PERMISSION_MESSAGE],
  ])('%s ends with the right next step', (_what, error, suffix) => {
    const out = metaReadFailureResult(error);
    expect(out.message.endsWith(`. ${suffix}`)).toBe(true);
    expect(out.errorType).toBe('configuration');
  });

  it('a transient failure says to try again, and a rejected request adds nothing', () => {
    expect(metaReadFailureResult(httpError(503)).message).toBe(`Request failed with status code 503. ${TRANSIENT_SUFFIX}`);
    expect(metaReadFailureResult(httpError(400, { code: 100, message: 'Unsupported get request.' })).message).toBe('Unsupported get request.');
  });

  it('never copies the request URL, config or stack into the result', () => {
    const out = metaReadFailureResult(httpError(500, { code: 2, message: 'An unexpected error has occurred.' }));
    expect(JSON.stringify(out)).not.toContain(TOKEN);
    expect(JSON.stringify(out)).not.toContain('graph.facebook.com');
  });
});
