/**
 * The sequence send window: validation of untrusted input (API and tool shapes), the worker's decision for one lead (DST, invalid or missing zones,
 * all-day, single-day and endHour 24 windows), and the fail-safe for a stored window that does not validate.
 */
import {
  canonicalTimezone, defaultSendWindow, describeSendWindow, effectiveSendWindow, parseSendWindowInput, parseSendWindowToolInput,
  recipientTimezoneOf, sendWindowDecision, windowDay, type SequenceSendWindow,
} from '../dripSendWindowSetting';

const w = (over: Partial<SequenceSendWindow> = {}): SequenceSendWindow => ({ ...defaultSendWindow('America/New_York'), ...over });

describe('parseSendWindowInput (API body, untrusted)', () => {
  it('accepts a valid window, sorts and de-duplicates days, canonicalises the zone, and keeps nothing else from the input', () => {
    const r = parseSendWindowInput({ days: [5, 1, 1, 3], startHour: 8, endHour: 18, timezone: 'america/chicago', timezoneMode: 'sequence', extra: 'x', __proto__: { polluted: true } });
    expect(r).toEqual({ ok: true, value: { days: [1, 3, 5], startHour: 8, endHour: 18, timezone: 'America/Chicago', timezoneMode: 'sequence' } });
    expect(Object.keys((r as any).value)).toEqual(['days', 'startHour', 'endHour', 'timezone', 'timezoneMode']);
  });

  it.each([
    ['not an object', 'x'],
    ['an array', [1, 2]],
    ['no days', { days: [], startHour: 9, endHour: 17, timezone: 'UTC' }],
    ['too many days', { days: [0, 1, 2, 3, 4, 5, 6, 0], startHour: 9, endHour: 17, timezone: 'UTC' }],
    ['day 7', { days: [7], startHour: 9, endHour: 17, timezone: 'UTC' }],
    ['day as text (API takes numbers only)', { days: ['mon'], startHour: 9, endHour: 17, timezone: 'UTC' }],
    ['fractional hour', { days: [1], startHour: 9.5, endHour: 17, timezone: 'UTC' }],
    ['hour as text', { days: [1], startHour: '9', endHour: 17, timezone: 'UTC' }],
    ['start 24', { days: [1], startHour: 24, endHour: 24, timezone: 'UTC' }],
    ['end 25', { days: [1], startHour: 9, endHour: 25, timezone: 'UTC' }],
    ['end before start (overnight)', { days: [1], startHour: 22, endHour: 6, timezone: 'UTC' }],
    ['empty window', { days: [1], startHour: 9, endHour: 9, timezone: 'UTC' }],
    ['unknown zone', { days: [1], startHour: 9, endHour: 17, timezone: 'Mars/Olympus' }],
    ['zone with odd characters', { days: [1], startHour: 9, endHour: 17, timezone: 'UTC; DROP TABLE' }],
    ['very long zone', { days: [1], startHour: 9, endHour: 17, timezone: 'A'.repeat(500) }],
    ['bad mode', { days: [1], startHour: 9, endHour: 17, timezone: 'UTC', timezoneMode: 'lead' }],
  ])('refuses %s', (_name, raw) => {
    const r = parseSendWindowInput(raw);
    expect(r.ok).toBe(false);
  });

  it('an update without a timezone keeps the stored zone and mode', () => {
    const r = parseSendWindowInput({ days: [1], startHour: 10, endHour: 12 }, w({ timezone: 'Europe/London', timezoneMode: 'sequence' }));
    expect(r).toMatchObject({ ok: true, value: { timezone: 'Europe/London', timezoneMode: 'sequence' } });
  });

  it('endHour 24 and an all-day, all-week window are valid', () => {
    expect(parseSendWindowInput({ days: [0, 1, 2, 3, 4, 5, 6], startHour: 0, endHour: 24, timezone: 'UTC' }).ok).toBe(true);
  });
});

