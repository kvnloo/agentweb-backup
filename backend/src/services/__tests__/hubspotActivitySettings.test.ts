/**
 * HubSpot activity sync: the admin's input is checked before it is stored, a broken row reads as OFF, the kill switch fails closed, and the
 * store admits an event once and leases it to one instance (the DynamoDB conditions, through a stand-in client).
 */
const mockGetSetting = jest.fn();
const mockSetSetting = jest.fn();
jest.mock('../settingsService', () => ({ settingsService: { getSettingConsistent: (...a: unknown[]) => mockGetSetting(...a), setSetting: (...a: unknown[]) => mockSetSetting(...a) } }));

import {
  clearActivitySettingsCache, getActivitySyncConfig, isKillSwitchOn, parseMapping, parseStoredConfig, recordActivityOutcome, renderTemplate, templateProblems, DEFAULT_MAPPING, DEFAULT_TIME_ZONE, defaultConfig,
} from '../hubspotActivitySettings';
import { claimActivity, enqueueActivity, eventIdOf, lockPerson, setActivityStoreClient } from '../hubspotActivityStore';

beforeEach(() => {
  mockGetSetting.mockReset(); mockSetSetting.mockReset().mockResolvedValue({});
  clearActivitySettingsCache();
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); setActivityStoreClient(null); });

describe('mapping input (untrusted)', () => {
  it('accepts Keensight\'s defaults', () => expect(parseMapping(DEFAULT_MAPPING)).toEqual(DEFAULT_MAPPING));

  it.each<[string, unknown, RegExp]>([
    ['not an array', { property: 'x' }, /must be an array/],
    ['too many', Array.from({ length: 6 }, (_, i) => ({ property: `p${i}`, valueTemplate: 'x' })), /more than 5/],
    ['a label, not an internal name', [{ property: 'Lead Source', valueTemplate: 'x' }], /internal name/],
    ['our own property', [{ property: 'hs_lead_status', valueTemplate: 'CONNECTED' }], /cannot be mapped/],
    ['identity', [{ property: 'email', valueTemplate: 'x@y.com' }], /cannot be mapped/],
    ['twice', [{ property: 'a', valueTemplate: 'x' }, { property: 'a', valueTemplate: 'y' }], /listed twice/],
    ['unknown token', [{ property: 'a', valueTemplate: 'AgentWeb {Day}' }], /unknown token \{Day\}/],
    ['unbalanced brace', [{ property: 'a', valueTemplate: 'AgentWeb {Month' }], /unmatched/],
    ['control characters', [{ property: 'a', valueTemplate: 'a\u0000b' }], /control/],
    ['too long', [{ property: 'a', valueTemplate: 'x'.repeat(201) }], /longer than 200/],
    ['bad mode', [{ property: 'a', valueTemplate: 'x', mode: 'merge' }], /mode/],
  ])('refuses %s', (_n, input, err) => expect(() => parseMapping(input)).toThrow(err));

  it('templates: closed token set; month read in the configured zone', () => {
    expect(templateProblems('AgentWeb Email {Month} {YYYY}')).toEqual([]);
    expect(renderTemplate('AgentWeb Email {Month} {YYYY}', new Date('2027-01-15T10:00:00Z'), 'UTC')).toBe('AgentWeb Email January 2027');
    expect(renderTemplate('{MonthShort}-{MM}-{YYYY}', new Date('2027-01-01T03:00:00Z'), 'America/New_York')).toBe('Dec-12-2026');
    // An unusable zone falls back to the default, America/Los_Angeles (03:00 UTC on Jan 1 is still Dec 31 there).
    expect(renderTemplate('{Month} {YYYY}', new Date('2027-01-01T03:00:00Z'), 'Not/AZone')).toBe('December 2026');
  });

  it('the default zone is America/Los_Angeles: the year boundary falls at local midnight', () => {
    expect(DEFAULT_TIME_ZONE).toBe('America/Los_Angeles');
    expect(defaultConfig().timeZone).toBe('America/Los_Angeles');
    expect(parseStoredConfig(JSON.stringify({ v: 1, enabled: true, mapping: [] })).timeZone).toBe('America/Los_Angeles');
    expect(renderTemplate('AgentWeb Email {Month} {YYYY}', new Date('2026-12-31T23:30:00-08:00'), DEFAULT_TIME_ZONE)).toBe('AgentWeb Email December 2026');
    expect(renderTemplate('AgentWeb Email {Month} {YYYY}', new Date('2027-01-01T00:30:00-08:00'), DEFAULT_TIME_ZONE)).toBe('AgentWeb Email January 2027');
  });

  it('mapping mode: fill only when empty by default; overwrite only when asked; anything else refused', () => {
    expect(parseMapping([{ property: 'a', valueTemplate: 'x' }])[0].mode).toBe('if_empty');
    expect(parseMapping([{ property: 'a', valueTemplate: 'x', mode: 'overwrite' }])[0].mode).toBe('overwrite');
    expect(() => parseMapping([{ property: 'a', valueTemplate: 'x', mode: 'always' }])).toThrow(/if_empty" or "overwrite/);
    expect(DEFAULT_MAPPING.every((m) => m.mode === 'if_empty')).toBe(true);
  });
});

