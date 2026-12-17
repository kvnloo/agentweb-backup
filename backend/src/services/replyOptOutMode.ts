/**
 * ENG-3401: what to do with a reply that asks to unsubscribe. An app setting, not an environment variable, so an admin can change it without a deploy:
 * `PUT /api/settings/reply_opt_out_mode` with `{ "settingValue": "off" | "detect" | "mark", "description": "..." }` (admins only; a delegated session is refused).
 */
import { settingsService } from './settingsService';

export const REPLY_OPT_OUT_SETTING = 'reply_opt_out_mode';
/** The same three values, set the same way: whether a reply to our outreach stops automated outreach to that person (services/outreachStop). */
export const REPLY_STOP_SETTING = 'reply_stops_outreach_mode';
/** `detect` reads and logs counts only; `mark` also sets the person do-not-contact. */
export type ReplyOptOutMode = 'off' | 'detect' | 'mark';

async function readMode(name: string): Promise<ReplyOptOutMode | 'unknown'> {
  try {
    const setting = await settingsService.getSettingConsistent(name);
    if (!setting) return 'detect';
    const value = String(setting.settingValue ?? '').trim().toLowerCase();
    if (value === 'off' || value === 'detect' || value === 'mark') return value;
    console.warn(`[replyOptOut] The setting ${name} is not off, detect or mark; treated as off`);
    return 'off';
  } catch (error) {
    console.warn(`[replyOptOut] The setting ${name} could not be read:`, (error as Error).message);
    return 'unknown';
  }
}

/** `detect` when the setting was never made. A value that is not one of the three, or a failed read, is `off`: neither a typo nor an outage may mark anybody. */
export async function getReplyOptOutMode(): Promise<ReplyOptOutMode> {
  const mode = await readMode(REPLY_OPT_OUT_SETTING);
  return mode === 'unknown' ? 'off' : mode;
}

const STOP_MODE_CACHE_MS = 60_000;
let stopMode: { mode: ReplyOptOutMode; until: number } | null = null;

/**
 * As above, but a failed read is `unknown`: it marks nobody, and a send to somebody who is already marked is still refused. Read before every step and every agent send,
 * so a value read is kept a minute (a change takes up to a minute to apply); a failed read is not kept.
 */
export async function getReplyStopMode(): Promise<ReplyOptOutMode | 'unknown'> {
  if (stopMode && stopMode.until > Date.now()) return stopMode.mode;
  const mode = await readMode(REPLY_STOP_SETTING);
  stopMode = mode === 'unknown' ? null : { mode, until: Date.now() + STOP_MODE_CACHE_MS };
  return mode;
}

/** Tests only: forget the kept value. */
export function resetReplyStopModeCache(): void { stopMode = null; }