describe('parseSendWindowToolInput (model input)', () => {
  it('accepts day names and snake_case, and JSON text', () => {
    expect(parseSendWindowToolInput({ days: ['Mon', 'tuesday', 3], start_hour: 9, end_hour: 17, timezone: 'Europe/Berlin' }))
      .toEqual({ ok: true, value: { days: [1, 2, 3], startHour: 9, endHour: 17, timezone: 'Europe/Berlin', timezoneMode: 'recipient' } });
    expect(parseSendWindowToolInput('{"days":[1],"start_hour":9,"end_hour":10}')).toMatchObject({ ok: true, value: { timezone: 'America/New_York' } });
  });
  it('names the field in its error', () => {
    expect(parseSendWindowToolInput({ days: ['someday'], start_hour: 9, end_hour: 17 })).toEqual({ ok: false, error: expect.stringContaining('send_window.days') });
  });
  it('does not read inherited keys', () => {
    const proto = { days: [1], start_hour: 9, end_hour: 17 };
    expect(parseSendWindowToolInput(Object.create(proto)).ok).toBe(false);
  });
});

describe('effectiveSendWindow (what the worker applies)', () => {
  it('absent → no window (older sequences unchanged)', () => {
    expect(effectiveSendWindow(undefined)).toEqual({ window: null, corrupt: false });
    expect(effectiveSendWindow(null)).toEqual({ window: null, corrupt: false });
  });
  it('a stored window that does not validate never fails open: the default window, in its zone when valid', () => {
    expect(effectiveSendWindow({ days: [], startHour: 30, timezone: 'Asia/Tokyo' })).toEqual({ window: defaultSendWindow('Asia/Tokyo'), corrupt: true });
    expect(effectiveSendWindow({ days: [1], startHour: 9, endHour: 17, timezone: 'Nope/Nope' })).toEqual({ window: defaultSendWindow(), corrupt: true });
    expect(effectiveSendWindow('garbage').window).toEqual(defaultSendWindow());
  });
});

describe('recipientTimezoneOf', () => {
  it('reads the lead field or a custom field, and ignores invalid zones', () => {
    expect(recipientTimezoneOf({ timezone: 'Europe/Paris' })).toBe('Europe/Paris');
    expect(recipientTimezoneOf({ customFields: { time_zone: 'europe/madrid' } })).toBe('Europe/Madrid');
    expect(recipientTimezoneOf({ customFields: { timeZone: 'Asia/Kolkata' } })).toBe('Asia/Kolkata'); // kept as given, never renamed to Asia/Calcutta
    expect(recipientTimezoneOf({ timezone: 'Not/AZone', customFields: { timezone: 'Europe/Rome' } })).toBe('Europe/Rome');
    expect(recipientTimezoneOf({ timezone: 'EST5EDT; rm -rf' })).toBeNull();
    expect(recipientTimezoneOf(null)).toBeNull();
  });
});

