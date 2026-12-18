jest.mock('../settingsService', () => ({ settingsService: { getSettingConsistent: jest.fn() } }));
import { settingsService } from '../settingsService';
import { getReplyOptOutMode } from '../replyOptOutMode';

const get = settingsService.getSettingConsistent as jest.Mock;
beforeEach(() => { get.mockReset(); jest.spyOn(console, 'warn').mockImplementation(() => {}); });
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
