/**
 * ENG-3444 (ENG-2912.bk): contract for `metaToolkitConversionGate.ts` called directly.
 *
 * `eng2942.customConversionEvent` and `eng3348.metaConversionGateLifecycleContract` reach this
 * gate through the write path. This pins the two exports on their own, with an injected
 * lookup: which promoted objects are checked at all, each refusal, the "could not check"
 * wrapping of a failed lookup, and the pixel stats parser. No Meta call, no I/O.
 */
import { assertOptimisationEventConfigured, eventNamesFromStats, type ConversionLookup } from '../metaToolkitConversionGate';
import { MetaToolkitRefusal } from '../metaToolkitErrors';

type Conversions = Awaited<ReturnType<ConversionLookup['listCustomConversions']>>;

function lookupWith(over: { conversions?: Conversions | Error; events?: string[] | Error } = {}) {
  const listCustomConversions = jest.fn(async () => {
    if (over.conversions instanceof Error) throw over.conversions;
    return over.conversions ?? [];
  });
  const listPixelEventNames = jest.fn<Promise<string[]>, [string]>(async () => {
    if (over.events instanceof Error) throw over.events;
    return over.events ?? [];
  });
  return { listCustomConversions, listPixelEventNames };
}

const refusal = async (promoted: unknown, lookup: ConversionLookup): Promise<MetaToolkitRefusal> => {
  const error = await assertOptimisationEventConfigured(promoted, lookup).then(() => null, (e) => e);
  expect(error).toBeInstanceOf(MetaToolkitRefusal);
  return error as MetaToolkitRefusal;
};

const ACTIVE = { id: '900', name: 'Booked call', is_archived: false, pixel: { id: 'px1' } };

describe('ENG-3444 promoted objects that need no lookup pass untouched', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a non-object', 'LEAD'],
    ['an empty object', {}],
    ['a standard LEAD event', { pixel_id: 'px1', custom_event_type: 'LEAD' }],
    ['a standard PURCHASE event', { pixel_id: 'px1', custom_event_type: 'PURCHASE' }],
    ['a standard event with a stray custom_event_str', { pixel_id: 'px1', custom_event_type: 'LEAD', custom_event_str: 'Whatever' }],
    ['OTHER with no custom_event_str', { pixel_id: 'px1', custom_event_type: 'OTHER' }],
    ['OTHER with a blank custom_event_str', { pixel_id: 'px1', custom_event_type: 'OTHER', custom_event_str: '   ' }],
    ['a blank custom_conversion_id', { custom_conversion_id: '  ', custom_event_type: 'LEAD' }],
  ])('%s', async (_name, promoted) => {
    const lookup = lookupWith({ conversions: new Error('must not be called'), events: new Error('must not be called') });
    await expect(assertOptimisationEventConfigured(promoted, lookup)).resolves.toBeUndefined();
    expect(lookup.listCustomConversions).not.toHaveBeenCalled();
    expect(lookup.listPixelEventNames).not.toHaveBeenCalled();
  });
});

