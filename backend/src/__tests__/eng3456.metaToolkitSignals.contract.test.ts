/**
 * ENG-3456 — metaToolkitSignals.ts: tool names, paging clean-up, Graph dispatch and the failure result.
 *
 * eng2917.metaToolkitSignalsReads.test.ts covers the main path of each tool, mostly through the gateway.
 * This file calls the module directly and covers the edges: argument refusals, the pixel ownership walk,
 * retries, and the shape of the result when Meta fails. The Graph client is a jest mock; nothing here
 * opens a socket.
 */
import { assertOptimisationEventConfigured } from '../mcp/metaToolkitConversionGate';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import {
  executeSignalsRead,
  isSignalsRead,
  sanitizePaging,
  SIGNAL_FIELDS,
  SIGNAL_READ_DEFINITIONS,
  signalsReadFailure,
} from '../mcp/metaToolkitSignals';
import { META_PERMISSION_MESSAGE, META_RECONNECT_MESSAGE } from '../utils/metaReadErrorClass';

const TOKEN = 'EAAB-secret-token';
const credentials = { accountId: '123', accessToken: TOKEN };
const BASE = 'https://graph.facebook.com/v25.0';
const NAMES = ['ads_get_datasets', 'ads_get_dataset_details', 'ads_get_dataset_stats', 'ads_pixel_event_read', 'ads_pixel_parameter_read', 'ads_get_customconversions'];
const PIXEL_TOOLS = ['ads_get_dataset_details', 'ads_get_dataset_stats', 'ads_pixel_event_read', 'ads_pixel_parameter_read'];
const LIST_TOOLS = ['ads_get_datasets', 'ads_get_customconversions'];

/** A Graph client whose answers are given in call order; the last one repeats. */
function graphOf(...answers: unknown[]) {
  const get = jest.fn();
  answers.forEach((a, i) => {
    const step = a instanceof Error ? () => Promise.reject(a) : () => Promise.resolve({ data: a });
    if (i === answers.length - 1) get.mockImplementation(step);
    else get.mockImplementationOnce(step);
  });
  return { get };
}
const owns456 = { data: [{ id: '456' }] };
const run = (name: string, args: unknown, graph: { get: jest.Mock }, creds = credentials) => executeSignalsRead(name, args, creds, graph as any);
const callOf = (graph: { get: jest.Mock }, i: number) => ({ url: graph.get.mock.calls[i][0] as string, params: graph.get.mock.calls[i][1].params, timeout: graph.get.mock.calls[i][1].timeout });
const lastCall = (graph: { get: jest.Mock }) => callOf(graph, graph.get.mock.calls.length - 1);

/** An axios-shaped HTTP failure. Its config carries the token, as a real one does. */
const httpError = (status: number, error?: Record<string, unknown>) => Object.assign(new Error(`Request failed with status code ${status}`), {
  response: { status, data: error ? { error } : {} },
  config: { url: `${BASE}/act_123/adspixels?access_token=${TOKEN}`, params: { access_token: TOKEN } },
});
const networkError = (code: string, message: string) => Object.assign(new Error(message), { code, config: { params: { access_token: TOKEN } } });

const savedVersion = process.env.META_API_VERSION;
beforeEach(() => { delete process.env.META_API_VERSION; });
afterAll(() => {
  if (savedVersion === undefined) delete process.env.META_API_VERSION;
  else process.env.META_API_VERSION = savedVersion;
});

// ---------------------------------------------------------------------------------------------
// Tool names and definitions
// ---------------------------------------------------------------------------------------------