describe('sendWindowDecision', () => {
  const at = (iso: string) => new Date(iso);

  it('inside the window → inside, nextAt = at', () => {
    const d = sendWindowDecision(w(), {}, at('2026-12-21T15:00:00Z')); // Mon 10:00 New York
    expect(d).toEqual({ inside: true, nextAt: at('2026-12-21T15:00:00Z'), timezone: 'America/New_York' });
  });

  it('before opening → today 9:00 local; after closing on Friday → Monday 9:00', () => {
    expect(sendWindowDecision(w(), {}, at('2026-12-21T12:00:00Z')).nextAt.toISOString()).toBe('2026-12-21T14:00:00.000Z');
    expect(sendWindowDecision(w(), {}, at('2026-12-25T23:00:00Z')).nextAt.toISOString()).toBe('2026-12-28T14:00:00.000Z');
  });

  it("uses the lead's own zone in recipient mode, and the sequence zone in sequence mode", () => {
    const lead = { timezone: 'Europe/London' };
    const t = at('2026-12-21T10:00:00Z'); // 10:00 London, 05:00 New York
    expect(sendWindowDecision(w(), lead, t)).toMatchObject({ inside: true, timezone: 'Europe/London' });
    expect(sendWindowDecision(w({ timezoneMode: 'sequence' }), lead, t)).toMatchObject({ inside: false, timezone: 'America/New_York' });
  });

  it('a missing or invalid lead zone falls back to the sequence zone', () => {
    expect(sendWindowDecision(w(), { timezone: 'Bogus/Zone' }, at('2026-12-21T10:00:00Z'))).toMatchObject({ inside: false, timezone: 'America/New_York' });
  });

  it('DST spring forward (New York, 2027-03-14): a window opening at 2:00 (does not exist) resolves to 3:00 EDT', () => {
    const d = sendWindowDecision(w({ days: [0], startHour: 2, endHour: 6 }), {}, at('2027-03-14T05:00:00Z')); // 00:00 EST
    expect(d.nextAt.toISOString()).toBe('2027-03-14T07:00:00.000Z'); // 03:00 EDT
  });

  it('DST fall back (New York, 2027-11-07): 9:00 is read on the new offset (EST)', () => {
    const d = sendWindowDecision(w({ days: [0] }), {}, at('2027-11-07T05:00:00Z')); // 01:00 EDT
    expect(d.nextAt.toISOString()).toBe('2027-11-07T14:00:00.000Z'); // 09:00 EST
  });

  it('all day every day → always inside', () => {
    const all = w({ days: [0, 1, 2, 3, 4, 5, 6], startHour: 0, endHour: 24 });
    for (const iso of ['2026-12-20T00:00:00Z', '2026-12-24T04:59:59Z', '2027-03-14T07:30:00Z']) expect(sendWindowDecision(all, {}, at(iso)).inside).toBe(true);
  });

  it('single day (Wednesday): Thursday waits for next Wednesday', () => {
    expect(sendWindowDecision(w({ days: [3] }), {}, at('2026-12-24T15:00:00Z')).nextAt.toISOString()).toBe('2026-12-30T14:00:00.000Z');
  });

  it('endHour 24: 23:30 is inside, 00:10 the next day waits until 20:00', () => {
    const late = w({ days: [0, 1, 2, 3, 4, 5, 6], startHour: 20, endHour: 24, timezone: 'UTC' });
    expect(sendWindowDecision(late, {}, at('2026-12-21T23:30:00Z')).inside).toBe(true);
    expect(sendWindowDecision(late, {}, at('2026-12-22T00:10:00Z')).nextAt.toISOString()).toBe('2026-12-22T20:00:00.000Z');
  });
});

describe('describeSendWindow / canonicalTimezone', () => {
  it('reads plainly', () => {
    expect(describeSendWindow(w())).toBe("Mon–Fri, 09:00–17:00, in each lead's own time zone (America/New_York when unknown).");
    expect(describeSendWindow(w({ days: [1, 3], timezoneMode: 'sequence', timezone: 'UTC' }))).toBe('Mon, Wed, 09:00–17:00, UTC time.');
    expect(describeSendWindow(null)).toMatch(/No send window/);
  });
  it('canonicalTimezone refuses non-strings', () => {
    expect(canonicalTimezone(42)).toBeNull();
    expect(canonicalTimezone({ toString: () => 'UTC' })).toBeNull();
  });
});

describe('a lead zone must name a place (abbreviations count as unknown)', () => {
  const ny: any = { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 17, timezone: 'America/New_York', timezoneMode: 'recipient' };
  it.each(['CST', 'EST', 'IST', 'PST', 'GMT', 'UTC', 'EST5EDT', 'Etc/GMT+5', 'Etc/UTC', '+05:30', 'cst'])('%s in customFields.time_zone → the sequence zone', (abbr) => {
    expect(recipientTimezoneOf({ customFields: { time_zone: abbr } })).toBeNull();
    expect(sendWindowDecision(ny, { customFields: { time_zone: abbr } }, new Date('2026-12-21T15:00:00Z')).timezone).toBe('America/New_York');
  });
  it('place names are accepted (also old ones such as US/Eastern), and keep their spelling', () => {
    expect(recipientTimezoneOf({ customFields: { time_zone: 'Asia/Shanghai' } })).toBe('Asia/Shanghai');
    expect(recipientTimezoneOf({ timezone: 'US/Eastern' })).toBe('US/Eastern');
    expect(recipientTimezoneOf({ timezone: 'europe/kyiv' })).toMatch(/^europe\/kyiv$/i); // Intl's listed spelling if it lists it, else as given
  });
  it('the sequence\'s own zone may still be UTC', () => {
    expect(canonicalTimezone('UTC')).toBe('UTC');
    expect(canonicalTimezone('Asia/Kolkata')).toBe('Asia/Kolkata');
  });
});

