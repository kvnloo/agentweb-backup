/**
 * The daily reply digest's settings (see replyDigestService.ts): one AW-Settings row per account, like the outreach pause.
 *
 *   reply_digest:org:<orgId> / reply_digest:user:<userId>   the settings (JSON), changed with a compare-and-swap so two edits at once cannot lose one
 *   reply_digest_accounts                                   a string set (settingMembers) of the accounts with the digest on: what the cron reads, no scan
 *   reply_digest_slot:<scope>:<slotIso>                      the claim of one scheduled digest (replyDigestService)
 *   reply_digest_state:<scope>                               what the last digest covered and how it went
 *
 * Scope: the org when the user belongs to one, otherwise the user (an org's members share lead lists, sequences and mailboxes).
 * No new table and no new attribute on any existing item.
 */
import { orgDb, userDb } from './db';
import { settingsService } from './settingsService';
import { roleOf } from './orgAuthz';
import { isValidTimeZone, isValidWeekdays, parseTime, type DigestClock } from './replyDigestSchedule';

export type DigestScope = { kind: 'org' | 'user'; id: string };

export interface ReplyDigestConfig extends DigestClock {
  v: 1;
  enabled: boolean;
  /** Account members' user ids. Resolved to addresses at send time: a member who left is skipped. */
  recipientUserIds: string[];
  /** Send nothing to a recipient with nothing new (default false: a short "nothing needs your attention" digest). */
  skipWhenEmpty: boolean;
  /** Members who took themselves off with the "stop sending me this digest" link (shown to owners and admins; adding one back clears it). */
  optedOutUserIds?: string[];
  /** When it was last turned on or its schedule changed: no digest for a slot before this. */
  scheduleChangedAt?: string;
  updatedAt?: string;
  updatedBy?: string;
}

export const MAX_RECIPIENTS = 50;
/** At most this many people recorded as having stopped it; the most recent are kept (everywhere the list is trimmed). */
const MAX_OPTED_OUT = 200;
export const ACCOUNTS_SETTING = 'reply_digest_accounts';
export const settingNameFor = (scope: DigestScope): string => `reply_digest:${scope.kind}:${scope.id}`;
export const stateNameFor = (scope: DigestScope): string => `reply_digest_state:${scope.kind}:${scope.id}`;
export const scopeKey = (scope: DigestScope): string => `${scope.kind}:${scope.id}`;
export function scopeFromKey(key: unknown): DigestScope | null {
  const m = typeof key === 'string' ? /^(org|user):([^\s:]{1,200})$/.exec(key) : null;
  return m ? { kind: m[1] as 'org' | 'user', id: m[2] } : null;
}

export const defaultConfig = (timeZone: string, callerUserId: string): ReplyDigestConfig => ({
  v: 1, enabled: false, weekdays: [1, 2, 3, 4, 5], time: '09:00', timeZone: isValidTimeZone(timeZone) ? timeZone : 'UTC',
  recipientUserIds: [callerUserId], skipWhenEmpty: false,
});

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** A stored row as settings, or null when it is not of the expected shape (it is then treated as off, and shown as needing to be saved again). */
export function parseConfig(raw: unknown): ReplyDigestConfig | null {
  let value: any;
  try { value = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.v !== 1 || typeof value.enabled !== 'boolean') return null;
  if (!isValidWeekdays(value.weekdays) || parseTime(value.time) === null || typeof value.timeZone !== 'string') return null;
  if (!Array.isArray(value.recipientUserIds) || value.recipientUserIds.length > MAX_RECIPIENTS || !value.recipientUserIds.every(isNonEmptyString)) return null;
  if (typeof value.skipWhenEmpty !== 'boolean') return null;
  return {
    v: 1, enabled: value.enabled, weekdays: [...value.weekdays].sort(), time: value.time, timeZone: value.timeZone, recipientUserIds: [...new Set<string>(value.recipientUserIds)],
    skipWhenEmpty: value.skipWhenEmpty,
    ...(Array.isArray(value.optedOutUserIds) && value.optedOutUserIds.every(isNonEmptyString) ? { optedOutUserIds: [...new Set<string>(value.optedOutUserIds)].slice(-MAX_OPTED_OUT) } : {}),
    ...(isNonEmptyString(value.scheduleChangedAt) ? { scheduleChangedAt: value.scheduleChangedAt } : {}),
    ...(isNonEmptyString(value.updatedAt) ? { updatedAt: value.updatedAt } : {}),
    ...(isNonEmptyString(value.updatedBy) ? { updatedBy: value.updatedBy } : {}),
  };
}