describe('isSignalsRead and the tool definitions', () => {
  it('there are exactly six signals reads', () => {
    expect(SIGNAL_READ_DEFINITIONS.map((d) => d.name)).toEqual(NAMES);
  });

  it.each(NAMES)('%s is a signals read', (name) => {
    expect(isSignalsRead(name)).toBe(true);
  });

  it.each([
    '', ' ', 'ads_get_dataset', 'ads_get_datasets ', ' ads_get_datasets', 'ADS_GET_DATASETS', 'ads_get_datasets\n',
    'meta_send_test_event', 'list_meta_ads_campaigns', 'constructor', 'toString', '__proto__', 'length', '0',
  ])('%p is not', (name) => {
    expect(isSignalsRead(name)).toBe(false);
  });

  it.each(SIGNAL_READ_DEFINITIONS.map((d) => [d.name, d] as const))('%s has a description and a closed input schema', (_name, def) => {
    expect(typeof def.description).toBe('string');
    expect(def.description.length).toBeGreaterThan(20);
    expect(def.inputSchema.type).toBe('object');
    expect(def.inputSchema.additionalProperties).toBe(false);
    expect(def.inputSchema.properties).toHaveProperty('account_id');
    expect(Object.keys(def.inputSchema.properties)).not.toContain('access_token');
  });

  it('only the pixel tools take, and require, pixel_id', () => {
    for (const def of SIGNAL_READ_DEFINITIONS) {
      const pixelTool = PIXEL_TOOLS.includes(def.name);
      expect(Object.keys(def.inputSchema.properties).includes('pixel_id')).toBe(pixelTool);
      expect((def.inputSchema as { required?: string[] }).required).toEqual(pixelTool ? ['pixel_id'] : undefined);
    }
  });

  it('limit and after are on the four paged tools; the stats window is on the stats tool only', () => {
    const keys = (name: string) => Object.keys(SIGNAL_READ_DEFINITIONS.find((d) => d.name === name)!.inputSchema.properties).sort();
    expect(keys('ads_get_datasets')).toEqual(['account_id', 'after', 'limit']);
    expect(keys('ads_get_customconversions')).toEqual(['account_id', 'after', 'limit']);
    expect(keys('ads_pixel_event_read')).toEqual(['account_id', 'after', 'limit', 'pixel_id']);
    expect(keys('ads_pixel_parameter_read')).toEqual(['account_id', 'after', 'limit', 'pixel_id']);
    expect(keys('ads_get_dataset_details')).toEqual(['account_id', 'pixel_id']);
    expect(keys('ads_get_dataset_stats')).toEqual(['account_id', 'aggregation', 'end_time', 'pixel_id', 'start_time']);
  });

  it('the requested fields never include a token or secret field', () => {
    expect(SIGNAL_FIELDS).toEqual({
      datasets: 'id,name,last_fired_time,is_created_by_business',
      details: 'id,name,last_fired_time,is_created_by_business,owner_business',
      conversions: 'id,name,pixel,rule,custom_event_type,is_archived',
    });
    expect(Object.values(SIGNAL_FIELDS).join(',')).not.toMatch(/token|secret|code\b/i);
  });
});

// ---------------------------------------------------------------------------------------------
// sanitizePaging
// ---------------------------------------------------------------------------------------------

describe('sanitizePaging', () => {
  const next = `${BASE}/act_123/adspixels?access_token=${TOKEN}&after=B`;
  const previous = `${BASE}/act_123/adspixels?access_token=${TOKEN}&before=A`;

  it.each([[undefined], [null], [''], ['text'], [0], [7], [false], [true]])('%p comes back as it was', (body) => {
    expect(sanitizePaging(body)).toBe(body);
  });

  it('a body with no paging comes back as the same object', () => {
    for (const body of [{}, { data: [] }, { data: [{ id: '1' }], summary: { total: 1 } }, { paging: null }, { paging: undefined }, { paging: 0 }, { paging: '' }, []]) {
      expect(sanitizePaging(body)).toBe(body);
    }
  });

  it('keeps the cursors, drops next and previous, and says whether each existed', () => {
    const out = sanitizePaging({ data: [{ id: '1' }], paging: { cursors: { before: 'A', after: 'B' }, next, previous } });
    expect(out).toEqual({ data: [{ id: '1' }], paging: { cursors: { before: 'A', after: 'B' }, has_next: true, has_previous: true } });
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });

  it.each([
    [{ cursors: { before: 'A', after: 'B' } }, { cursors: { before: 'A', after: 'B' }, has_next: false, has_previous: false }],
    [{ cursors: { after: 'B' }, next }, { cursors: { after: 'B' }, has_next: true, has_previous: false }],
    [{ cursors: { before: 'A' }, previous }, { cursors: { before: 'A' }, has_next: false, has_previous: true }],
    [{ cursors: {} }, { cursors: {}, has_next: false, has_previous: false }],
    [{ next }, { has_next: true, has_previous: false }],
    [{}, { has_next: false, has_previous: false }],
    [{ cursors: null, next: '' }, { has_next: false, has_previous: false }],
  ])('paging %j becomes %j', (paging, expected) => {
    expect((sanitizePaging({ data: [], paging }) as any).paging).toEqual(expected);
  });

  it('drops every paging key it does not know, including cursor keys', () => {
    const out: any = sanitizePaging({ data: [], paging: { cursors: { before: 'A', after: 'B', token: TOKEN }, next, previous, first: next, last: next, total_count: 9 } });
    expect(out.paging).toEqual({ cursors: { before: 'A', after: 'B' }, has_next: true, has_previous: true });
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });

  it('keeps a cursor that is empty text or null, because only undefined means absent', () => {
    expect((sanitizePaging({ paging: { cursors: { before: '', after: null } } }) as any).paging.cursors).toEqual({ before: '', after: null });
  });

  it('keeps every other field of the body, and does not change the body it is given', () => {
    const body = { data: [{ id: '1' }], summary: { total: 1 }, paging: { cursors: { after: 'B' }, next } };
    const copy = JSON.parse(JSON.stringify(body));
    const out: any = sanitizePaging(body);
    expect(out.data).toBe(body.data);
    expect(out.summary).toBe(body.summary);
    expect(out).not.toBe(body);
    expect(body).toEqual(copy);
  });

  it('paging that is not an object is replaced, never passed through', () => {
    expect((sanitizePaging({ paging: next }) as any).paging).toEqual({ has_next: false, has_previous: false });
    expect((sanitizePaging({ paging: 7 }) as any).paging).toEqual({ has_next: false, has_previous: false });
  });

  it('only cleans the top level: a nested paging block is left alone', () => {
    const body = { data: [{ id: '1', ads: { paging: { next } } }] };
    expect(sanitizePaging(body)).toBe(body);
  });
});

