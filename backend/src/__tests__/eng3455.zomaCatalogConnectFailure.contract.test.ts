/**
 * ENG-3455 — zomaCatalogAccess.ts and zomaConnectFailure.ts, tested as units.
 *
 * zomaMetaCatalogAccess.test.ts and zomaConnectFailure.test.ts cover these modules through the gateway
 * and the connect callbacks. This file calls the exported functions directly, with an injected loader,
 * clock and store. Nothing here reads the user table or opens a socket.
 */
jest.mock('../services/db', () => ({ userDb: { getUserByIdConsistent: jest.fn(), updateUser: jest.fn() } }));
jest.mock('../mcp/zomaSetupLog', () => ({ logZomaSetup: jest.fn() }));

import { userDb } from '../services/db';
import { logZomaSetup } from '../mcp/zomaSetupLog';
import {
  __resetMetaCatalogAccessCache,
  isMetaCatalogReconnectRefusal,
  isMissingCatalogPermission,
  META_CATALOG_SCOPES,
  metaCatalogReconnectMessage,
  metaCatalogsEnabledForUserId,
  metaCatalogsOnForEveryone,
  metaMarketingScopesFor,
  type LoadCatalogSubject,
} from '../mcp/zomaCatalogAccess';
import {
  clearZomaConnectFailure,
  defaultZomaConnectFailureStore,
  isSpentAuthorizationCode,
  noteZomaConnectFailure,
  parseZomaConnectFailure,
  zomaConnectFailureText,
  type ZomaConnectFailure,
  type ZomaConnectFailureStore,
} from '../mcp/zomaConnectFailure';

const OFF = { ZOMA_META_CATALOGS: 'off' } as NodeJS.ProcessEnv;
const ON = {} as NodeJS.ProcessEnv;
const FIVE_MIN = 5 * 60 * 1000;
const T0 = Date.parse('2027-02-10T12:00:00Z');

const mockedDb = userDb as unknown as { getUserByIdConsistent: jest.Mock; updateUser: jest.Mock };
const mockedLog = logZomaSetup as jest.Mock;