export type ValidationResult = { ok: true; config: ReplyDigestConfig } | { ok: false; code: string; message: string };

/**
 * A change as the person sent it, checked against the account: every field optional (absent keeps the stored value), unknown fields refused.
 * Recipients must be current members of the account. Turning it on needs at least one recipient.
 */
export function validateChange(body: unknown, current: ReplyDigestConfig, ctx: { memberIds: Set<string>; now: string; by: string }): ValidationResult {
  const no = (code: string, message: string): ValidationResult => ({ ok: false, code, message });
  if (!body || typeof body !== 'object' || Array.isArray(body)) return no('invalid', 'Send the digest settings as an object.');
  const allowed = ['enabled', 'weekdays', 'time', 'timeZone', 'recipientUserIds', 'skipWhenEmpty'];
  const unknown = Object.keys(body).filter((k) => !allowed.includes(k));
  if (unknown.length) return no('invalid', `Unknown setting: ${unknown[0].slice(0, 40)}.`);
  const b = body as Record<string, unknown>;
  if (b.enabled !== undefined && typeof b.enabled !== 'boolean') return no('invalid', 'enabled must be true or false.');
  if (b.weekdays !== undefined && !isValidWeekdays(b.weekdays)) return no('invalid_weekdays', 'Choose at least one day of the week.');
  if (b.time !== undefined && parseTime(b.time) === null) return no('invalid_time', 'The time must be HH:MM, 24-hour (for example 09:00).');
  if (b.timeZone !== undefined && !isValidTimeZone(b.timeZone)) return no('invalid_timezone', 'That time zone is not one we know. Use a name like America/New_York or Asia/Kolkata.');
  if (b.skipWhenEmpty !== undefined && typeof b.skipWhenEmpty !== 'boolean') return no('invalid', 'skipWhenEmpty must be true or false.');
  if (b.recipientUserIds !== undefined) {
    if (!Array.isArray(b.recipientUserIds) || b.recipientUserIds.length > MAX_RECIPIENTS || !b.recipientUserIds.every(isNonEmptyString)) {
      return no('invalid_recipients', `Choose up to ${MAX_RECIPIENTS} people from your account.`);
    }
    if (b.recipientUserIds.some((id) => !ctx.memberIds.has(id as string))) return no('invalid_recipients', 'The digest can only go to people in your account.');
  }
  const next: ReplyDigestConfig = {
    ...current,
    ...(b.enabled !== undefined ? { enabled: b.enabled as boolean } : {}),
    ...(b.weekdays !== undefined ? { weekdays: [...(b.weekdays as number[])].sort() } : {}),
    ...(b.time !== undefined ? { time: b.time as string } : {}),
    ...(b.timeZone !== undefined ? { timeZone: b.timeZone as string } : {}),
    ...(b.recipientUserIds !== undefined ? { recipientUserIds: [...new Set(b.recipientUserIds as string[])] } : {}),
    ...(b.skipWhenEmpty !== undefined ? { skipWhenEmpty: b.skipWhenEmpty as boolean } : {}),
    updatedAt: ctx.now, updatedBy: ctx.by,
  };
  // Someone an owner or admin puts back on the list is no longer shown as having stopped it.
  if (next.optedOutUserIds) {
    const left = next.optedOutUserIds.filter((id) => !next.recipientUserIds.includes(id));
    if (left.length) next.optedOutUserIds = left; else delete next.optedOutUserIds;
  }
  if (!isValidTimeZone(next.timeZone)) return no('invalid_timezone', 'That time zone is not one we know. Use a name like America/New_York or Asia/Kolkata.');
  if (next.enabled && next.recipientUserIds.length === 0) return no('no_recipients', 'Choose at least one person to get the digest.');
  const scheduleChanged = next.enabled && (!current.enabled || next.time !== current.time || next.timeZone !== current.timeZone || next.weekdays.join() !== current.weekdays.join());
  if (scheduleChanged) next.scheduleChangedAt = ctx.now;
  return { ok: true, config: next };
}