// ---------------------------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------------------------

describe('executeSignalsRead: what is asked of Graph', () => {
  it('ads_get_datasets reads the account\'s pixels with the dataset fields and a default page of 100', async () => {
    const graph = graphOf({ data: [{ id: '456' }] });
    await expect(run('ads_get_datasets', {}, graph)).resolves.toEqual({ data: [{ id: '456' }] });
    expect(graph.get).toHaveBeenCalledTimes(1);
    expect(callOf(graph, 0)).toEqual({ url: `${BASE}/act_123/adspixels`, params: { fields: SIGNAL_FIELDS.datasets, limit: 100, access_token: TOKEN }, timeout: 15000 });
  });

  it('ads_get_customconversions reads the account\'s custom conversions with the conversion fields', async () => {
    const graph = graphOf({ data: [] });
    await run('ads_get_customconversions', { limit: 25, after: 'CURSOR' }, graph);
    expect(callOf(graph, 0)).toEqual({ url: `${BASE}/act_123/customconversions`, params: { fields: SIGNAL_FIELDS.conversions, limit: 25, after: 'CURSOR', access_token: TOKEN }, timeout: 15000 });
  });

  it('ads_get_dataset_details checks the pixel is in the account, then reads it with the detail fields', async () => {
    const graph = graphOf(owns456, { id: '456', name: 'Main pixel' });
    await expect(run('ads_get_dataset_details', { pixel_id: '456' }, graph)).resolves.toEqual({ id: '456', name: 'Main pixel' });
    expect(graph.get).toHaveBeenCalledTimes(2);
    expect(callOf(graph, 0)).toEqual({ url: `${BASE}/act_123/adspixels`, params: { fields: 'id', limit: 100, access_token: TOKEN }, timeout: 15000 });
    expect(callOf(graph, 1)).toEqual({ url: `${BASE}/456`, params: { fields: SIGNAL_FIELDS.details, access_token: TOKEN }, timeout: 15000 });
  });

  it('ads_pixel_event_read reads the event_rules edge with the page arguments and no fields', async () => {
    const graph = graphOf(owns456, { data: [] });
    await run('ads_pixel_event_read', { pixel_id: '456', limit: 5, after: 'C' }, graph);
    expect(callOf(graph, 1)).toEqual({ url: `${BASE}/456/event_rules`, params: { limit: 5, after: 'C', access_token: TOKEN }, timeout: 15000 });
    // The ownership check always pages by 100, whatever the caller asked for.
    expect(callOf(graph, 0).params).toEqual({ fields: 'id', limit: 100, access_token: TOKEN });
  });

  it('ads_get_dataset_stats sends only the stats arguments it was given', async () => {
    const graph = graphOf(owns456, { data: [] });
    await run('ads_get_dataset_stats', { pixel_id: '456' }, graph);
    expect(callOf(graph, 1)).toEqual({ url: `${BASE}/456/stats`, params: { access_token: TOKEN }, timeout: 15000 });
    expect(Object.keys(callOf(graph, 1).params)).toEqual(['access_token']); // no keys sent with an undefined value
    const windowed = graphOf(owns456, { data: [] });
    await run('ads_get_dataset_stats', { pixel_id: '456', aggregation: 'url', end_time: '2027-02-10' }, windowed);
    expect(lastCall(windowed).params).toEqual({ aggregation: 'url', end_time: '2027-02-11', access_token: TOKEN });
  });

  // ENG-3916: Meta reads a day as its first second, so the end of the window is the start of the next day.
  it.each([
    ['2026-12-25', '2026-12-26'], ['2026-12-31', '2027-01-01'], ['2028-02-28', '2028-02-29'],
    ['2026-12-25T10:00:00Z', '2026-12-25T10:00:00Z'], ['1798185600', '1798185600'],
  ])('a window that ends on %p asks Meta for %p', async (end_time, sent) => {
    const graph = graphOf(owns456, { data: [] });
    await run('ads_get_dataset_stats', { pixel_id: '456', start_time: '2026-12-25', end_time }, graph);
    expect(lastCall(graph).params).toEqual({ start_time: '2026-12-25', end_time: sent, access_token: TOKEN });
  });

  it.each(['event', 'match_keys', 'url', 'host', 'device_type', 'pixel_fire'])('aggregation %s is passed through', async (aggregation) => {
    const graph = graphOf(owns456, { data: [] });
    await run('ads_get_dataset_stats', { pixel_id: '456', aggregation }, graph);
    expect(lastCall(graph).params.aggregation).toBe(aggregation);
  });

  it('uses META_API_VERSION when it is set', async () => {
    process.env.META_API_VERSION = 'v99.0';
    const graph = graphOf({ data: [] });
    await run('ads_get_datasets', {}, graph);
    expect(callOf(graph, 0).url).toBe('https://graph.facebook.com/v99.0/act_123/adspixels');
  });

  it('an account id stored with act_ is not prefixed twice', async () => {
    const graph = graphOf({ data: [] });
    await run('ads_get_datasets', {}, graph, { accountId: 'act_123', accessToken: TOKEN });
    expect(callOf(graph, 0).url).toBe(`${BASE}/act_123/adspixels`);
  });

  it('the access token always comes from the resolved credentials', async () => {
    const graph = graphOf(owns456);
    for (const name of NAMES) await run(name, PIXEL_TOOLS.includes(name) ? { pixel_id: '456' } : {}, graph);
    expect(graph.get).toHaveBeenCalledTimes(10); // two list reads, and an ownership check plus a read for each pixel tool
    for (const [, config] of graph.get.mock.calls) expect(config.params.access_token).toBe(TOKEN);
  });

  it('the page that comes back has its paging URLs removed', async () => {
    const graph = graphOf({ data: [{ id: '1' }], paging: { cursors: { after: 'B' }, next: `${BASE}/x?access_token=${TOKEN}` } });
    const out = await run('ads_get_datasets', {}, graph);
    expect(out).toEqual({ data: [{ id: '1' }], paging: { cursors: { after: 'B' }, has_next: true, has_previous: false } });
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });

  it.each([undefined, null])('arguments of %p are treated as none', async (args) => {
    const graph = graphOf({ data: [] });
    await expect(run('ads_get_datasets', args, graph)).resolves.toEqual({ data: [] });
  });

  it('blank optional text is dropped, and the default page size still applies', async () => {
    const graph = graphOf({ data: [] });
    await run('ads_get_datasets', { account_id: '  ', after: '\t' }, graph);
    expect(callOf(graph, 0).params).toEqual({ fields: SIGNAL_FIELDS.datasets, limit: 100, access_token: TOKEN });
  });
});

