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
/** A failed read is answered from the last good value for this long before it is tried again (one shared read at a time, so an outage costs one wait). */
const STOP_MODE_FAILED_MS = 10_000;
const STOP_MODE_READ_TIMEOUT_MS = 1500;
let stopMode: { mode: ReplyOptOutMode | 'unknown'; until: number } | null = null;
let lastGoodStopMode: ReplyOptOutMode | null = null;
let stopModeRead: Promise<ReplyOptOutMode | 'unknown'> | null = null;

async function readStopModeOnce(): Promise<ReplyOptOutMode | 'unknown'> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      readMode(REPLY_STOP_SETTING),
      new Promise<'unknown'>((resolve) => { timer = setTimeout(() => { console.warn(`[replyOptOut] The setting ${REPLY_STOP_SETTING} took too long to read`); resolve('unknown'); }, STOP_MODE_READ_TIMEOUT_MS); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Whether replies stop automated outreach. Read before every step and every agent send, so a value read is kept a minute (a change takes up to a minute), one
 * read at a time, at most 1.5 seconds. When it cannot be read the last good value holds: `unknown` (a send to somebody already stopped is still refused, nobody
 * new is stopped) only when that was `mark`; otherwise that value, or `detect` when none was ever read, which stops nobody (as production did before this setting).
 */
export async function getReplyStopMode(): Promise<ReplyOptOutMode | 'unknown'> {
  if (stopMode && stopMode.until > Date.now()) return stopMode.mode;
  stopModeRead ??= readStopModeOnce().then((read) => {
    if (read !== 'unknown') {
      lastGoodStopMode = read;
      stopMode = { mode: read, until: Date.now() + STOP_MODE_CACHE_MS };
      return read;
    }
    const mode = lastGoodStopMode === 'mark' ? 'unknown' : (lastGoodStopMode ?? 'detect');
    stopMode = { mode, until: Date.now() + STOP_MODE_FAILED_MS };
    return mode;
  }).finally(() => { stopModeRead = null; });
  return stopModeRead;
}

/** Tests only: forget the kept value and the last good one. */
export function resetReplyStopModeCache(): void { stopMode = null; lastGoodStopMode = null; stopModeRead = null; }
/** Tests only: let the kept value expire (the last good one stays), as a minute passing would. */
export function expireReplyStopModeCache(): void { stopMode = null; }
