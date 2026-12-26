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

// ─── ENG-3401 CAN: mark for chosen scopes only (a temporary fitting) ─────
//
// TEMPORARY (brain: task-temporary-measures-to-replace): remove `reply_stops_outreach_mark_scopes` and everything below once the global setting is mark.
// While `reply_stops_outreach_mode` is off or detect, the stop rule runs as mark for the scopes listed here (an organisation `org:<orgId>`, or a user with
// none `user:<userId>`, the scopes the stop rows use), so each later part can be tried on production on AgentWeb's own organisation first. Set like the mode:
// `PUT /api/settings/reply_stops_outreach_mark_scopes` with `{ "settingValue": "org:<id>, user:<id>" }` (or a JSON array of the same strings). Unset or
// empty: nobody is listed, and every reader answers exactly as the global setting does.

export const REPLY_STOP_MARK_SCOPES_SETTING = 'reply_stops_outreach_mark_scopes';
const SCOPE_ENTRY = /^(?:org|user):[^\s,"'\[\]]{1,200}$/;
type ScopeRead = { ok: true; listed: Set<string> } | { ok: false };
let markScopes: { listed: Set<string>; failed: boolean; until: number } | null = null;
let lastGoodMarkScopes: Set<string> | null = null;
let markScopesRead: Promise<{ listed: Set<string>; failed: boolean }> | null = null;

/** The listed scopes from the stored value: a JSON array of strings, or strings separated by commas or blanks. Entries that are not `org:<id>`/`user:<id>` are left out. */
function parseScopes(value: unknown): Set<string> {
  const raw = String(value ?? '').trim();
  if (!raw) return new Set();
  let entries: unknown[];
  try {
    const parsed = raw.startsWith('[') ? JSON.parse(raw) : null;
    entries = Array.isArray(parsed) ? parsed : raw.split(/[\s,]+/);
  } catch {
    entries = raw.split(/[\s,]+/);
  }
  const out = new Set<string>();
  let dropped = 0;
  for (const e of entries) { const t = typeof e === 'string' ? e.trim() : ''; if (SCOPE_ENTRY.test(t)) out.add(t); else if (t || typeof e !== 'string') dropped++; }
  if (dropped) console.warn(`[replyOptOut] The setting ${REPLY_STOP_MARK_SCOPES_SETTING} has ${dropped} entr${dropped === 1 ? 'y' : 'ies'} that are not org:<id> or user:<id>; left out`);
  return out;
}

async function readMarkScopesOnce(): Promise<ScopeRead> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      settingsService.getSettingConsistent(REPLY_STOP_MARK_SCOPES_SETTING).then((setting): ScopeRead => ({ ok: true, listed: parseScopes(setting?.settingValue) })),
      new Promise<ScopeRead>((resolve) => { timer = setTimeout(() => { console.warn(`[replyOptOut] The setting ${REPLY_STOP_MARK_SCOPES_SETTING} took too long to read`); resolve({ ok: false }); }, STOP_MODE_READ_TIMEOUT_MS); }),
    ]);
  } catch (error) {
    console.warn(`[replyOptOut] The setting ${REPLY_STOP_MARK_SCOPES_SETTING} could not be read:`, (error as Error).message);
    return { ok: false };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The listed scopes, kept a minute like the mode (one read at a time, at most 1.5 seconds). A failed read answers the last good list with `failed` set, for 10
 * seconds, then reads again; with no good read yet, nobody is listed.
 */
async function getMarkScopes(): Promise<{ listed: Set<string>; failed: boolean }> {
  if (markScopes && markScopes.until > Date.now()) return markScopes;
  markScopesRead ??= readMarkScopesOnce().then((read) => {
    if (read.ok) {
      lastGoodMarkScopes = read.listed;
      markScopes = { listed: read.listed, failed: false, until: Date.now() + STOP_MODE_CACHE_MS };
    } else {
      markScopes = { listed: lastGoodMarkScopes ?? new Set(), failed: true, until: Date.now() + STOP_MODE_FAILED_MS };
    }
    return markScopes;
  }).finally(() => { markScopesRead = null; });
  return markScopesRead;
}

/** Whether any scope is listed (or was, at the last good read): when not, no reader needs to work out whose scopes it is judging. */
export async function markScopesListed(): Promise<boolean> {
  return (await getMarkScopes()).listed.size > 0;
}

/**
 * The stop mode for somebody judged in these scopes. The global mode when it is mark or unknown (the list is then ignored); otherwise mark when one of the
 * scopes is listed, else the global mode. A list that cannot be read never lists a scope: a scope listed at the last good read is then `unknown` (as the global
 * setting after mark: somebody already stopped stays stopped, nobody new is marked), any other is the global mode.
 */
export async function getReplyStopModeFor(scopes: string[]): Promise<ReplyOptOutMode | 'unknown'> {
  const global = await getReplyStopMode();
  if (global === 'mark' || global === 'unknown') return global;
  const { listed, failed } = await getMarkScopes();
  if (!scopes.some((s) => listed.has(s))) return global;
  return failed ? 'unknown' : 'mark';
}

/**
 * CAN (r1 B1): some scope is listed and the scopes of the users being judged could not be read, so whether they are judged as mark cannot be told. Thrown by
 * getReplyStopModeForUsers; every caller holds or refuses, as it does when the stop rows themselves cannot be read.
 */
export class ReplyStopScopesUnreadableError extends Error {
  constructor() { super('whose scopes the reply stop rule judges could not be read'); this.name = 'ReplyStopScopesUnreadableError'; }
}

/**
 * getReplyStopModeFor in the scopes these users' stops are read from (outreachStopStore.scopesOf). The global mode when it is mark or unknown (the list is then
 * ignored), and while nothing is listed (nothing more is read). Otherwise, with the least reading that tells:
 *   1. a `user:<id>` entry matches the users' ids directly, with no read: that user is mark (`unknown` when the list itself could not be read, as getReplyStopModeFor);
 *   2. a list with no `org:` entry cannot list anybody else: the global mode for everyone else, with no read;
 *   3. only an `org:` entry needs the users' scopes. A user whose scopes cannot be read is judged in the scopes last resolved for them (outreachStopStore keeps an
 *      expired entry): never is a scope taken as listed on a guess beyond that;
 *   4. a user whose scopes cannot be read AND were never resolved on this instance cannot be judged: this THROWS ReplyStopScopesUnreadableError instead of answering the
 *      global mode (a listed organisation's reply would otherwise go unrecorded, and a person already stopped would be emailed, because of a read that failed). The callers
 *      fail closed as they do when a stop row cannot be read (the step is held, the send refused, the reply read again, the mailbox left for the next run).
 */
export async function getReplyStopModeForUsers(userIds: Array<string | undefined>): Promise<ReplyOptOutMode | 'unknown'> {
  const global = await getReplyStopMode();
  if (global === 'mark' || global === 'unknown') return global;
  const { listed, failed } = await getMarkScopes();
  if (listed.size === 0) return global;
  const ids = [...new Set(userIds.filter((u): u is string => !!u))];
  if (ids.some((id) => listed.has(`user:${id}`))) return failed ? 'unknown' : 'mark';
  if (![...listed].some((s) => s.startsWith('org:'))) return global;
  const store = await import('./outreachStopStore');
  const resolved = await Promise.all(ids.map(async (id) => {
    try {
      return await store.scopesOf([id]);
    } catch (error) {
      const known = store.lastKnownScopesOf(id);
      if (known) console.warn(`[replyOptOut] Could not read the scopes of a user for ${REPLY_STOP_MARK_SCOPES_SETTING}; judged in the scopes last known for them:`, (error as Error)?.name);
      else console.warn(`[replyOptOut] Could not tell whose scopes to judge for ${REPLY_STOP_MARK_SCOPES_SETTING}; nothing is decided for them until it can be:`, (error as Error)?.name);
      return known;
    }
  }));
  if (resolved.some((r) => r === null)) throw new ReplyStopScopesUnreadableError();
  return getReplyStopModeFor(resolved.flat() as string[]);
}

/** Tests only: forget the kept value and the last good one (the mode's and the listed scopes'). */
export function resetReplyStopModeCache(): void { stopMode = null; lastGoodStopMode = null; stopModeRead = null; markScopes = null; lastGoodMarkScopes = null; markScopesRead = null; }
/** Tests only: let the kept values expire (the last good ones stay), as a minute passing would. */
export function expireReplyStopModeCache(): void { stopMode = null; markScopes = null; }
