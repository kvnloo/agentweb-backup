/**
 * ENG-3343 (slice of ENG-2912) — contract tests for the Zoma signals/pixel/custom-conversion
 * reads and the optimisation-event preflight. Pure/mocked: no live Meta calls.
 *
 * Invariants pinned here (gaps not covered by eng2917 / eng2942 / eng2927):
 *  - every invalid read payload is refused as a MetaToolkitRefusal BEFORE any Graph request;
 *  - the optimisation-event preflight never calls Meta for standard events, refuses custom
 *    events it cannot verify, and only ever reads (no Graph write surface is reachable).
 */
import { executeSignalsRead } from '../mcp/metaToolkitSignals';
import { assertOptimisationEventConfigured, eventNamesFromStats, type ConversionLookup } from '../mcp/metaToolkitConversionGate';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';

const credentials = { accountId: '123', accessToken: 'secret' };

describe('ENG-3343 signals read input contract', () => {
  const invalid: Array<[string, string, Record<string, unknown>, RegExp]> = [
    ['unknown tool', 'ads_create_pixel', {}, /Unknown signals read tool/],
    ['unsupported argument', 'ads_get_datasets', { pixel_id: '1' }, /Unsupported signals argument: pixel_id/],
    ['limit above 100', 'ads_get_datasets', { limit: 101 }, /limit must be an integer/],
    ['limit zero', 'ads_get_customconversions', { limit: 0 }, /limit must be an integer/],
    ['fractional limit', 'ads_get_customconversions', { limit: 2.5 }, /limit must be an integer/],
    ['non-string cursor', 'ads_get_datasets', { after: 7 }, /after must be a string/],
    ['unsupported aggregation', 'ads_get_dataset_stats', { pixel_id: '1', aggregation: 'country' }, /Unsupported aggregation/],
    ['unparseable start_time', 'ads_get_dataset_stats', { pixel_id: '1', start_time: 'yesterday-ish' }, /start_time must be a unix timestamp/],
    ['inverted window', 'ads_get_dataset_stats', { pixel_id: '1', start_time: '2026-02-01', end_time: '2026-01-01' }, /start_time must be before end_time/],
    ['missing pixel_id', 'ads_get_dataset_details', {}, /pixel_id must be a numeric string/],
    ['non-numeric pixel_id', 'ads_pixel_event_read', { pixel_id: '12a' }, /pixel_id must be a numeric string/],
    ['blank pixel_id is not dropped', 'ads_get_dataset_details', { pixel_id: '  ' }, /pixel_id must be a numeric string/],
    ['account switch', 'ads_get_datasets', { account_id: 'act_999' }, /do not match the selected ad account/],
  ];
  it.each(invalid)('refuses %s without calling Meta', async (_label, name, args, message) => {
    const graph = { get: jest.fn() };
    const call = executeSignalsRead(name, args, credentials, graph as any);
    await expect(call).rejects.toBeInstanceOf(MetaToolkitRefusal);
    await expect(executeSignalsRead(name, args, credentials, graph as any)).rejects.toThrow(message);
    expect(graph.get).not.toHaveBeenCalled();
  });

  it('accepts act_-prefixed account_id matching the resolved account', async () => {
    const graph = { get: jest.fn().mockResolvedValue({ data: { data: [] } }) };
    await expect(executeSignalsRead('ads_get_datasets', { account_id: 'act_123' }, credentials, graph as any)).resolves.toEqual({ data: [] });
    expect(graph.get).toHaveBeenCalledTimes(1);
  });

  it('a local (non-upstream) error propagates instead of becoming a success:false envelope', async () => {
    const graph = { get: jest.fn().mockRejectedValue(new TypeError('boom')) };
    await expect(executeSignalsRead('ads_get_datasets', {}, credentials, graph as any)).rejects.toThrow('boom');
  });

  it('a non-transient Meta refusal is returned once as a structured envelope (no retry)', async () => {
    const graph = { get: jest.fn().mockRejectedValue({ response: { status: 400, data: { error: { message: 'Invalid parameter', code: 100 } } } }) };
    const out: any = await executeSignalsRead('ads_get_customconversions', {}, credentials, graph as any);
    expect(out).toMatchObject({ success: false, error: 'Invalid parameter', metaErrorCode: 100, code: 400 });
    expect(JSON.stringify(out)).not.toContain('secret');
    expect(graph.get).toHaveBeenCalledTimes(1);
  });
});