// ─── Account and members ────────────────────────────────────────────────

export interface DigestAccount {
  scope: DigestScope;
  /** Current members (the solo user, or the org's members), by user id. */
  members: Map<string, { userId: string; email?: string; orgRole?: string; emailUndeliverable?: boolean; emailNotificationsEnabled?: boolean; displayName?: string; name?: string }>;
  org?: Record<string, any>;
}

/** The account of this user, read consistently. Throws when the user cannot be read. */
export async function accountOfUser(userId: string): Promise<DigestAccount> {
  if (!isNonEmptyString(userId)) throw new Error('No user');
  const user = await userDb.getUserByIdConsistent(userId);
  if (!user || user.userId !== userId) throw new Error('User record could not be read');
  if (isNonEmptyString(user.orgId)) return accountOfScope({ kind: 'org', id: user.orgId });
  return { scope: { kind: 'user', id: userId }, members: new Map([[userId, user as any]]) };
}

/** The account of a stored scope: its members now. An org that no longer exists has none. */
export async function accountOfScope(scope: DigestScope): Promise<DigestAccount> {
  if (scope.kind === 'user') {
    const user = await userDb.getUserByIdConsistent(scope.id);
    // A solo account whose user joined an org since has no members of its own any more: its old settings send nothing.
    return { scope, members: user && user.userId === scope.id && !isNonEmptyString(user.orgId) ? new Map([[scope.id, user as any]]) : new Map() };
  }
  const org = await orgDb.getOrgById(scope.id, undefined, true);
  if (!org || org.orgId !== scope.id) return { scope, members: new Map() };
  const members = await orgDb.getOrgMembers(scope.id);
  return { scope, org, members: new Map(members.filter((m: any) => m?.userId && m.orgId === scope.id).map((m: any) => [m.userId, m])) };
}

/** Whether this member may change the account's digest: a solo user, or an org owner or admin. */
export function canManage(account: DigestAccount, userId: string): boolean {
  if (account.scope.kind === 'user') return account.scope.id === userId;
  const member = account.members.get(userId);
  if (!member || !account.org) return false;
  const role = roleOf({ userId, orgId: account.scope.id, orgRole: member.orgRole }, account.org as any);
  return role === 'owner' || role === 'admin';
}

// ─── Storage ────────────────────────────────────────────────────────────

export interface StoredConfig { config: ReplyDigestConfig | null; raw?: string; exists: boolean }

export async function readConfig(scope: DigestScope): Promise<StoredConfig> {
  const setting = await settingsService.getSettingConsistent(settingNameFor(scope));
  if (!setting) return { config: null, exists: false };
  return { config: parseConfig(setting.settingValue), raw: setting.settingValue, exists: true };
}

/** Writes the settings only if the row is still what was read (`expectedRaw`; undefined = no row), then keeps the accounts set in step. False on a race. */
export async function writeConfig(scope: DigestScope, config: ReplyDigestConfig, expectedRaw: string | undefined, by: string): Promise<boolean> {
  const value = JSON.stringify(config);
  const description = 'Daily reply digest settings. Change them in Settings > Preferences or through /api/reply-digest.';
  try {
    if (expectedRaw === undefined) {
      if (!(await settingsService.setSettingIfAbsent(settingNameFor(scope), value, description, by))) return false;
    } else {
      await settingsService.setSettingIfValueMatches(settingNameFor(scope), value, expectedRaw, description, by);
    }
  } catch (error: any) {
    if (error?.code === 'ConditionalCheckFailedException') return false;
    throw error;
  }
  await syncAccountsSet(scope);
  return true;
}

/**
 * Keeps the accounts set (what the cron reads) in step with the settings as they are stored NOW, read back consistently, until a re-read agrees with what
 * was last applied: two changes at once (one turning it off, one on) can otherwise interleave so the last set write is the stale one (B reads off, A writes
 * and claims on, B releases). Whoever writes last re-reads after its own set write, so the final state follows the final settings. Anything left over (a
 * crash between the two writes) is healed by reconcileAccountsSet on the scheduler.
 */