describe('executeSignalsRead: refusals before any Graph call', () => {
  const refused = async (name: string, args: unknown, message: string | RegExp) => {
    const graph = graphOf({ data: [] });
    const err = await run(name, args, graph).then(() => undefined, (e) => e);
    expect(err).toBeInstanceOf(MetaToolkitRefusal);
    expect(err.message).toEqual(typeof message === 'string' ? message : expect.stringMatching(message));
    expect(graph.get).not.toHaveBeenCalled();
  };

  it.each(['', 'ads_get_dataset', 'ADS_GET_DATASETS', 'meta_send_test_event', 'constructor'])('an unknown tool %p', async (name) => {
    await refused(name, {}, 'Unknown signals read tool.');
  });

  it.each([
    ['ads_get_datasets', { access_token: 'evil' }, 'access_token'],
    ['ads_get_datasets', { fields: 'access_token' }, 'fields'],
    ['ads_get_datasets', { pixel_id: '456' }, 'pixel_id'],
    ['ads_get_datasets', { pixel_id: '' }, 'pixel_id'], // a blank pixel_id is not dropped like other blank text
    ['ads_get_datasets', { aggregation: 'event' }, 'aggregation'],
    ['ads_get_dataset_details', { pixel_id: '456', limit: 10 }, 'limit'],
    ['ads_get_dataset_details', { pixel_id: '456', after: 'C' }, 'after'],
    ['ads_get_dataset_stats', { pixel_id: '456', limit: 10 }, 'limit'],
    ['ads_pixel_event_read', { pixel_id: '456', start_time: '2027-01-01' }, 'start_time'],
    ['ads_get_customconversions', { constructor: 'x' }, 'constructor'],
    ['ads_get_customconversions', { hasOwnProperty: 'x' }, 'hasOwnProperty'],
  ])('%s with an argument it does not take (%j)', async (name, args, key) => {
    await refused(name, args, `Unsupported signals argument: ${key}`);
  });

  it.each([0, -1, 101, 1000, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '10', true, null, [10]])('a limit of %p', async (limit) => {
    await refused('ads_get_datasets', { limit }, 'limit must be an integer from 1 to 100.');
  });

  it.each([1, 50, 100])('a limit of %p is accepted and sent as is', async (limit) => {
    const graph = graphOf({ data: [] });
    await run('ads_get_datasets', { limit }, graph);
    expect(callOf(graph, 0).params.limit).toBe(limit);
  });

  it.each([
    ['ads_get_datasets', { after: 7 }, 'after'],
    ['ads_get_datasets', { after: ['C'] }, 'after'],
    ['ads_get_datasets', { after: null }, 'after'],
    ['ads_get_dataset_stats', { pixel_id: '456', start_time: 1767225600 }, 'start_time'],
    ['ads_get_dataset_stats', { pixel_id: '456', end_time: { iso: '2027-01-01' } }, 'end_time'],
    ['ads_get_dataset_stats', { pixel_id: '456', aggregation: ['event'] }, 'aggregation'],
  ])('%s with a value that is not text (%j)', async (name, args, key) => {
    await refused(name, args, `${key} must be a string.`);
  });

  it.each(['EVENT', 'events', 'day', 'event,url', ' event'])('an aggregation of %p', async (aggregation) => {
    await refused('ads_get_dataset_stats', { pixel_id: '456', aggregation }, 'Unsupported aggregation.');
  });

  it.each([
    ['start_time', 'yesterday'], ['start_time', '12345678'], ['start_time', '12345678901'], ['start_time', '-1767225600'],
    ['end_time', 'now'], ['end_time', '2027-13-45'], ['end_time', '1767225600.5x'],
    // ENG-3714: Meta moves these to another day.
    ['start_time', '2026-11-31'], ['end_time', '2026-11-31'], ['start_time', '2026-02-29'], ['end_time', '2026-11-31T10:00:00Z'],
  ])('%s of %p is not a time', async (key, value) => {
    await refused('ads_get_dataset_stats', { pixel_id: '456', [key]: value }, `${key} must be a unix timestamp or an ISO 8601 date.`);
  });

  it.each([
    ['1767225600', '1767139200'],
    ['2027-02-10', '2027-02-09'],
    ['2027-02-10T00:00:00Z', '1767139200'], // ISO against unix seconds
  ])('a window that starts at %p and ends at %p', async (start_time, end_time) => {
    await refused('ads_get_dataset_stats', { pixel_id: '456', start_time, end_time }, 'start_time must be before end_time.');
  });

  it('29 February in a leap year is sent as it is', async () => {
    const graph = graphOf(owns456, { data: [] });
    await run('ads_get_dataset_stats', { pixel_id: '456', start_time: '2028-02-29', end_time: '2028-02-29T10:00:00Z' }, graph);
    expect(lastCall(graph).params).toEqual({ start_time: '2028-02-29', end_time: '2028-02-29T10:00:00Z', access_token: TOKEN });
  });

  it('a window that starts and ends at the same moment is accepted', async () => {
    const graph = graphOf(owns456, { data: [] });
    await run('ads_get_dataset_stats', { pixel_id: '456', start_time: '1767225600', end_time: '2026-01-01T00:00:00Z' }, graph);
    expect(lastCall(graph).params).toEqual({ start_time: '1767225600', end_time: '2026-01-01T00:00:00Z', access_token: TOKEN });
  });

  it.each(['999', 'act_999', '1234', '12', 'act_', 'ACT_123', 123.5, ['123', '999']])('an account id of %p, which is not the resolved account', async (account_id) => {
    await refused('ads_get_datasets', { account_id }, 'Resolved Meta credentials do not match the selected ad account.');
  });

  it.each(['123', 'act_123', 123])('an account id of %p is the resolved account, and is never sent to Graph', async (account_id) => {
    const graph = graphOf({ data: [] });
    await run('ads_get_datasets', { account_id }, graph);
    expect(callOf(graph, 0).params).not.toHaveProperty('account_id');
  });

  it.each(PIXEL_TOOLS)('%s with no pixel_id', async (name) => {
    await refused(name, {}, 'pixel_id must be a numeric string.');
  });

  it.each(['', ' ', 'abc', '45.6', '-456', '456 ', '../me', '456/stats', '456?fields=access_token', 456, ['456'], null])('a pixel_id of %p', async (pixel_id) => {
    await refused('ads_get_dataset_details', { pixel_id }, 'pixel_id must be a numeric string.');
  });
});

