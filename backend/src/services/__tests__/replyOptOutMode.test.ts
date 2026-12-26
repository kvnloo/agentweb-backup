jest.mock('../settingsService', () => ({ settingsService: { getSettingConsistent: jest.fn() } }));
import { settingsService } from '../settingsService';
import { expireReplyStopModeCache, getReplyOptOutMode, getReplyStopMode, resetReplyStopModeCache } from '../replyOptOutMode';

const get = settingsService.getSettingConsistent as jest.Mock;
beforeEach(() => { get.mockReset(); resetReplyStopModeCache(); jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

describe('getReplyOptOutMode', () => {
  it('is detect when the setting was never made', async () => {
    get.mockResolvedValue(null);
    expect(await getReplyOptOutMode()).toBe('detect');
    expect(get).toHaveBeenCalledWith('reply_opt_out_mode');
  });
  it.each([['off', 'off'], ['detect', 'detect'], ['mark', 'mark'], [' Mark ', 'mark']])('%j is %s', async (settingValue, mode) => {
    get.mockResolvedValue({ settingValue });
    expect(await getReplyOptOutMode()).toBe(mode);
  });
  it.each(['marks', 'true', 'on', '', '"mark"', undefined])('%j (not a mode) is off, never mark', async (settingValue) => {
    get.mockResolvedValue({ settingValue });
    expect(await getReplyOptOutMode()).toBe('off');
  });
  it('a failed read is off', async () => {
    get.mockRejectedValue(new Error('dynamo down'));
    expect(await getReplyOptOutMode()).toBe('off');
  });
});

describe('getReplyStopMode (reply_stops_outreach_mode)', () => {
  it('is detect when never set, the value when set, off for a typo', async () => {
    get.mockResolvedValueOnce(null);
    expect(await getReplyStopMode()).toBe('detect');
    expect(get).toHaveBeenLastCalledWith('reply_stops_outreach_mode');
    for (const [stored, read] of [['off', 'off'], [' Mark ', 'mark'], ['detect', 'detect'], ['yes', 'off']]) { resetReplyStopModeCache(); get.mockResolvedValueOnce({ settingValue: stored }); expect(await getReplyStopMode()).toBe(read); }
  });

  it.each([['off', 'off'], ['detect', 'detect'], ['mark', 'unknown']])('a failed read after %s holds that value (only mark keeps stopped people out: unknown)', async (last, expected) => {
    get.mockResolvedValueOnce({ settingValue: last });
    expect(await getReplyStopMode()).toBe(last);
    expireReplyStopModeCache();
    get.mockRejectedValueOnce(new Error('down'));
    expect(await getReplyStopMode()).toBe(expected);
  });

  it('a failed read with no value ever read is detect: nobody is kept out, as before this setting', async () => {
    get.mockRejectedValueOnce(new Error('down'));
    expect(await getReplyStopMode()).toBe('detect');
  });

  it('a read that hangs is given up after 1.5 seconds, and every caller waiting meanwhile shares that one read', async () => {
    jest.useFakeTimers({ now: 0 });
    try {
      get.mockResolvedValueOnce({ settingValue: 'mark' });
      expect(await getReplyStopMode()).toBe('mark');
      expireReplyStopModeCache();
      get.mockImplementation(() => new Promise(() => undefined));
      const waiting = [getReplyStopMode(), getReplyStopMode(), getReplyStopMode()];
      await jest.advanceTimersByTimeAsync(1499);
      let settled = false;
      void Promise.all(waiting).then(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(await Promise.all(waiting)).toEqual(['unknown', 'unknown', 'unknown']);
      expect(get).toHaveBeenCalledTimes(2);
    } finally { jest.useRealTimers(); }
  });

  it('a value read is kept a minute; a failed read is answered from the last good value for ten seconds, then read again', async () => {
    jest.useFakeTimers({ now: 0 });
    try {
      get.mockResolvedValue({ settingValue: 'mark' });
      expect(await getReplyStopMode()).toBe('mark');
      get.mockResolvedValue({ settingValue: 'off' });
      jest.setSystemTime(59_999);
      expect(await getReplyStopMode()).toBe('mark');
      expect(get).toHaveBeenCalledTimes(1);
      jest.setSystemTime(60_000);
      expect(await getReplyStopMode()).toBe('off');
      expect(get).toHaveBeenCalledTimes(2);
      jest.setSystemTime(120_000);
      get.mockRejectedValueOnce(new Error('down'));
      expect(await getReplyStopMode()).toBe('off');
      jest.setSystemTime(129_999);
      expect(await getReplyStopMode()).toBe('off');
      expect(get).toHaveBeenCalledTimes(3);
      jest.setSystemTime(130_000);
      get.mockResolvedValueOnce({ settingValue: 'detect' });
      expect(await getReplyStopMode()).toBe('detect');
      expect(get).toHaveBeenCalledTimes(4);
      expect(await getReplyOptOutMode()).toBe('off'); // the other setting is not kept: read every time
      expect(get).toHaveBeenCalledTimes(5);
    } finally { jest.useRealTimers(); }
  });
});