describe('stored config', () => {
  it('absent, unparseable, an unknown version or a bad mapping reads as OFF', () => {
    for (const raw of [undefined, '', '{', '{"v":2,"enabled":true}', JSON.stringify({ v: 1, enabled: true, mapping: [{ property: 'email', valueTemplate: 'x' }] })]) {
      expect(parseStoredConfig(raw as any).enabled).toBe(false);
    }
  });

  it('enabled only when stored exactly true', () => {
    expect(parseStoredConfig(JSON.stringify({ v: 1, enabled: 'yes', mapping: [] })).enabled).toBe(false);
    expect(parseStoredConfig(JSON.stringify({ v: 1, enabled: true, mapping: [], hubspotAccountId: '244540068', timeZone: 'America/New_York' })))
      .toMatchObject({ enabled: true, hubspotAccountId: '244540068', timeZone: 'America/New_York', logTimeline: true });
  });

  it('reads the row of the scope, cached', async () => {
    mockGetSetting.mockResolvedValue({ settingValue: JSON.stringify({ v: 1, enabled: true, mapping: DEFAULT_MAPPING }) });
    expect((await getActivitySyncConfig('org:o1')).enabled).toBe(true);
    await getActivitySyncConfig('org:o1');
    expect(mockGetSetting).toHaveBeenCalledTimes(1);
    expect(mockGetSetting).toHaveBeenCalledWith('hubspot_activity_sync:org:o1');
  });
});

describe('kill switch', () => {
  it('on only when the row says on', async () => {
    mockGetSetting.mockResolvedValue({ settingValue: 'on' });
    expect(await isKillSwitchOn({ fresh: true })).toBe(true);
    mockGetSetting.mockResolvedValue(null);
    expect(await isKillSwitchOn({ fresh: true })).toBe(false);
  });
  it('unreadable = on (fail closed)', async () => {
    mockGetSetting.mockRejectedValue(new Error('throttled'));
    expect(await isKillSwitchOn({ fresh: true })).toBe(true);
  });
});