describe('executeSignalsRead: the pixel must be in the selected ad account', () => {
  const pageOf = (ids: unknown[], after?: string, hasNext = true) => ({ data: ids.map((id) => ({ id })), ...(after ? { paging: { cursors: { after }, ...(hasNext ? { next: 'https://untrusted.invalid/next' } : {}) } } : {}) });
  const notOwned = async (graph: { get: jest.Mock }, calls: number) => {
    const err = await run('ads_get_dataset_details', { pixel_id: '456' }, graph).then(() => undefined, (e) => e);
    expect(err).toBeInstanceOf(MetaToolkitRefusal);
    expect(err.message).toBe('That pixel is not in the selected ad account.');
    expect(graph.get).toHaveBeenCalledTimes(calls);
    for (const [url] of graph.get.mock.calls) expect(url).toBe(`${BASE}/act_123/adspixels`);
  };

  it('a pixel on a later page is found by following the cursor', async () => {
    const graph = graphOf(pageOf(['1'], 'P2'), pageOf(['2'], 'P3'), pageOf(['456']), { id: '456' });
    await expect(run('ads_get_dataset_details', { pixel_id: '456' }, graph)).resolves.toEqual({ id: '456' });
    expect(graph.get.mock.calls.slice(0, 3).map(([, c]) => c.params.after)).toEqual([undefined, 'P2', 'P3']);
    expect(callOf(graph, 3).url).toBe(`${BASE}/456`);
  });

  it('a pixel id that Graph returns as a number still matches', async () => {
    const graph = graphOf(pageOf([456]), { id: '456' });
    await expect(run('ads_get_dataset_details', { pixel_id: '456' }, graph)).resolves.toEqual({ id: '456' });
  });

  it.each([
    ['an account with no pixels', { data: [] }],
    ['a page with other pixels and no further page', pageOf(['1', '4567', '45'])],
    ['a list with entries that are not objects', { data: [null, undefined, '456', 456] }],
  ])('%s: refused, and the pixel is never read', async (_what, body) => {
    await notOwned(graphOf(body), 1);
  });

  describe('ENG-3607: a pixel list that cannot be read is a failed read, not a missing pixel', () => {
    const UNREADABLE: Array<[string, unknown]> = [
      ['a body with no data', {}], ['data that is not a list', { data: { id: '456' } }], ['data that is text', { data: '456' }],
    ];
    const FAILED = { success: false, message: 'Meta could not complete this read.' };

    it.each(UNREADABLE)('%s: the pixel is never read', async (_what, body) => {
      for (const name of PIXEL_TOOLS) {
        const graph = graphOf(body);
        await expect(run(name, { pixel_id: '456' }, graph)).resolves.toMatchObject(FAILED);
        expect(graph.get).toHaveBeenCalledTimes(1);
      }
    });

    it.each([null, '<html></html>'])('ENG-3663: a body that is not JSON (%j): the pixel is never read, and the caller is told to try again', async (body) => {
      const graph = graphOf(body);
      await expect(run('ads_get_dataset_details', { pixel_id: '456' }, graph)).resolves.toMatchObject({ success: false, errorClass: 'invalid_output', error: "Meta's answer could not be read." });
      expect(graph.get).toHaveBeenCalledTimes(1);
    });

    // Meta can answer 200 with an error body; its code then decides the advice, as for an HTTP error.
    it.each([
      [1, { errorType: 'transient', message: 'Down. Meta is temporarily unavailable or throttling; try again shortly.' }],
      [190, { errorType: 'configuration', error: 'Down.' }],
      [100, { errorType: 'handler', message: 'Down.' }],
    ])('an error body with code %d keeps Meta\'s message and code', async (code, expected) => {
      const graph = graphOf({ error: { code, message: 'Down.' } });
      await expect(run('ads_get_dataset_details', { pixel_id: '456' }, graph)).resolves.toMatchObject({ success: false, metaErrorCode: code, ...expected });
      expect(graph.get).toHaveBeenCalledTimes(1);
    });

    it('also on a later page', async () => {
      const graph = graphOf(pageOf(['1'], 'P2'), {});
      await expect(run('ads_get_dataset_details', { pixel_id: '456' }, graph)).resolves.toMatchObject(FAILED);
      expect(graph.get).toHaveBeenCalledTimes(2);
    });

    it('the ad set check says it could not check', async () => {
      const lookup = {
        listCustomConversions: jest.fn(),
        // As in agentModeService.toolkitMetaConversionLookup: a failed read throws its message.
        listPixelEventNames: async (pixel_id: string) => {
          const body: any = await run('ads_get_dataset_stats', { pixel_id, aggregation: 'event' }, graphOf({}));
          if (body?.success === false) throw new Error(body.message);
          return [];
        },
      };
      await expect(assertOptimisationEventConfigured({ pixel_id: '456', custom_event_type: 'OTHER', custom_event_str: 'X' }, lookup))
        .rejects.toThrow('Could not check the optimisation event with Meta right now (Meta could not complete this read.). Nothing was sent; try again shortly.');
    });
  });

  it('a cursor with no next page ends the walk', async () => {
    await notOwned(graphOf(pageOf(['1'], 'P2', false)), 1);
  });

  it.each([[7], [''], [null], [['P2']]])('a cursor of %p ends the walk', async (after) => {
    await notOwned(graphOf({ data: [{ id: '1' }], paging: { next: 'https://untrusted.invalid/next', cursors: { after } } }), 1);
  });

  it('a cursor that repeats ends the walk', async () => {
    await notOwned(graphOf(pageOf(['1'], 'P2'), pageOf(['2'], 'P3'), pageOf(['3'], 'P2')), 3);
  });

  it('the walk stops after 50 pages', async () => {
    let n = 0;
    const graph = { get: jest.fn(async () => ({ data: pageOf([String(n)], `P${n += 1}`) })) };
    await notOwned(graph, 50);
  });

  it('the paging URL Graph returns is never requested', async () => {
    const graph = graphOf(pageOf(['1'], 'P2'), pageOf(['456']), { id: '456' });
    await run('ads_get_dataset_details', { pixel_id: '456' }, graph);
    expect(graph.get.mock.calls.map(([url]) => url)).toEqual([`${BASE}/act_123/adspixels`, `${BASE}/act_123/adspixels`, `${BASE}/456`]);
  });
});