let errorLog: jest.SpyInstance;
beforeEach(() => {
  __resetMetaCatalogAccessCache();
  jest.clearAllMocks();
  errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => errorLog.mockRestore());

// ---------------------------------------------------------------------------------------------
// zomaCatalogAccess
// ---------------------------------------------------------------------------------------------

describe('metaCatalogsOnForEveryone', () => {
  it.each(['on', 'true', '1', 'yes', '', 'offf', 'o ff'])('ZOMA_META_CATALOGS=%p is on', (value) => {
    expect(metaCatalogsOnForEveryone({ ZOMA_META_CATALOGS: value })).toBe(true);
  });

  it.each(['off', 'OFF', ' Off ', 'off\n', 'false', '0', 'no'])('ZOMA_META_CATALOGS=%p is off', (value) => {
    expect(metaCatalogsOnForEveryone({ ZOMA_META_CATALOGS: value })).toBe(false);
  });

  it('is on when the variable is not set (Meta App Review passed 2026-12-25)', () => {
    expect(metaCatalogsOnForEveryone({})).toBe(true);
  });
});

describe('metaCatalogsEnabledForUserId', () => {
  const loader = (subject: Awaited<ReturnType<LoadCatalogSubject>>) => jest.fn<ReturnType<LoadCatalogSubject>, [string]>().mockResolvedValue(subject);

  it('on for everyone: true without a user id, and the user is never read', async () => {
    const load = loader(undefined);
    expect(await metaCatalogsEnabledForUserId(undefined, ON, load)).toBe(true);
    expect(await metaCatalogsEnabledForUserId('u1', ON, load)).toBe(true);
    expect(load).not.toHaveBeenCalled();
  });

  it.each([undefined, ''])('a user id of %p is refused without a read', async (userId) => {
    const load = loader({ isAdmin: true });
    expect(await metaCatalogsEnabledForUserId(userId, OFF, load)).toBe(false);
    expect(load).not.toHaveBeenCalled();
  });

  it.each([
    [{ isAdmin: true }, true],
    [{ zomaMetaCatalogs: true }, true],
    [{ isAdmin: true, zomaMetaCatalogs: false }, true],
    [{ isAdmin: false, zomaMetaCatalogs: true }, true],
    [{ isAdmin: false, zomaMetaCatalogs: false }, false],
    [{}, false],
    [undefined, false], // no such user
    [{ isAdmin: 'true' }, false], // only the boolean true counts
    [{ isAdmin: 1 }, false],
    [{ zomaMetaCatalogs: 'true' }, false],
    [{ zomaMetaCatalogs: 1 }, false],
    [null, false],
  ])('subject %p → %p', async (subject, expected) => {
    expect(await metaCatalogsEnabledForUserId('u1', OFF, loader(subject as any), () => T0)).toBe(expected);
  });

  it('asks for the user it was given', async () => {
    const load = loader({ isAdmin: true });
    await metaCatalogsEnabledForUserId('user-42', OFF, load, () => T0);
    expect(load).toHaveBeenCalledWith('user-42');
  });

  it('a yes is cached for under five minutes, then read again', async () => {
    let now = T0;
    const load = loader({ isAdmin: true });
    const ask = () => metaCatalogsEnabledForUserId('u1', OFF, load, () => now);
    expect(await ask()).toBe(true);
    now = T0 + FIVE_MIN - 1;
    expect(await ask()).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
    now = T0 + FIVE_MIN; // exactly five minutes: the cached answer has expired
    load.mockResolvedValue({ isAdmin: false });
    expect(await ask()).toBe(false);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('a no is cached too, so a newly granted user waits out the five minutes', async () => {
    let now = T0;
    const load = loader({ isAdmin: false });
    const ask = () => metaCatalogsEnabledForUserId('u1', OFF, load, () => now);
    expect(await ask()).toBe(false);
    load.mockResolvedValue({ zomaMetaCatalogs: true });
    now = T0 + FIVE_MIN - 1;
    expect(await ask()).toBe(false);
    now = T0 + FIVE_MIN;
    expect(await ask()).toBe(true);
  });

  it('one user\'s answer is never used for another user', async () => {
    const load = jest.fn(async (userId: string) => ({ isAdmin: userId === 'admin' }));
    expect(await metaCatalogsEnabledForUserId('admin', OFF, load, () => T0)).toBe(true);
    expect(await metaCatalogsEnabledForUserId('customer', OFF, load, () => T0)).toBe(false);
    expect(await metaCatalogsEnabledForUserId('admin', OFF, load, () => T0)).toBe(true);
    expect(load.mock.calls.map(([id]) => id)).toEqual(['admin', 'customer']);
  });

  it('__resetMetaCatalogAccessCache drops every cached answer', async () => {
    const load = jest.fn(async (_userId: string) => ({ isAdmin: true }));
    await metaCatalogsEnabledForUserId('u1', OFF, load, () => T0);
    await metaCatalogsEnabledForUserId('u2', OFF, load, () => T0);
    __resetMetaCatalogAccessCache();
    load.mockImplementation(async () => ({ isAdmin: false }));
    expect(await metaCatalogsEnabledForUserId('u1', OFF, load, () => T0)).toBe(false);
    expect(await metaCatalogsEnabledForUserId('u2', OFF, load, () => T0)).toBe(false);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('a failed read is a no, is not cached, and does not throw', async () => {
    const load = jest.fn<ReturnType<LoadCatalogSubject>, [string]>().mockRejectedValueOnce(new Error('table down')).mockResolvedValue({ isAdmin: true });
    expect(await metaCatalogsEnabledForUserId('u1', OFF, load, () => T0)).toBe(false);
    expect(await metaCatalogsEnabledForUserId('u1', OFF, load, () => T0)).toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('a failed read does not replace a cached yes that is still fresh', async () => {
    const load = jest.fn<ReturnType<LoadCatalogSubject>, [string]>().mockResolvedValueOnce({ isAdmin: true }).mockRejectedValue(new Error('table down'));
    expect(await metaCatalogsEnabledForUserId('u1', OFF, load, () => T0)).toBe(true);
    expect(await metaCatalogsEnabledForUserId('u1', OFF, load, () => T0 + 1000)).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
    // Once it expires the failed read fails closed.
    expect(await metaCatalogsEnabledForUserId('u1', OFF, load, () => T0 + FIVE_MIN)).toBe(false);
  });

  it('a loader that throws something that is not an Error still fails closed', async () => {
    const load = jest.fn<ReturnType<LoadCatalogSubject>, [string]>().mockRejectedValue('boom');
    expect(await metaCatalogsEnabledForUserId('u1', OFF, load, () => T0)).toBe(false);
  });

  it('turning catalogs on for everyone wins over a cached no', async () => {
    const load = loader({ isAdmin: false });
    expect(await metaCatalogsEnabledForUserId('u1', OFF, load, () => T0)).toBe(false);
    expect(await metaCatalogsEnabledForUserId('u1', ON, load, () => T0)).toBe(true);
  });

  describe('default loader (mocked user table)', () => {
    it.each([
      [{ isAdmin: true }, true],
      [{ zomaMetaCatalogs: true }, true],
      [{ isAdmin: 'true', zomaMetaCatalogs: 1 }, false],
      [{ isAdmin: false }, false],
      [null, false],
      [undefined, false],
    ])('user row %p → %p', async (row, expected) => {
      mockedDb.getUserByIdConsistent.mockResolvedValue(row);
      expect(await metaCatalogsEnabledForUserId('u1', OFF)).toBe(expected);
      expect(mockedDb.getUserByIdConsistent).toHaveBeenCalledWith('u1');
    });

    it('a user table error fails closed', async () => {
      mockedDb.getUserByIdConsistent.mockRejectedValue(new Error('table down'));
      expect(await metaCatalogsEnabledForUserId('u1', OFF)).toBe(false);
    });
  });
});

describe('metaMarketingScopesFor', () => {
  const BASE = ['ads_management', 'ads_read', 'pages_show_list'] as const;
  const yes = jest.fn().mockResolvedValue(true);
  const no = jest.fn().mockResolvedValue(false);

  it('the catalog scopes are business_management and catalog_management', () => {
    expect([...META_CATALOG_SCOPES]).toEqual(['business_management', 'catalog_management']);
  });

  it('catalogs on: the two scopes are added after the base scopes', async () => {
    expect(await metaMarketingScopesFor('u1', BASE, yes)).toEqual([...BASE, 'business_management', 'catalog_management']);
    expect(yes).toHaveBeenCalledWith('u1');
  });

  it('catalogs off: the base scopes, as a new array', async () => {
    const out = await metaMarketingScopesFor('u1', BASE, no);
    expect(out).toEqual([...BASE]);
    expect(out).not.toBe(BASE);
  });

  it('a scope already in the base is not added twice, and keeps its place', async () => {
    expect(await metaMarketingScopesFor('u1', ['business_management', 'ads_read'], yes)).toEqual(['business_management', 'ads_read', 'catalog_management']);
    expect(await metaMarketingScopesFor('u1', ['catalog_management', 'business_management'], yes)).toEqual(['catalog_management', 'business_management']);
  });

  it('never changes the base array', async () => {
    const base = Object.freeze(['ads_read']) as readonly string[];
    await expect(metaMarketingScopesFor('u1', base, yes)).resolves.toEqual(['ads_read', 'business_management', 'catalog_management']);
    expect(base).toEqual(['ads_read']);
  });

  it('an empty base with catalogs on is just the catalog scopes', async () => {
    expect(await metaMarketingScopesFor('u1', [], yes)).toEqual(['business_management', 'catalog_management']);
  });

  it.each([
    ['rejects', jest.fn().mockRejectedValue(new Error('gate down'))],
    ['throws', jest.fn(() => { throw new Error('gate down'); })],
  ])('a gate that %s leaves the base scopes unchanged', async (_how, gate) => {
    expect(await metaMarketingScopesFor('u1', BASE, gate as any)).toEqual([...BASE]);
  });

  it.each([1, 'yes', {}, null, undefined])('an untyped gate answer of %p is read by truthiness', async (answer) => {
    // The gate is typed boolean. This pins what an untyped caller gets: any truthy answer adds the scopes.
    const out = await metaMarketingScopesFor('u1', ['ads_read'], jest.fn().mockResolvedValue(answer) as any);
    expect(out).toEqual(answer ? ['ads_read', 'business_management', 'catalog_management'] : ['ads_read']);
  });

  it('with the default gate and catalogs switched off: an admin gets the scopes, a customer does not', async () => {
    process.env.ZOMA_META_CATALOGS = 'off';
    mockedDb.getUserByIdConsistent.mockImplementation(async (id: string) => ({ isAdmin: id === 'admin' }));
    expect(await metaMarketingScopesFor('admin', ['ads_read'])).toEqual(['ads_read', 'business_management', 'catalog_management']);
    expect(await metaMarketingScopesFor('customer', ['ads_read'])).toEqual(['ads_read']);
    delete process.env.ZOMA_META_CATALOGS;
    expect(await metaMarketingScopesFor('customer', ['ads_read'])).toEqual(['ads_read', 'business_management', 'catalog_management']);
  });
});

describe('catalog permission refusals', () => {
  it.each([
    '(#100) Requires business_management permission to access the field.',
    '(#200) Requires catalog_management permission to manage the object',
    'requires BUSINESS_MANAGEMENT permission',
    'Meta said: (#100) Requires catalog_management permission. Try again.',
  ])('%p is a missing catalog permission', (message) => {
    expect(isMissingCatalogPermission(message)).toBe(true);
  });

  it.each([
    '',
    '(#200) Requires ads_management permission to manage the object',
    '(#10) Requires pages_read_engagement permission',
    'business_management',
    'Requires business_management',
    'Requires business_management or catalog_management',
    'Requires  business_management permission', // two spaces: not Meta's wording
    'Requires business_management_extra permission',
    '(#100) Unsupported get request.',
  ])('%p is not', (message) => {
    expect(isMissingCatalogPermission(message)).toBe(false);
  });

  it('gives the same answer every time it is asked', () => {
    const message = '(#100) Requires business_management permission to access the field.';
    expect([1, 2, 3].map(() => isMissingCatalogPermission(message))).toEqual([true, true, true]);
  });

  it('the reconnect message carries the link when there is one, and points at zoma_status when there is not', () => {
    const withLink = metaCatalogReconnectMessage('https://api.example.com/zoma/connect/abc');
    expect(withLink).toBe(
      'Product catalogs need two Meta permissions that this Meta connection has not granted (business_management and catalog_management). Nothing was read or changed. Reconnect Meta and approve product catalog access on Meta\'s screen → https://api.example.com/zoma/connect/abc',
    );
    for (const none of [undefined, '']) {
      expect(metaCatalogReconnectMessage(none)).toBe(
        'Product catalogs need two Meta permissions that this Meta connection has not granted (business_management and catalog_management). Nothing was read or changed. Reconnect Meta (zoma_status has the link) and approve product catalog access on Meta\'s screen.',
      );
    }
  });

  it('every reconnect message is recognised as the reconnect refusal', () => {
    for (const link of [undefined, '', 'https://api.example.com/zoma/connect/abc']) {
      expect(isMetaCatalogReconnectRefusal(metaCatalogReconnectMessage(link))).toBe(true);
    }
  });

  it.each([
    '',
    '(#100) Requires business_management permission to access the field.',
    'product catalogs need two Meta permissions that this Meta connection has not granted (business_management and catalog_management).',
    'Error: Product catalogs need two Meta permissions that this Meta connection has not granted (business_management and catalog_management).',
    'Product catalogs need two Meta permissions',
  ])('%p is not the reconnect refusal', (message) => {
    expect(isMetaCatalogReconnectRefusal(message)).toBe(false);
  });

  it('the reconnect message is not itself read as Meta\'s raw permission error', () => {
    expect(isMissingCatalogPermission(metaCatalogReconnectMessage('https://x.example/l'))).toBe(false);
    expect(isMissingCatalogPermission(metaCatalogReconnectMessage(undefined))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// zomaConnectFailure
// ---------------------------------------------------------------------------------------------

const failure = (over: Partial<Record<keyof ZomaConnectFailure, unknown>> = {}) => ({
  platform: 'meta', title: 'Meta was not connected', message: 'You declined on Meta.', at: '2027-02-10T12:00:00.000Z', ...over,
});

describe('parseZomaConnectFailure', () => {
  it.each(['meta', 'google_ads', 'x_ads', 'linkedin_ads'])('accepts a %s failure', (platform) => {
    expect(parseZomaConnectFailure(failure({ platform }))).toEqual(failure({ platform }));
  });

  it('returns only the four fields, as a new object', () => {
    const raw = { ...failure(), extra: 'x', userId: 'u1' };
    const parsed = parseZomaConnectFailure(raw);
    expect(parsed).toEqual(failure());
    expect(parsed).not.toBe(raw);
  });

  it('an empty title or message is still a failure this module wrote', () => {
    expect(parseZomaConnectFailure(failure({ title: '', message: '' }))).toEqual(failure({ title: '', message: '' }));
  });

  it.each([
    ['nothing', undefined], ['null', null], ['a string', 'meta'], ['a number', 7], ['false', false], ['an empty object', {}],
    ['an array', [failure()]],
    ['an unknown platform', failure({ platform: 'tiktok' })],
    ['a platform in another case', failure({ platform: 'Meta' })],
    ['a platform that names an Object.prototype member', failure({ platform: 'constructor' })],
    ['a platform named __proto__', failure({ platform: '__proto__' })],
    ['a platform named toString', failure({ platform: 'toString' })],
    ['a platform that is not text', failure({ platform: ['meta'] })],
    ['no platform', failure({ platform: undefined })],
    ['a title that is not text', failure({ title: 7 })],
    ['no title', failure({ title: undefined })],
    ['a message that is not text', failure({ message: { text: 'x' } })],
    ['a null message', failure({ message: null })],
    ['no time', failure({ at: undefined })],
    ['an empty time', failure({ at: '' })],
    ['a time that is a number', failure({ at: 1800000000000 })],
  ])('refuses %s', (_what, raw) => {
    expect(parseZomaConnectFailure(raw)).toBeNull();
  });

  it('gives the same answer for the same input every time', () => {
    const raw = failure();
    expect(parseZomaConnectFailure(raw)).toEqual(parseZomaConnectFailure(raw));
    expect(raw).toEqual(failure());
  });
});

describe('zomaConnectFailureText', () => {
  it.each([
    ['meta', 'Meta'], ['google_ads', 'Google Ads'], ['x_ads', 'X Ads'], ['linkedin_ads', 'LinkedIn Ads'],
  ] as const)('%s is named %s', (platform, name) => {
    expect(zomaConnectFailureText({ platform, title: 'Not connected', message: 'You declined.', at: 'x' }))
      .toBe(`The last ${name} connect did not finish. The page told the user: "Not connected. You declined."`);
  });

  it('does not include the time', () => {
    expect(zomaConnectFailureText(failure() as ZomaConnectFailure)).not.toContain('2027');
  });
});

describe('isSpentAuthorizationCode', () => {
  const answer = (data: unknown) => ({ response: { data } });

  it.each([
    ['OAuth invalid_grant', answer({ error: 'invalid_grant' })],
    ['invalid_grant with a description', answer({ error: 'invalid_grant', error_description: 'Bad Request' })],
    ['Meta subcode 36009', answer({ error: { code: 100, type: 'OAuthException', error_subcode: 36009 } })],
    ['Meta subcode 36009 with any message', answer({ error: { error_subcode: 36009, message: 'Something else' } })],
    ['Meta\'s message with no subcode', answer({ error: { message: 'This authorization code has been used.' } })],
    ['Meta\'s message without the full stop', answer({ error: { message: 'This authorization code has been used' } })],
    ['Meta\'s message in another case, with spaces around it', answer({ error: { message: '  this authorization code HAS been used.  ' } })],
  ])('%s is a spent code', (_what, error) => {
    expect(isSpentAuthorizationCode(error)).toBe(true);
  });

  it.each([
    ['nothing', undefined], ['null', null], ['a string', 'invalid_grant'], ['a plain Error', new Error('invalid_grant')],
    ['no response', {}], ['a null response', { response: null }], ['a response with no body', { response: {} }],
    ['a text body', answer('invalid_grant')], ['a null body', answer(null)], ['an empty body', answer({})],
    ['invalid_grant in another case', answer({ error: 'INVALID_GRANT' })],
    ['invalid_request (LinkedIn\'s bad or expired code)', answer({ error: 'invalid_request' })],
    ['invalid_client', answer({ error: 'invalid_client' })],
    ['redirect_uri_mismatch', answer({ error: 'redirect_uri_mismatch' })],
    ['invalid_grant only in the description', answer({ error: 'invalid_request', error_description: 'invalid_grant' })],
    ['invalid_grant on the error itself, not the response', { error: 'invalid_grant' }],
    ['Meta\'s expired code (subcode 36007)', answer({ error: { code: 100, error_subcode: 36007, message: 'This authorization code has expired.' } })],
    ['the subcode as text', answer({ error: { error_subcode: '36009' } })],
    ['the subcode as the error code', answer({ error: { code: 36009 } })],
    ['Meta\'s message inside a longer one', answer({ error: { message: 'Error: This authorization code has been used. Try again.' } })],
    ['a message that is not text', answer({ error: { message: ['This authorization code has been used.'] } })],
    ['an empty Meta error', answer({ error: {} })],
    ['a null error', answer({ error: null })],
    ['a 500 page', { response: { status: 500, data: '<html>' } }],
  ])('%s is not', (_what, error) => {
    expect(isSpentAuthorizationCode(error)).toBe(false);
  });

  it('never throws on a value that cannot be read', () => {
    for (const odd of [0, 1, true, Symbol('x'), () => undefined, [], { response: 7 }, { response: { data: 7 } }]) {
      expect(isSpentAuthorizationCode(odd)).toBe(false);
    }
  });
});

describe('noteZomaConnectFailure and clearZomaConnectFailure', () => {
  const fakeStore = (): jest.Mocked<ZomaConnectFailureStore> => ({ record: jest.fn().mockResolvedValue(undefined), clear: jest.fn().mockResolvedValue(undefined) });
  const page = { title: 'Meta was not connected', message: 'You declined on Meta.' };

  it('records the page for the user, with the platform and the ISO time', async () => {
    const store = fakeStore();
    await noteZomaConnectFailure(store, 'u1', 'meta', page, T0);
    expect(store.record).toHaveBeenCalledTimes(1);
    expect(store.record).toHaveBeenCalledWith('u1', { platform: 'meta', title: page.title, message: page.message, at: '2027-02-10T12:00:00.000Z' });
    expect(store.clear).not.toHaveBeenCalled();
  });

  it('what it records is what parse accepts', async () => {
    const store = fakeStore();
    await noteZomaConnectFailure(store, 'u1', 'linkedin_ads', page, T0);
    const written = store.record.mock.calls[0][1];
    expect(parseZomaConnectFailure(JSON.parse(JSON.stringify(written)))).toEqual(written);
  });

  it('cuts the title and the message at 600 characters each', async () => {
    const store = fakeStore();
    await noteZomaConnectFailure(store, 'u1', 'x_ads', { title: 't'.repeat(600), message: 'm'.repeat(601) }, T0);
    const written = store.record.mock.calls[0][1];
    expect(written.title).toHaveLength(600);
    expect(written.message).toBe('m'.repeat(600));
  });

  it('uses the current time when none is given', async () => {
    const store = fakeStore();
    const before = Date.now();
    await noteZomaConnectFailure(store, 'u1', 'google_ads', page);
    const at = Date.parse(store.record.mock.calls[0][1].at);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
  });

  it('without a store it does nothing', async () => {
    await expect(noteZomaConnectFailure(undefined, 'u1', 'meta', page, T0)).resolves.toBeUndefined();
    await expect(clearZomaConnectFailure(undefined, 'u1')).resolves.toBeUndefined();
    expect(mockedLog).not.toHaveBeenCalled();
  });

  it('a store that fails to record never throws; the failure is logged against the platform', async () => {
    const store = fakeStore();
    const error = new Error('table down');
    store.record.mockRejectedValue(error);
    await expect(noteZomaConnectFailure(store, 'u1', 'google_ads', page, T0)).resolves.toBeUndefined();
    expect(mockedLog).toHaveBeenCalledWith({ userId: 'u1', step: 'google_ads_connect_failure', outcome: 'error', reason: error });
  });

  it.each([
    ['a page with no title', { message: 'm' }],
    ['a page whose message is not text', { title: 't', message: 7 }],
  ])('%s never throws and records nothing', async (_what, bad) => {
    const store = fakeStore();
    await expect(noteZomaConnectFailure(store, 'u1', 'meta', bad as any, T0)).resolves.toBeUndefined();
    expect(store.record).not.toHaveBeenCalled();
    expect(mockedLog).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', step: 'meta_connect_failure', outcome: 'error' }));
  });

  it('a time that is not a date never throws and records nothing', async () => {
    const store = fakeStore();
    await expect(noteZomaConnectFailure(store, 'u1', 'meta', page, Number.NaN)).resolves.toBeUndefined();
    expect(store.record).not.toHaveBeenCalled();
  });

  it('clear removes the failure for that user only', async () => {
    const store = fakeStore();
    await clearZomaConnectFailure(store, 'u1');
    expect(store.clear).toHaveBeenCalledTimes(1);
    expect(store.clear).toHaveBeenCalledWith('u1');
    expect(store.record).not.toHaveBeenCalled();
  });

  it('a store that fails to clear never throws; the failure is logged', async () => {
    const store = fakeStore();
    const error = new Error('table down');
    store.clear.mockRejectedValue(error);
    await expect(clearZomaConnectFailure(store, 'u1')).resolves.toBeUndefined();
    expect(mockedLog).toHaveBeenCalledWith({ userId: 'u1', step: 'connect_failure_clear', outcome: 'error', reason: error });
  });

  it('a recorded failure can be read back and is gone after clear (in-memory store)', async () => {
    const rows = new Map<string, ZomaConnectFailure>();
    const store: ZomaConnectFailureStore = {
      record: async (userId, f) => { rows.set(userId, f); },
      clear: async (userId) => { rows.delete(userId); },
    };
    await noteZomaConnectFailure(store, 'u1', 'meta', page, T0);
    await noteZomaConnectFailure(store, 'u2', 'x_ads', page, T0);
    await noteZomaConnectFailure(store, 'u1', 'google_ads', { title: 'Later', message: 'Second failure.' }, T0 + 1000);
    expect(parseZomaConnectFailure(rows.get('u1'))).toEqual({ platform: 'google_ads', title: 'Later', message: 'Second failure.', at: '2027-02-10T12:00:01.000Z' });
    await clearZomaConnectFailure(store, 'u1');
    expect(parseZomaConnectFailure(rows.get('u1'))).toBeNull();
    expect(parseZomaConnectFailure(rows.get('u2'))?.platform).toBe('x_ads');
  });

  describe('default store (mocked user table)', () => {
    it('record writes zomaLastConnectFailure on the user row', async () => {
      const f = failure() as ZomaConnectFailure;
      await defaultZomaConnectFailureStore.record('u1', f);
      expect(mockedDb.updateUser).toHaveBeenCalledWith('u1', { zomaLastConnectFailure: f });
    });

    it('clear writes null, which the user table treats as a removal', async () => {
      await defaultZomaConnectFailureStore.clear('u1');
      expect(mockedDb.updateUser).toHaveBeenCalledWith('u1', { zomaLastConnectFailure: null });
    });

    it('a user table error reaches the caller of the store, and note/clear swallow it', async () => {
      mockedDb.updateUser.mockRejectedValue(new Error('table down'));
      await expect(defaultZomaConnectFailureStore.record('u1', failure() as ZomaConnectFailure)).rejects.toThrow('table down');
      await expect(noteZomaConnectFailure(defaultZomaConnectFailureStore, 'u1', 'meta', page, T0)).resolves.toBeUndefined();
      await expect(clearZomaConnectFailure(defaultZomaConnectFailureStore, 'u1')).resolves.toBeUndefined();
    });
  });
});