describe('status', () => {
  it('a not-found contact is neither a success nor a failure; a failure keeps its code', async () => {
    mockGetSetting.mockResolvedValue(null);
    await recordActivityOutcome('user:u1', 'contact_not_found');
    expect(JSON.parse(mockSetSetting.mock.calls[0][1])).toEqual({ lastEventAt: expect.any(String), lastOutcome: 'contact_not_found', counts: { contact_not_found: 1 } });
    mockGetSetting.mockResolvedValue({ settingValue: mockSetSetting.mock.calls[0][1] });
    await recordActivityOutcome('user:u1', 'scope_missing');
    expect(JSON.parse(mockSetSetting.mock.calls[1][1])).toMatchObject({ lastFailureCode: 'scope_missing', counts: { contact_not_found: 1, scope_missing: 1 } });
  });
  it('skipped_existing: mapped properties left alone because they held another value are counted, per property', async () => {
    mockGetSetting.mockResolvedValue({ settingValue: JSON.stringify({ counts: { done: 1, skipped_existing: 2 } }) });
    await recordActivityOutcome('user:u1', 'done', { skippedExisting: 2 });
    expect(JSON.parse(mockSetSetting.mock.calls[0][1]).counts).toEqual({ done: 2, skipped_existing: 4 });
  });
  it('never throws', async () => {
    mockGetSetting.mockRejectedValue(new Error('down'));
    await expect(recordActivityOutcome('user:u1', 'done')).resolves.toBeUndefined();
  });
});

describe('store conditions', () => {
  const conditionalCancel = Object.assign(new Error('Transaction cancelled'), { code: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }] });
  const ccf = Object.assign(new Error('The conditional request failed'), { code: 'ConditionalCheckFailedException' });
  const payload = { kind: 'sent' as const, userId: 'u1', scope: 'user:u1', address: 'pat@clinic.com', at: '2027-01-15T10:00:00.000Z', text: 'x'.repeat(20_000) };

  it('the ledger and the work item are written together, conditionally; the same event again is a duplicate', async () => {
    const transactWrite = jest.fn().mockReturnValueOnce({ promise: async () => ({}) }).mockReturnValueOnce({ promise: async () => { throw conditionalCancel; } });
    setActivityStoreClient({ transactWrite } as any);
    expect(await enqueueActivity('k', payload)).toEqual({ admitted: true, id: eventIdOf('k') });
    expect(await enqueueActivity('k', payload)).toEqual({ admitted: false, id: eventIdOf('k') });
    const items = transactWrite.mock.calls[0][0].TransactItems;
    expect(items.map((i: any) => i.Put.ConditionExpression)).toEqual(['attribute_not_exists(pk)', 'attribute_not_exists(pk)']);
    expect(items[1].Put.Item.text).toHaveLength(8000); // capped
    expect(JSON.stringify(items[0].Put.Item)).not.toContain('pat@clinic.com'); // the ledger key shows no address
    for (const i of items) for (const k of ['listId', 'ownerId', 'kind', 'createdAt', 'active', 'leaseUntil']) expect(i.Put.Item).not.toHaveProperty(k);
  });

  it('any other storage failure is thrown', async () => {
    setActivityStoreClient({ transactWrite: () => ({ promise: async () => { throw Object.assign(new Error('x'), { code: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ThrottlingError' }] }); } }) } as any);
    await expect(enqueueActivity('k', payload)).rejects.toThrow();
  });

  it('a lease held by another instance is not taken', async () => {
    setActivityStoreClient({ update: () => ({ promise: async () => { throw ccf; } }) } as any);
    expect(await claimActivity('id', 1000)).toBeNull();
  });

  it('a person locked by another instance is not locked again; release only removes our own lock', async () => {
    const del = jest.fn(() => ({ promise: async () => ({}) }));
    setActivityStoreClient({ put: jest.fn().mockReturnValueOnce({ promise: async () => ({}) }).mockReturnValueOnce({ promise: async () => { throw ccf; } }), delete: del } as any);
    const release = await lockPerson('user:u1', 'pat@clinic.com', 90_000);
    expect(release).toBeInstanceOf(Function);
    expect(await lockPerson('user:u1', 'pat@clinic.com', 90_000)).toBeNull();
    await release!();
    expect((del.mock.calls[0] as any[])[0]).toMatchObject({ ConditionExpression: '#t = :t' });
  });
});
