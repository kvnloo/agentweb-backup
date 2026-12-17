jest.mock('../settingsService', () => ({ settingsService: { getSettingConsistent: jest.fn() } }));
import { settingsService } from '../settingsService';
import { getReplyOptOutMode, getReplyStopMode, resetReplyStopModeCache } from '../replyOptOutMode';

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
  it('is detect when never set, the value when set, off for a typo, and unknown when it cannot be read', async () => {
    const get = settingsService.getSettingConsistent as jest.Mock;
    get.mockResolvedValueOnce(null);
    expect(await getReplyStopMode()).toBe('detect');
    expect(get).toHaveBeenLastCalledWith('reply_stops_outreach_mode');
    for (const [stored, read] of [['off', 'off'], [' Mark ', 'mark'], ['detect', 'detect'], ['yes', 'off']]) { resetReplyStopModeCache(); get.mockResolvedValueOnce({ settingValue: stored }); expect(await getReplyStopMode()).toBe(read); }
    resetReplyStopModeCache();
    get.mockRejectedValueOnce(new Error('down'));
    expect(await getReplyStopMode()).toBe('unknown');
  });

  it('a value read is kept a minute (one read for every send in that minute); a failed read is not kept', async () => {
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
      resetReplyStopModeCache();
      get.mockRejectedValueOnce(new Error('down'));
      expect(await getReplyStopMode()).toBe('unknown');
      expect(await getReplyStopMode()).toBe('off');
      expect(get).toHaveBeenCalledTimes(4);
      expect(await getReplyOptOutMode()).toBe('off'); // the other setting is not kept: read every time
      expect(get).toHaveBeenCalledTimes(5);
    } finally { jest.useRealTimers(); }
  });
});