describe('windowDay (the queue of a mailbox never reaches past the close of the current window day)', () => {
  const ny: any = { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 17, timezone: 'America/New_York', timezoneMode: 'sequence' };
  const at = (iso: string) => new Date(iso);
  const iso = (d: { opensAt: Date; closesAt: Date }) => [d.opensAt.toISOString(), d.closesAt.toISOString()];
  it('inside the window: from now to today\'s close', () => {
    expect(iso(windowDay(ny, null, at('2026-12-21T15:00:00Z')))).toEqual(['2026-12-21T15:00:00.000Z', '2026-12-21T22:00:00.000Z']);
  });
  it('outside the window: the next window day, whole (Friday evening → Monday)', () => {
    expect(iso(windowDay(ny, null, at('2026-12-25T23:00:00Z')))).toEqual(['2026-12-28T14:00:00.000Z', '2026-12-28T22:00:00.000Z']);
  });
  it('an end hour of 24 closes at the next midnight', () => {
    const late: any = { ...ny, days: [0, 1, 2, 3, 4, 5, 6], startHour: 20, endHour: 24 };
    expect(iso(windowDay(late, null, at('2026-12-22T02:00:00Z')))).toEqual(['2026-12-22T02:00:00.000Z', '2026-12-22T05:00:00.000Z']);
  });
  it("the recipient's zone: a London lead's day closes at 17:00 London", () => {
    const rec: any = { ...ny, timezoneMode: 'recipient' };
    expect(iso(windowDay(rec, { timezone: 'Europe/London' }, at('2026-12-21T10:00:00Z')))).toEqual(['2026-12-21T10:00:00.000Z', '2026-12-21T17:00:00.000Z']);
  });
  it('DST spring forward (Sunday 2:00-6:00 New York on 2027-03-14) opens at 3:00 and still closes at 6:00', () => {
    const sun: any = { ...ny, days: [0], startHour: 2, endHour: 6 };
    expect(iso(windowDay(sun, null, at('2027-03-14T05:00:00Z')))).toEqual(['2027-03-14T07:00:00.000Z', '2027-03-14T10:00:00.000Z']);
  });
});

describe('zones kept as given still compute on one name', () => {
  const rec: any = { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 17, timezone: 'America/New_York', timezoneMode: 'recipient' };
  it('every spelling of a lead zone is read on Intl\'s one name (the formatter caches stay small), with the same answer', () => {
    const at = new Date('2026-12-21T05:00:00Z'); // 10:30 in India
    const names = ['Asia/Kolkata', 'asia/kolkata', 'ASIA/KOLKATA', 'Asia/Calcutta'].map((z) => sendWindowDecision(rec, { timezone: z }, at));
    const intl = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata' }).resolvedOptions().timeZone;
    expect(new Set(names.map((d) => d.timezone))).toEqual(new Set([intl]));
    expect(names.every((d) => d.inside)).toBe(true);
  });
});

describe('partial windows on update', () => {
  const stored: SequenceSendWindow = { days: [1, 2, 3], startHour: 8, endHour: 12, timezone: 'Asia/Kolkata', timezoneMode: 'sequence' };
  it('fields left out keep the stored values', () => {
    expect(parseSendWindowInput({ endHour: 18 }, stored)).toEqual({ ok: true, value: { ...stored, endHour: 18 } });
    expect(parseSendWindowToolInput({ days: ['fri'] }, stored)).toEqual({ ok: true, value: { ...stored, days: [5] } });
  });
  it('a merge that breaks a rule is refused (start moved past the stored end)', () => {
    const r = parseSendWindowInput({ startHour: 13 }, stored);
    expect(r.ok).toBe(false);
  });
  it('a stored window that does not validate is not merged into a new one', () => {
    expect(parseSendWindowInput({ startHour: 8 }, { days: [], startHour: 9, endHour: 17, timezone: 'Nope/Nope', timezoneMode: 'x' } as any).ok).toBe(false);
  });
  it('without a stored window a partial is refused, as before', () => {
    expect(parseSendWindowInput({ startHour: 8 }).ok).toBe(false);
  });
});