// ---------------------------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------------------------

describe('executeSignalsRead: when Meta fails', () => {
  it('a rejected request is a result, not a throw: Meta\'s message, class, code and HTTP status', async () => {
    const graph = graphOf(httpError(400, { code: 100, type: 'OAuthException', message: 'Unsupported get request.' }));
    await expect(run('ads_get_datasets', {}, graph)).resolves.toEqual({
      success: false, message: 'Unsupported get request.', error: 'Unsupported get request.',
      errorClass: 'upstream_rejected', errorType: 'handler', metaErrorCode: 100, code: 400,
    });
    expect(graph.get).toHaveBeenCalledTimes(1); // not retried
  });

  it('an expired token asks the user to reconnect, and is not retried', async () => {
    const graph = graphOf(httpError(400, { code: 190, message: 'Error validating access token: Session has expired.' }));
    await expect(run('ads_get_datasets', {}, graph)).resolves.toEqual({
      success: false, message: `Error validating access token: Session has expired. ${META_RECONNECT_MESSAGE}`,
      error: 'Error validating access token: Session has expired.',
      errorClass: 'auth', errorType: 'configuration', metaErrorCode: 190, code: 400,
    });
    expect(graph.get).toHaveBeenCalledTimes(1);
  });

  it('a missing permission is a configuration problem that reconnecting does not fix', async () => {
    const graph = graphOf(httpError(403, { code: 200, message: '(#200) Requires ads_read permission' }));
    const out: any = await run('ads_get_customconversions', {}, graph);
    expect(out).toMatchObject({ success: false, errorClass: 'auth', errorType: 'configuration', metaErrorCode: 200, code: 403 });
    expect(out.message).toBe(`(#200) Requires ads_read permission ${META_PERMISSION_MESSAGE}`);
    expect(out.message).not.toContain('reconnect Meta');
  });

  it.each([
    ['a 500', httpError(500), 'upstream_5xx', 'Meta could not complete this read.', 500],
    ['a 503', httpError(503), 'upstream_5xx', 'Meta could not complete this read.', 503],
    ['a 429', httpError(429), 'rate_limit', 'Meta could not complete this read.', 429],
    ['Graph throttle code 17', httpError(400, { code: 17, message: 'User request limit reached' }), 'rate_limit', 'User request limit reached', 400],
    ['Graph transient code 2', httpError(500, { code: 2, message: 'An unexpected error has occurred.' }), 'upstream_5xx', 'An unexpected error has occurred.', 500],
  ])('%s is tried three times, then reported as transient', async (_what, error, errorClass, base, status) => {
    const graph = graphOf(error);
    const out: any = await run('ads_get_datasets', {}, graph);
    expect(graph.get).toHaveBeenCalledTimes(3);
    expect(out).toMatchObject({ success: false, error: base, errorClass, errorType: 'transient', code: status });
    expect(out.message).toBe(`${base} Meta is temporarily unavailable or throttling; try again shortly.`);
  });

  it('a timeout is tried three times, then reported with no HTTP status', async () => {
    const graph = graphOf(networkError('ECONNABORTED', 'timeout of 15000ms exceeded'));
    const out: any = await run('ads_get_datasets', {}, graph);
    expect(graph.get).toHaveBeenCalledTimes(3);
    expect(out).toEqual({
      success: false, message: 'Meta did not respond in time. Meta is temporarily unavailable or throttling; try again shortly.',
      error: 'Meta did not respond in time.', errorClass: 'timeout', errorType: 'transient',
    });
  });

  it('a connection reset is tried three times', async () => {
    const graph = graphOf(networkError('ECONNRESET', 'socket hang up'));
    const out: any = await run('ads_get_datasets', {}, graph);
    expect(graph.get).toHaveBeenCalledTimes(3);
    expect(out).toMatchObject({ success: false, errorClass: 'network_error', errorType: 'transient' });
  });

  it('a DNS failure is a result too, with a message that says to try again, and no automatic retry', async () => {
    const graph = graphOf(networkError('ENOTFOUND', 'getaddrinfo ENOTFOUND graph.facebook.com'));
    await expect(run('ads_get_datasets', {}, graph)).resolves.toEqual({
      success: false, message: 'Meta could not complete this read. Meta is temporarily unavailable or throttling; try again shortly.',
      error: 'Meta could not complete this read.', errorClass: 'network_error', errorType: 'transient',
    });
    expect(graph.get).toHaveBeenCalledTimes(1);
  });

  it('one or two transient failures followed by an answer return the answer', async () => {
    const one = graphOf(httpError(500), { data: [{ id: '1' }] });
    await expect(run('ads_get_datasets', {}, one)).resolves.toEqual({ data: [{ id: '1' }] });
    expect(one.get).toHaveBeenCalledTimes(2);
    const two = graphOf(httpError(503), httpError(429), { data: [{ id: '2' }] });
    await expect(run('ads_get_datasets', {}, two)).resolves.toEqual({ data: [{ id: '2' }] });
    expect(two.get).toHaveBeenCalledTimes(3);
  });

  it('a transient failure followed by a refusal reports the refusal', async () => {
    const graph = graphOf(httpError(500), httpError(400, { code: 100, message: 'Unsupported get request.' }));
    const out: any = await run('ads_get_datasets', {}, graph);
    expect(out).toMatchObject({ success: false, errorClass: 'upstream_rejected', metaErrorCode: 100 });
    expect(graph.get).toHaveBeenCalledTimes(2);
  });

  it('a failure during the ownership check is reported, and the pixel is never read', async () => {
    const graph = graphOf(httpError(400, { code: 190, message: 'Invalid OAuth access token.' }));
    const out: any = await run('ads_get_dataset_stats', { pixel_id: '456' }, graph);
    expect(out).toMatchObject({ success: false, errorClass: 'auth', errorType: 'configuration' });
    expect(graph.get.mock.calls.map(([url]) => url)).toEqual([`${BASE}/act_123/adspixels`]);
  });

  it('a transient failure during the ownership check is retried, then the read goes ahead', async () => {
    const graph = graphOf(httpError(500), owns456, { id: '456' });
    await expect(run('ads_get_dataset_details', { pixel_id: '456' }, graph)).resolves.toEqual({ id: '456' });
    expect(graph.get).toHaveBeenCalledTimes(3);
  });

  it('a failure on the pixel read itself is reported after ownership passed', async () => {
    const graph = graphOf(owns456, httpError(400, { code: 100, message: 'Unsupported get request.' }));
    const out: any = await run('ads_pixel_event_read', { pixel_id: '456' }, graph);
    expect(out).toMatchObject({ success: false, error: 'Unsupported get request.', metaErrorCode: 100 });
  });

  it.each(NAMES)('%s: no failure result ever carries the access token', async (name) => {
    const args = PIXEL_TOOLS.includes(name) ? { pixel_id: '456' } : {};
    for (const error of [httpError(400, { code: 100, message: 'Bad request.' }), httpError(500), httpError(401), networkError('ETIMEDOUT', 'connect ETIMEDOUT')]) {
      const out = await run(name, args, graphOf(error));
      expect(out).toMatchObject({ success: false });
      expect(JSON.stringify(out)).not.toContain(TOKEN);
      expect(JSON.stringify(out)).not.toContain('graph.facebook.com');
    }
  });

  it.each([
    ['a TypeError', new TypeError('Cannot read properties of undefined')],
    ['an Error with no response and no network code', new Error('boom')],
    ['an Error with an unknown code', Object.assign(new Error('boom'), { code: 'ERR_BAD_OPTION' })],
    ['a thrown string', 'boom'],
  ])('%s from the client is not dressed up as a Meta failure: it is thrown', async (_what, thrown) => {
    const graph = { get: jest.fn().mockRejectedValue(thrown) };
    await expect(run('ads_get_datasets', {}, graph)).rejects.toBe(thrown);
    expect(graph.get).toHaveBeenCalledTimes(1);
  });

  it.each(LIST_TOOLS)('%s: a refusal is thrown as a MetaToolkitRefusal, never returned as a failure result', async (name) => {
    await expect(run(name, { limit: 0 }, graphOf({ data: [] }))).rejects.toBeInstanceOf(MetaToolkitRefusal);
  });
});