describe('ENG-3343 optimisation-event preflight contract', () => {
  const lookup = (over: Partial<ConversionLookup> = {}): ConversionLookup & { [k: string]: jest.Mock } => ({
    listCustomConversions: jest.fn().mockResolvedValue([]),
    listPixelEventNames: jest.fn().mockResolvedValue([]),
    ...over,
  }) as any;

  it.each([[undefined], [null], ['LEAD'], [{ pixel_id: '1', custom_event_type: 'LEAD' }], [{ pixel_id: '1', custom_event_type: 'other' }]])(
    'standard or incomplete promoted objects pass without any Meta lookup (%p)', async (promoted) => {
      const l = lookup();
      await expect(assertOptimisationEventConfigured(promoted, l)).resolves.toBeUndefined();
      expect(l.listCustomConversions).not.toHaveBeenCalled();
      expect(l.listPixelEventNames).not.toHaveBeenCalled();
    });

  it('a custom pixel event without pixel_id is refused before any lookup', async () => {
    const l = lookup();
    await expect(assertOptimisationEventConfigured({ custom_event_type: 'OTHER', custom_event_str: 'Signup' }, l)).rejects.toThrow(/needs the pixel_id/);
    expect(l.listPixelEventNames).not.toHaveBeenCalled();
  });

  it('event names match exactly (case and whitespace are not fuzzed)', async () => {
    const l = lookup({ listPixelEventNames: jest.fn().mockResolvedValue(['signup']) });
    await expect(assertOptimisationEventConfigured({ pixel_id: '9', custom_event_type: 'other', custom_event_str: 'Signup' }, l)).rejects.toThrow(/has not reported a "Signup"/);
    expect(l.listPixelEventNames).toHaveBeenCalledWith('9');
  });

  it('a numeric custom_conversion_id is compared as a string and wins over custom_event_str', async () => {
    const l = lookup({ listCustomConversions: jest.fn().mockResolvedValue([{ id: '42', pixel: { id: '9' } }]) });
    await expect(assertOptimisationEventConfigured({ custom_conversion_id: 42, pixel_id: '9', custom_event_type: 'OTHER', custom_event_str: 'Never' }, l)).resolves.toBeUndefined();
    expect(l.listPixelEventNames).not.toHaveBeenCalled();
  });

  it('a refusal raised by the lookup itself (foreign pixel) surfaces unchanged, not as "could not check"', async () => {
    const l = lookup({ listPixelEventNames: jest.fn().mockRejectedValue(new MetaToolkitRefusal('That pixel is not in the selected ad account.')) });
    await expect(assertOptimisationEventConfigured({ pixel_id: '9', custom_event_type: 'OTHER', custom_event_str: 'X' }, l)).rejects.toThrow('That pixel is not in the selected ad account.');
  });

  it('a pixel-event lookup outage refuses with a retry message (unverified is never a pass)', async () => {
    const l = lookup({ listPixelEventNames: jest.fn().mockRejectedValue(new Error('ETIMEDOUT')) });
    await expect(assertOptimisationEventConfigured({ pixel_id: '9', custom_event_type: 'OTHER', custom_event_str: 'X' }, l)).rejects.toThrow(/Could not check the optimisation event.*ETIMEDOUT.*Nothing was sent/);
  });

  it('eventNamesFromStats tolerates malformed bodies and dedupes', () => {
    expect(eventNamesFromStats(undefined)).toEqual([]);
    expect(eventNamesFromStats({ data: 'x' })).toEqual([]);
    expect(eventNamesFromStats({ data: [{ data: [{ value: 'A' }, { value: '' }, { value: 3 }, null] }, { data: [{ value: 'A' }, { value: 'B' }] }, {}] })).toEqual(['A', 'B']);
  });
});
