import { logZomaSetup, scrubReason } from '../mcp/zomaSetupLog';

describe('ENG-3373 setup-event privacy and shape contract', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  // Keep each secret below the truncation limit: truncation must not masquerade as redaction.
  it.each([
    'zoma_aB9_-token',
    'sk_live_abcdefgh1234', 'rk_test_abcdefgh1234', 'pk_live_abcdefgh1234',
    'cs_test_abcdefgh1234', 'seti_abcdefgh1234', 'pm_abcdefgh1234', 'cus_abcdefgh1234',
    `EA${'a'.repeat(24)}`,
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2lnbmF0dXJl',
  ])('redacts every occurrence of %s, including on successive calls', (secret) => {
    for (let call = 0; call < 2; call++) {
      expect(scrubReason(`before ${secret} between ${secret} after`))
        .toBe('before [redacted] between [redacted] after');
    }
  });

  it.each(['access_token', 'code', 'device_code', 'user_code', 'client_secret', 'state', 'token'])
  ('redacts encoded %s values without losing adjacent safe parameters', (key) => {
    expect(scrubReason(`https://setup.invalid/?${key.toUpperCase()}=private%2B%26%3D&safe=ok`))
      .toBe(`https://setup.invalid/?${key.toUpperCase()}=[redacted]&safe=ok`);
  });

  it.each(['&', ' ', '\n', '"', "'"])('does not consume the delimiter %j after a secret', (delimiter) => {
    expect(scrubReason(`code=private${delimiter}safe`)).toBe(`code=[redacted]${delimiter}safe`);
  });

  it('scrubs before truncating a secret that straddles the 200-character boundary', () => {
    expect(scrubReason(`${'x'.repeat(185)} token=private-value-that-crosses-the-limit`))
      .toBe(`${'x'.repeat(185)} token=[redacted]`.slice(0, 200));
    expect(scrubReason('x'.repeat(200))).toBe('x'.repeat(200));
    expect(scrubReason('x'.repeat(201))).toBe('x'.repeat(200));
  });

  it.each([[0, '0'], [false, 'false'], [42, '42'], ['safe failure', 'safe failure']])
  ('preserves a non-secret reason %j', (raw, expected) => {
    expect(scrubReason(raw)).toBe(expected);
  });

  it('logs one JSON line and returns only the sanitized timeline fields', () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-11T12:00:00.000Z'));
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = new Error('exchange\ncode=private&safe=ok');
    error.stack = 'stack with private-token';
    const input = Object.freeze({
      deviceId: 'a'.repeat(64), userId: 'u-1', step: 'meta_callback', outcome: 'failed', reason: error,
      access_token: 'unexpected-private-field',
    });
    const event = logZomaSetup(input);
    expect(event).toEqual({
      at: '2026-12-11T12:00:00.000Z', step: 'meta_callback', outcome: 'failed',
      reason: 'exchange\ncode=[redacted]&safe=ok',
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]).toHaveLength(1);
    const line = log.mock.calls[0][0] as string;
    expect(line).not.toContain('\n');
    expect(line).not.toContain('private');
    expect(line).not.toContain(input.deviceId);
    expect(JSON.parse(line)).toEqual({
      event: 'zoma_setup', ts: event.at, setup_id: expect.stringMatching(/^[0-9a-f]{12}$/),
      user_id: 'u-1', step: event.step, outcome: event.outcome, reason: event.reason,
    });
    expect(input.reason.message).toBe('exchange\ncode=private&safe=ok');
  });

  it.each([undefined, null, '', new Error('')])('omits empty reason %j and empty identifiers', (reason) => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const event = logZomaSetup({ deviceId: '', userId: '', step: 'continue', outcome: 'ok', reason });
    expect(Object.keys(event).sort()).toEqual(['at', 'outcome', 'step']);
    expect(Object.keys(JSON.parse(log.mock.calls[0][0])).sort()).toEqual(['event', 'outcome', 'step', 'ts']);
  });
});