describe('signalsReadFailure', () => {
  it('uses Meta\'s message when there is one, and a generic one when there is not', () => {
    expect(signalsReadFailure(httpError(400, { code: 100, message: 'Unsupported get request.' })).error).toBe('Unsupported get request.');
    for (const error of [httpError(400), httpError(400, { code: 100 }), httpError(400, { code: 100, message: '' }), httpError(400, { code: 100, message: { text: 'x' } })]) {
      expect(signalsReadFailure(error).error).toBe('Meta could not complete this read.');
    }
  });

  it('always has success false, a message, an error, a class and a type', () => {
    for (const error of [undefined, null, {}, 'text', new Error('x'), httpError(500), httpError(400, { code: 190 })]) {
      const out = signalsReadFailure(error);
      expect(out.success).toBe(false);
      expect(typeof out.message).toBe('string');
      expect(typeof out.error).toBe('string');
      expect(['auth', 'rate_limit', 'timeout', 'upstream_5xx', 'invalid_output', 'upstream_rejected']).toContain(out.errorClass);
      expect(['configuration', 'transient', 'handler']).toContain(out.errorType);
    }
  });

  it('the type is configuration for a credential problem, never the word credential', () => {
    expect(signalsReadFailure(httpError(401)).errorType).toBe('configuration');
    expect(signalsReadFailure(httpError(403)).errorType).toBe('configuration');
  });

  it('a 401 with no Graph code is treated as a bad token', () => {
    expect(signalsReadFailure(httpError(401)).message).toBe(`Meta could not complete this read. ${META_RECONNECT_MESSAGE}`);
  });

  it('includes metaErrorCode only when Graph sent a code, and code only when there was an HTTP status', () => {
    expect(signalsReadFailure(httpError(400, { code: 0, message: 'x' }))).toMatchObject({ metaErrorCode: 0, code: 400 });
    expect(signalsReadFailure(httpError(400, { message: 'x' }))).not.toHaveProperty('metaErrorCode');
    expect(signalsReadFailure(networkError('ECONNRESET', 'socket hang up'))).not.toHaveProperty('code');
    expect(signalsReadFailure(networkError('ECONNRESET', 'socket hang up'))).not.toHaveProperty('metaErrorCode');
  });

  it('never copies the request URL, config or stack into the result', () => {
    const out = signalsReadFailure(httpError(500, { code: 2, message: 'An unexpected error has occurred.' }));
    expect(Object.keys(out).sort()).toEqual(['code', 'error', 'errorClass', 'errorType', 'message', 'metaErrorCode', 'success']);
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });
});