describe('ENG-3444 custom_conversion_id', () => {
  it('passes for an active conversion on the same pixel, with one lookup and no pixel stats read', async () => {
    const lookup = lookupWith({ conversions: [{ id: '111' }, ACTIVE] });
    await expect(assertOptimisationEventConfigured({ custom_conversion_id: '900', pixel_id: 'px1' }, lookup)).resolves.toBeUndefined();
    expect(lookup.listCustomConversions).toHaveBeenCalledTimes(1);
    expect(lookup.listPixelEventNames).not.toHaveBeenCalled();
  });

  it('passes when no pixel_id is sent, and when the conversion reports no pixel', async () => {
    await expect(assertOptimisationEventConfigured({ custom_conversion_id: '900' }, lookupWith({ conversions: [ACTIVE] }))).resolves.toBeUndefined();
    await expect(assertOptimisationEventConfigured({ custom_conversion_id: '900', pixel_id: 'px1' }, lookupWith({ conversions: [{ id: '900' }] }))).resolves.toBeUndefined();
  });

  it('matches a numeric id against a string id, in either direction, ignoring surrounding spaces', async () => {
    await expect(assertOptimisationEventConfigured({ custom_conversion_id: 900 }, lookupWith({ conversions: [ACTIVE] }))).resolves.toBeUndefined();
    await expect(assertOptimisationEventConfigured({ custom_conversion_id: ' 900 ' }, lookupWith({ conversions: [{ id: 900 as unknown as string }] }))).resolves.toBeUndefined();
  });

  it('refuses an id that is not in the account', async () => {
    const error = await refusal({ custom_conversion_id: '404' }, lookupWith({ conversions: [ACTIVE] }));
    expect(error.message).toMatch(/Custom conversion 404 is not configured in this ad account/);
    expect(error.message).toMatch(/ads_get_customconversions/);
    expect(error.message).toMatch(/Nothing was sent to Meta\./);
  });

  it('refuses when the account has no custom conversions at all', async () => {
    const error = await refusal({ custom_conversion_id: '900' }, lookupWith({ conversions: [] }));
    expect(error.message).toMatch(/Custom conversion 900 is not configured/);
  });

  it('refuses an archived conversion, naming it when it has a name', async () => {
    const named = await refusal({ custom_conversion_id: '900' }, lookupWith({ conversions: [{ ...ACTIVE, is_archived: true }] }));
    expect(named.message).toMatch(/Custom conversion 900 \("Booked call"\) is archived/);
    expect(named.message).toMatch(/Nothing was sent to Meta\./);
    const unnamed = await refusal({ custom_conversion_id: '900' }, lookupWith({ conversions: [{ id: '900', is_archived: true }] }));
    expect(unnamed.message).toMatch(/Custom conversion 900 is archived/);
  });

  it('refuses when pixel_id is not the conversion\'s own pixel, naming both', async () => {
    const error = await refusal({ custom_conversion_id: '900', pixel_id: 'px2' }, lookupWith({ conversions: [ACTIVE] }));
    expect(error.message).toMatch(/Custom conversion 900 is on pixel px1, not pixel px2/);
    expect(error.message).toMatch(/Nothing was sent to Meta\./);
  });

  it('an archived conversion on the wrong pixel is reported as archived first', async () => {
    const error = await refusal({ custom_conversion_id: '900', pixel_id: 'px2' }, lookupWith({ conversions: [{ ...ACTIVE, is_archived: true }] }));
    expect(error.message).toMatch(/is archived/);
  });

  it('wins over a custom pixel event on the same object: the event is not checked', async () => {
    const lookup = lookupWith({ conversions: [ACTIVE], events: new Error('must not be called') });
    await expect(
      assertOptimisationEventConfigured({ custom_conversion_id: '900', pixel_id: 'px1', custom_event_type: 'OTHER', custom_event_str: 'Never fired' }, lookup),
    ).resolves.toBeUndefined();
    expect(lookup.listPixelEventNames).not.toHaveBeenCalled();
  });
});

