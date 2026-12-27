import { CATCH_UP_MS, dueSlot, isValidTimeZone, latestSlotAtOrBefore, nextSlotAfter, parseTime, previousSlotBefore, wallTimeToInstant } from '../services/replyDigestSchedule';

/** The reply digest's clock: local wall time in an IANA zone, chosen weekdays, daylight saving, catch-up. */
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const at = (s: string) => Date.parse(s);
const weekdays = [1, 2, 3, 4, 5];

describe('time zone and time validation', () => {
  it('accepts IANA names as given and refuses anything else', () => {
    for (const tz of ['America/New_York', 'Asia/Kolkata', 'Asia/Calcutta', 'UTC', 'Europe/London', 'Etc/GMT+5']) expect(isValidTimeZone(tz)).toBe(true);
    for (const tz of ['Mars/Base', '', 'America/New York', '<script>', 'a'.repeat(65), 42, null, '../etc/passwd']) expect(isValidTimeZone(tz)).toBe(false);
  });
  it('reads HH:MM only', () => {
    expect(parseTime('09:00')).toBe(540);
    expect(parseTime('23:59')).toBe(1439);
    for (const t of ['24:00', '9:00', '09:60', '0900', '', null]) expect(parseTime(t)).toBeNull();
  });
});

describe('daylight saving', () => {
  it('a time inside the spring-forward gap moves forward by the gap (02:30 New York on 2026-03-08 is 03:30 EDT)', () => {
    expect(iso(wallTimeToInstant(2026, 3, 8, 150, 'America/New_York'))).toBe('2026-03-08T07:30:00.000Z');
  });
  it('a time that occurs twice in the fall-back hour uses its first occurrence (01:30 EDT on 2026-11-01)', () => {
    expect(iso(wallTimeToInstant(2026, 11, 1, 90, 'America/New_York'))).toBe('2026-11-01T05:30:00.000Z');
  });
  it('09:00 stays 09:00 local across the change: the UTC instant moves by an hour', () => {
    const clock = { weekdays: [0, 1, 2, 3, 4, 5, 6], time: '09:00', timeZone: 'America/New_York' };
    expect(iso(latestSlotAtOrBefore(at('2026-03-07T20:00:00Z'), clock))).toBe('2026-03-07T14:00:00.000Z'); // EST
    expect(iso(latestSlotAtOrBefore(at('2026-03-09T20:00:00Z'), clock))).toBe('2026-03-09T13:00:00.000Z'); // EDT
    expect(iso(previousSlotBefore(at('2026-03-09T13:00:00Z'), clock))).toBe('2026-03-08T13:00:00.000Z');
  });
  it('a time with minutes in the fall-back hour of another zone: first occurrence (01:30 BST on 2026-10-25 in London)', () => {
    expect(iso(wallTimeToInstant(2026, 10, 25, 90, 'Europe/London'))).toBe('2026-10-25T00:30:00.000Z');
  });
  it('a 30-minute daylight-saving shift (Lord Howe, 02:00 -> 02:30 on 2026-10-04): 02:15 moves forward by the gap to 02:45', () => {
    expect(iso(wallTimeToInstant(2026, 10, 4, 135, 'Australia/Lord_Howe'))).toBe('2026-10-03T15:45:00.000Z');
  });
  it('the slot on the spring-forward day itself, for a 02:30 digest in New York, is 03:30 EDT', () => {
    const clock = { weekdays: [0], time: '02:30', timeZone: 'America/New_York' };
    expect(iso(latestSlotAtOrBefore(at('2026-03-08T12:00:00Z'), clock))).toBe('2026-03-08T07:30:00.000Z');
  });
  it('a zone without daylight saving is unaffected', () => {
    expect(iso(wallTimeToInstant(2026, 3, 8, 150, 'Asia/Kolkata'))).toBe('2026-03-07T21:00:00.000Z');
  });
});

describe('slots', () => {
  const clock = { weekdays, time: '09:00', timeZone: 'Asia/Kolkata' };
  it('only chosen local weekdays: Monday 09:00 IST after a weekend', () => {
    // Sunday 2026-12-20 12:00 IST: the latest weekday slot is Friday 2026-12-18 09:00 IST.
    expect(iso(latestSlotAtOrBefore(at('2026-12-20T06:30:00Z'), clock))).toBe('2026-12-18T03:30:00.000Z');
    expect(iso(nextSlotAfter(at('2026-12-20T06:30:00Z'), clock))).toBe('2026-12-21T03:30:00.000Z');
  });
  it('the weekday is the local one, not UTC\'s', () => {
    // 09:00 Monday in Auckland is Sunday in UTC.
    const nz = { weekdays: [1], time: '09:00', timeZone: 'Pacific/Auckland' };
    expect(iso(nextSlotAfter(at('2026-12-19T00:00:00Z'), nz))).toBe('2026-12-20T20:00:00.000Z');
  });
  it('an invalid stored clock has no slots', () => {
    expect(latestSlotAtOrBefore(Date.now(), { weekdays, time: '09:00', timeZone: 'Mars/Base' })).toBeNull();
    expect(nextSlotAfter(Date.now(), { weekdays: [], time: '09:00', timeZone: 'UTC' })).toBeNull();
  });
});

describe('dueSlot (catch-up after downtime)', () => {
  const clock = { weekdays: [0, 1, 2, 3, 4, 5, 6], time: '09:00', timeZone: 'UTC' };
  it('due right after its time', () => {
    expect(iso(dueSlot(at('2026-12-21T09:02:00Z'), clock))).toBe('2026-12-21T09:00:00.000Z');
  });
  it('after downtime only the latest slot is due, never an older one', () => {
    // Down from Dec 18 to Dec 21 10:00: only Dec 21 09:00 is due.
    expect(iso(dueSlot(at('2026-12-21T10:00:00Z'), clock))).toBe('2026-12-21T09:00:00.000Z');
  });
  it('a slot older than the catch-up window is not sent late', () => {
    expect(dueSlot(at('2026-12-21T09:00:00Z') + CATCH_UP_MS + 60_000, clock)).toBeNull();
  });
  it('nothing for a slot from before the schedule was turned on or changed', () => {
    expect(dueSlot(at('2026-12-21T10:00:00Z'), clock, '2026-12-21T09:30:00Z')).toBeNull();
    expect(iso(dueSlot(at('2026-12-22T09:01:00Z'), clock, '2026-12-21T09:30:00Z'))).toBe('2026-12-22T09:00:00.000Z');
  });
});