export async function syncAccountsSet(scope: DigestScope): Promise<boolean> {
  let applied: boolean | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const enabled = !!(await readConfig(scope)).config?.enabled;
    if (enabled === applied) return enabled;
    if (enabled) await settingsService.claimSetMember(ACCOUNTS_SETTING, scopeKey(scope));
    else await settingsService.releaseSetMember(ACCOUNTS_SETTING, scopeKey(scope));
    applied = enabled;
  }
  return !!applied;
}

/**
 * Re-derives the accounts set from the stored settings: every account that has digest settings, or is in the set, is put in step by syncAccountsSet, which
 * reads that account's row consistently NOW. The scan only finds names (filtered to the digest's own rows, projecting the name only), so a stale scan can
 * never drop an account that was just turned on. The scheduler runs it now and then (replyDigestService.RECONCILE_EVERY_MS), so the set heals without
 * anyone opening Settings.
 */
export async function reconcileAccountsSet(): Promise<{ checked: number; on: number }> {
  const keys = new Set<string>();
  for (const name of await settingsService.listSettingNamesWithPrefix('reply_digest:')) {
    const m = /^reply_digest:(org|user):([^\s:]{1,200})$/.exec(name);
    if (m) keys.add(`${m[1]}:${m[2]}`);
  }
  for (const scope of await enabledScopes()) keys.add(scopeKey(scope));
  let on = 0;
  for (const key of keys) {
    const scope = scopeFromKey(key);
    if (scope && (await syncAccountsSet(scope))) on++;
  }
  return { checked: keys.size, on };
}

export type RemoveOutcome = 'removed' | 'not_on_list' | 'conflict';

/**
 * "Stop sending me this digest": takes this one person off the account's list (and records that they did), with the same compare-and-swap as a settings
 * change, retried on a race. Nothing else changes. 'not_on_list' when they were not on it (a second click, or settings that cannot be read).
 */
export async function removeRecipient(scope: DigestScope, userId: string, now: string): Promise<RemoveOutcome> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const stored = await readConfig(scope);
    if (!stored.config || !stored.config.recipientUserIds.includes(userId)) return 'not_on_list';
    const by = `recipient:${userId}`;
    const next: ReplyDigestConfig = {
      ...stored.config,
      recipientUserIds: stored.config.recipientUserIds.filter((id) => id !== userId),
      optedOutUserIds: [...new Set([...(stored.config.optedOutUserIds ?? []), userId])].slice(-MAX_OPTED_OUT),
      updatedAt: now, updatedBy: by,
    };
    if (await writeConfig(scope, next, stored.raw, by)) return 'removed';
  }
  return 'conflict';
}

/** The accounts with the digest on, as the cron reads them. Throws when the row cannot be read. */
export async function enabledScopes(): Promise<DigestScope[]> {
  const setting = await settingsService.getSettingConsistent(ACCOUNTS_SETTING) as any;
  const members = setting?.settingMembers;
  const values: unknown[] = Array.isArray(members?.values) ? members.values : Array.isArray(members) ? members : members instanceof Set ? [...members] : [];
  return values.map(scopeFromKey).filter((s): s is DigestScope => !!s);
}

export interface DigestState {
  lastSlot?: string;
  lastPeriodEnd?: string;
  lastStatus?: string;
  lastSentAt?: string;
  sent?: number;
  /** Recipients whose copy could not be sent (logged; not retried). */
  failed?: number;
  /** The last digest's reading was incomplete (a cap, a failed read, or the deadline); `cutShort`: by the deadline, so its period is read again. */
  truncated?: boolean;
  cutShort?: boolean;
  skipped?: Array<{ userId: string; why: string }>;
}

export async function readState(scope: DigestScope): Promise<DigestState> {
  const setting = await settingsService.getSettingConsistent(stateNameFor(scope));
  if (!setting) return {};
  try {
    const v = JSON.parse(setting.settingValue);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}

export async function writeState(scope: DigestScope, state: DigestState): Promise<void> {
  await settingsService.setSetting(stateNameFor(scope), JSON.stringify(state), 'What the last reply digest covered and how it went (written by the digest run only).', 'system');
}