describe('ENG-3444 custom pixel event (custom_event_type OTHER + custom_event_str)', () => {
  it('passes when the pixel has reported the event, reading that pixel only', async () => {
    const lookup = lookupWith({ events: ['PageView', 'BookedDemo'] });
    await expect(assertOptimisationEventConfigured({ pixel_id: 'px1', custom_event_type: 'OTHER', custom_event_str: 'BookedDemo' }, lookup)).resolves.toBeUndefined();
    expect(lookup.listPixelEventNames).toHaveBeenCalledTimes(1);
    expect(lookup.listPixelEventNames).toHaveBeenCalledWith('px1');
    expect(lookup.listCustomConversions).not.toHaveBeenCalled();
  });

  it('accepts a lower-case "other" and trims the event name', async () => {
    const lookup = lookupWith({ events: ['BookedDemo'] });
    await expect(assertOptimisationEventConfigured({ pixel_id: ' px1 ', custom_event_type: ' other ', custom_event_str: ' BookedDemo ' }, lookup)).resolves.toBeUndefined();
    expect(lookup.listPixelEventNames).toHaveBeenCalledWith('px1');
  });

  it('refuses without a pixel_id, before any lookup', async () => {
    const lookup = lookupWith({ events: ['BookedDemo'] });
    const error = await refusal({ custom_event_type: 'OTHER', custom_event_str: 'BookedDemo' }, lookup);
    expect(error.message).toMatch(/needs the pixel_id it fires on/);
    expect(error.message).toMatch(/Nothing was sent to Meta\./);
    expect(lookup.listPixelEventNames).not.toHaveBeenCalled();
  });

  it('refuses an event the pixel has not reported, naming the pixel and the event', async () => {
    const error = await refusal({ pixel_id: 'px1', custom_event_type: 'OTHER', custom_event_str: 'BookedDemo' }, lookupWith({ events: ['PageView'] }));
    expect(error.message).toMatch(/Pixel px1 has not reported a "BookedDemo" event/);
    expect(error.message).toMatch(/Nothing was sent to Meta\./);
  });

  it('event names are matched exactly: a different case is refused', async () => {
    const error = await refusal({ pixel_id: 'px1', custom_event_type: 'OTHER', custom_event_str: 'bookeddemo' }, lookupWith({ events: ['BookedDemo'] }));
    expect(error.message).toMatch(/has not reported a "bookeddemo" event/);
  });
});

describe('ENG-3444 a failed lookup is "could not check", never a pass', () => {
  it.each([
    ['listCustomConversions throws an Error', { custom_conversion_id: '900' }, { conversions: new Error('Meta 500') }, /\(Meta 500\)/],
    ['listPixelEventNames throws an Error', { pixel_id: 'px1', custom_event_type: 'OTHER', custom_event_str: 'BookedDemo' }, { events: new Error('ETIMEDOUT') }, /\(ETIMEDOUT\)/],
  ])('%s', async (_name, promoted, over, detail) => {
    const error = await refusal(promoted, lookupWith(over));
    expect(error.message).toContain('Could not check the optimisation event with Meta right now');
    expect(error.message).toContain('Nothing was sent');
    expect(error.message).toMatch(detail);
  });

  it('a thrown non-Error value is wrapped the same way', async () => {
    const lookup: ConversionLookup = { listCustomConversions: () => Promise.reject('rate limited'), listPixelEventNames: async () => [] };
    const error = await refusal({ custom_conversion_id: '900' }, lookup);
    expect(error.message).toContain('Could not check the optimisation event with Meta right now (rate limited)');
  });

  it('a refusal thrown by the lookup itself is passed through unchanged', async () => {
    const own = new MetaToolkitRefusal('Pixel px9 is not in this ad account.');
    const error = await refusal({ pixel_id: 'px9', custom_event_type: 'OTHER', custom_event_str: 'BookedDemo' }, lookupWith({ events: own }));
    expect(error).toBe(own);
  });
});

describe('ENG-3444 eventNamesFromStats', () => {
  it('collects data[].data[].value across buckets, in first-seen order, without duplicates', () => {
    const body = {
      data: [
        { start_time: 't1', data: [{ value: 'PageView', count: 3 }, { value: 'Lead', count: 1 }] },
        { start_time: 't2', data: [{ value: 'Lead', count: 2 }, { value: 'BookedDemo', count: 1 }] },
      ],
    };
    expect(eventNamesFromStats(body)).toEqual(['PageView', 'Lead', 'BookedDemo']);
  });

  it('skips empty, missing and non-string values and non-array buckets', () => {
    const body = { data: [{ data: [{ value: '' }, { value: 7 }, { value: null }, {}, null, { value: 'Lead' }] }, { data: 'nope' }, null, 'x', {}] };
    expect(eventNamesFromStats(body)).toEqual(['Lead']);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'data'],
    ['a number', 42],
    ['an empty object', {}],
    ['data that is not an array', { data: { data: [{ value: 'Lead' }] } }],
    ['an empty data array', { data: [] }],
    ['an error body', { error: { message: 'Unsupported get request', code: 100 } }],
  ])('returns [] for %s', (_name, body) => {
    expect(eventNamesFromStats(body)).toEqual([]);
  });
});
