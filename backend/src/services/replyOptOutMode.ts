/**
 * ENG-3401: what to do with a reply that asks to unsubscribe. An app setting, not an environment variable, so an admin can change it without a deploy:
 * `PUT /api/settings/reply_opt_out_mode` with `{ "settingValue": "off" | "detect" | "mark", "description": "..." }` (admins only; a delegated session is refused).
 */
import { settingsService } from './settingsService';

export const REPLY_OPT_OUT_SETTING = 'reply_opt_out_mode';
/** `detect` reads and logs counts only; `mark` also sets the person do-not-contact. */
export type ReplyOptOutMode = 'off' | 'detect' | 'mark';

/** `detect` when the setting was never made. A value that is not one of the three, or a failed read, is `off`: neither a typo nor an outage may mark anybody. */
export async function getReplyOptOutMode(): Promise<ReplyOptOutMode> {
  try {
    const setting = await settingsService.getSettingConsistent(REPLY_OPT_OUT_SETTING);
    if (!setting) return 'detect';
    const value = String(setting.settingValue ?? '').trim().toLowerCase();
    if (value === 'off' || value === 'detect' || value === 'mark') return value;
    console.warn(`[replyOptOut] The setting ${REPLY_OPT_OUT_SETTING} is not off, detect or mark; treated as off`);
  } catch (error) {
    console.warn(`[replyOptOut] The setting ${REPLY_OPT_OUT_SETTING} could not be read; treated as off:`, (error as Error).message);
  }
  return 'off';
}
