/**
 * ENG-3401: the account-level outreach pause. One switch per account that stops every email to leads (Emma's direct sends, the CRM and group
 * sends, test sends, and every sequence step, LinkedIn steps included) and every push of leads into an outside sending tool (Smartlead, Lemlist).
 *
 * Why: Keensight's team believed their outreach was held while cold emails still went out. Holding relied on per-mailbox limits of 0 and on nobody
 * asking Emma to send. This is one switch, checked at every send choke point.
 *
 * Who may change it (owner's rule): anyone acting for the account may PAUSE it, agents included (Emma, MCP and API callers, scheduled runs). Only a
 * person may UNPAUSE it: the account owner (or an org owner or admin when the account is an org), in their own interactive login session. See
 * `unpauseAllowance` for what counts as that.
 *
 * Scope: a pause is written for the ORG when the user belongs to one, otherwise for the user. An org's members share sequences, lead lists and
 * org-shared mailboxes, so a pause of one member would leave a teammate's sequence (through the same shared mailbox) running. A send is checked
 * against BOTH rows of each user it acts for (the caller and the mailbox owner): someone who paused while on their own and then created or joined an
 * org stays paused, instead of the pause silently falling away.
 *
 * Storage: one AW-Settings row per scope (`outreach_pause:org:<orgId>` or `outreach_pause:user:<userId>`), read with a consistent read; no new table.
 * The row keeps the last AUDIT_MAX changes (who, when, pause or unpause, why, human or agent, and through what), written with a compare-and-swap so
 * two changes at once cannot lose each other's entry.
 *
 * Strict by default: a row or a user record that cannot be read refuses the send (the pause cannot be checked); a corrupt row reads as paused.
 */
import { orgDb, userDb } from './db';
import { settingsService } from './settingsService';
import { SenderDailyLimitExceededError } from './senderUsageTracker';
import { roleOf } from './orgAuthz';

export const OUTREACH_PAUSED_MESSAGE = 'Outreach is paused for this account. Nothing was sent. Only an owner or admin can resume it in Settings.';
export const OUTREACH_PAUSE_UNVERIFIED_MESSAGE = 'Not sent: could not check whether outreach is paused for this account, so nothing was sent. Try again shortly.';

/** How many changes the row keeps (oldest dropped first). Every change is also logged. */
export const AUDIT_MAX = 100;
export const REASON_MAX_CHARS = 500;

export type PauseScope = { kind: 'org' | 'user'; id: string };
export type ActorKind = 'human' | 'agent';
/** How the change was made: an own login session, a staff delegate session, an MCP/API self-call, an outside agent's API key, or Emma. */
export type ActorVia = 'session' | 'delegated' | 'mcp' | 'api_key' | 'emma' | 'emma_unattended';

export interface PauseAuditEntry {
  at: string;
  action: 'pause' | 'unpause';
  actorUserId: string;
  actorEmail?: string;
  actorKind: ActorKind;
  via: ActorVia;
  reason: string;
  /** The row could not be read before this change, so the earlier audit entries were lost. */
  previousUnreadable?: true;
  /**
   * Internal, never sent to the portal or an API caller (see `publicChange`): the org whose pause this entry carried onto a person who left it, was removed
   * from it or whose org was deleted. The customer-facing `reason` says "your organization" and never holds this id.
   */
  carriedFromOrgId?: string;
}

/** A pause audit entry as a customer or an API caller may see it: without the internal fields. */
export function publicChange(entry: PauseAuditEntry): Omit<PauseAuditEntry, 'carriedFromOrgId'> {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const visible = { ...entry };
  delete visible.carriedFromOrgId;
  return visible;
}

export interface PauseRow {
  paused: boolean;
  changedAt?: string;
  audit: PauseAuditEntry[];
}

export interface Actor {
  userId: string;
  email?: string;
  kind: ActorKind;
  via: ActorVia;
}

/**
 * A send refused because outreach is paused (or the pause could not be checked). It extends the daily-limit error on purpose: every caller of
 * sendAsSender already treats that one as "stop this batch, nothing was sent, keep the rest for later" (group email, CRM sends, test sends), which
 * is exactly what a pause needs. The drip worker checks for this class first and holds the enrollment instead of snoozing to midnight.
 */
export class OutreachPausedError extends SenderDailyLimitExceededError {
  constructor(senderId: string, public readonly unverified = false) {
    super(senderId, 0);
    this.name = 'OutreachPausedError';
    this.message = unverified ? OUTREACH_PAUSE_UNVERIFIED_MESSAGE : OUTREACH_PAUSED_MESSAGE;
  }
}

export const settingNameFor = (scope: PauseScope): string => `outreach_pause:${scope.kind}:${scope.id}`;

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/**
 * The rows that can pause this user's outreach: their own, and their org's when they have one. The LAST one is the account (where a pause is written).
 * Read consistently; a user that cannot be found throws.
 */
export async function scopesOfUser(userId: string): Promise<PauseScope[]> {
  if (!isNonEmptyString(userId)) throw new Error('No user to check the outreach pause for');
  const user = await userDb.getUserByIdConsistent(userId);
  if (!user || user.userId !== userId) throw new Error('User record could not be read');
  return [{ kind: 'user', id: userId }, ...(isNonEmptyString(user.orgId) ? [{ kind: 'org' as const, id: user.orgId }] : [])];
}

const accountOf = (scopes: PauseScope[]): PauseScope => scopes[scopes.length - 1];

/** Parses a stored row. Anything that is not the expected shape throws: the caller decides (a send refuses, a change starts a fresh row). */
export function parseRow(raw: string): PauseRow {
  const value = JSON.parse(raw);
  if (value === null || typeof value !== 'object' || Array.isArray(value) || typeof value.paused !== 'boolean' || !Array.isArray(value.audit)) {
    throw new Error('Outreach pause row has an unexpected shape');
  }
  return { paused: value.paused, changedAt: typeof value.changedAt === 'string' ? value.changedAt : undefined, audit: value.audit };
}

type ReadRow = { exists: false; row?: undefined } | { exists: true; raw: string; row: PauseRow | null };

async function readRow(scope: PauseScope): Promise<ReadRow> {
  const setting = await settingsService.getSettingConsistent(settingNameFor(scope));
  if (!setting) return { exists: false };
  try {
    return { exists: true, raw: setting.settingValue, row: parseRow(setting.settingValue) };
  } catch {
    return { exists: true, raw: setting.settingValue, row: null };
  }
}

const isPaused = (read: ReadRow): boolean => read.exists && (read.row === null || read.row.paused);

/** The inbound-lead auto-send looks at a pause it could not check once more after this long, before it gives the send up (routes/webhooks.ts). */
export const AUTO_SEND_PAUSE_RECHECK_MS = 30_000;

/** How long a read that failed waits before its one retry (a transient DynamoDB error must not refuse a send on an account nobody paused). */
export const READ_RETRY_BACKOFF_MS = 250;

/** Runs a read; when it throws, waits READ_RETRY_BACKOFF_MS and tries once more. A second failure is thrown. (A corrupt row does not throw: it is read.) */
async function withOneRetry<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch {
    await new Promise((resolve) => setTimeout(resolve, READ_RETRY_BACKOFF_MS));
    return read();
  }
}

/** Whether any of these users' accounts is paused. Throws when it cannot be told (a send must then refuse). A corrupt row reads as paused. */
export async function isOutreachPausedFor(userIds: Array<string | undefined | null>): Promise<boolean> {
  const ids = [...new Set(userIds.filter(isNonEmptyString))];
  if (ids.length === 0) throw new Error('No user to check the outreach pause for');
  return withOneRetry(async () => {
    const scopes = (await Promise.all(ids.map(scopesOfUser))).flat();
    const names = [...new Map(scopes.map((s) => [settingNameFor(s), s])).values()];
    const rows = await Promise.all(names.map(readRow));
    return rows.some(isPaused);
  });
}

/** For a send path: throws OutreachPausedError when paused or when the pause cannot be checked. */
export async function assertOutreachNotPaused(userIds: Array<string | undefined | null>, senderId = 'outreach'): Promise<void> {
  let paused: boolean;
  try {
    paused = await isOutreachPausedFor(userIds);
  } catch (error) {
    console.error('[outreachPause] could not check the pause, refusing the send:', (error as Error)?.message);
    throw new OutreachPausedError(senderId, true);
  }
  if (paused) throw new OutreachPausedError(senderId);
}

export type PauseRefusal = { status: 423 | 503; code: 'outreach_paused' | 'outreach_pause_unverified'; message: string };

/** For a direct send that answers instead of throwing: null when it may go ahead. */
export async function outreachPauseRefusal(userIds: Array<string | undefined | null>): Promise<PauseRefusal | null> {
  try {
    await assertOutreachNotPaused(userIds);
    return null;
  } catch (error) {
    const unverified = error instanceof OutreachPausedError && error.unverified;
    return unverified
      ? { status: 503, code: 'outreach_pause_unverified', message: OUTREACH_PAUSE_UNVERIFIED_MESSAGE }
      : { status: 423, code: 'outreach_paused', message: OUTREACH_PAUSED_MESSAGE };
  }
}

/** For a push into an outside sending tool: the refusal's code, or null when it may go ahead. Never throws (a failed check is a refusal). */
export async function outreachPauseCode(userIds: Array<string | undefined | null>): Promise<'outreach_paused' | 'outreach_pause_unverified' | null> {
  return (await outreachPauseRefusal(userIds))?.code ?? null;
}

/** A reason as stored: trimmed, control, line-separator, bidirectional and zero-width characters turned into spaces, cut to REASON_MAX_CHARS. Null when there is none. */
export function cleanReason(reason: unknown): string | null {
  if (typeof reason !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const text = reason.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, REASON_MAX_CHARS) : null;
}

export interface PauseStatus {
  scope: PauseScope;
  paused: boolean;
  changedAt?: string;
  /** Newest first. */
  audit: PauseAuditEntry[];
  /** The stored row could not be read; it counts as paused. */
  unreadable?: true;
}

export async function getPauseStatus(userId: string): Promise<PauseStatus> {
  // Read like a send reads it: one retry after a thrown read, so a passing error does not show the state as unknown.
  const { scopes, reads } = await withOneRetry(async () => {
    const s = await scopesOfUser(userId);
    return { scopes: s, reads: await Promise.all(s.map(readRow)) };
  });
  const rows = reads.flatMap((r) => (r.row ? [r.row] : []));
  return {
    scope: accountOf(scopes),
    paused: reads.some(isPaused),
    changedAt: rows.map((r) => r.changedAt).filter(isNonEmptyString).sort().pop(),
    audit: rows.flatMap((r) => [...r.audit].reverse()).sort((a, b) => String(b?.at).localeCompare(String(a?.at))),
    ...(reads.some((r) => r.exists && r.row === null) ? { unreadable: true as const } : {}),
  };
}

const CAS_ATTEMPTS = 4;

/**
 * Writes a pause or unpause of one row with its audit entry. Compare-and-swap on the exact row read, retried on a race, so concurrent changes keep
 * both entries. Returns whether anything changed: an unpause of a row that is not paused, and a pause of a row that is already paused, change nothing
 * and are not audited, so the trail holds only transitions.
 */
async function changeRow(scope: PauseScope, action: 'pause' | 'unpause', actor: Actor, reason: string, carriedFromOrgId?: string): Promise<boolean> {
  const name = settingNameFor(scope);
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const read = await readRow(scope);
    if (action === 'unpause' && !isPaused(read)) return false;
    // A pause of a row that is already paused (and readable) changes nothing and adds no entry: repeated agent calls never push the transitions out of the
    // bounded trail. A corrupt row is rewritten as a clean pause (its entry says the earlier trail was lost).
    if (action === 'pause' && read.exists && read.row !== null && read.row.paused) return false;
    const unreadable = read.exists && read.row === null;
    const at = new Date().toISOString();
    const entry: PauseAuditEntry = {
      at, action, actorUserId: actor.userId, ...(actor.email ? { actorEmail: actor.email } : {}), actorKind: actor.kind, via: actor.via, reason,
      ...(unreadable ? { previousUnreadable: true as const } : {}),
      ...(carriedFromOrgId ? { carriedFromOrgId } : {}),
    };
    const next: PauseRow = { paused: action === 'pause', changedAt: at, audit: [...(read.row?.audit ?? []), entry].slice(-AUDIT_MAX) };
    const value = JSON.stringify(next);
    const description = 'Account-level outreach pause with its audit trail (ENG-3401). Change it only through /api/outreach-pause.';
    try {
      if (!read.exists) {
        if (!(await settingsService.setSettingIfAbsent(name, value, description, actor.userId))) continue; // created meanwhile: read again
      } else {
        await settingsService.setSettingIfValueMatches(name, value, read.raw, description, actor.userId);
      }
    } catch (error: any) {
      if (error?.code === 'ConditionalCheckFailedException') continue; // changed meanwhile: read again
      throw error;
    }
    console.log('[outreachPause]', JSON.stringify({ scope: name, at, action, actorUserId: actor.userId, actorKind: actor.kind, via: actor.via, ...(carriedFromOrgId ? { carriedFromOrgId } : {}) }));
    return true;
  }
  throw new Error('The outreach pause was being changed at the same time');
}

/** Pauses the user's account (their org when they have one). `changed` is false when it was already paused (nothing written). */
export async function pauseOutreach(userId: string, actor: Actor, reason: string): Promise<PauseStatus & { changed: boolean }> {
  const changed = await changeRow(accountOf(await scopesOfUser(userId)), 'pause', actor, reason);
  return { ...(await getPauseStatus(userId)), changed };
}

/** Why a person stops being a member of an org (kept in the carried pause's reason). */
export type OrgDeparture = 'left' | 'removed' | 'org_deleted';

/** What the person reads as the reason on their own row: plain words, no internal ids (the org id goes in `carriedFromOrgId`). */
const CARRIED_REASONS: Record<OrgDeparture, string> = {
  left: 'Outreach was paused for your organization when you left it. Leaving an organization does not resume outreach.',
  removed: 'Outreach was paused for your organization when you were removed from it. Being removed from an organization does not resume outreach.',
  org_deleted: 'Outreach was paused for your organization when it was deleted. Deleting an organization does not resume outreach.',
};

/**
 * Before people stop being members of an org (they leave, are removed, or the org is deleted), an active pause of the org is copied onto each one's own
 * row, so a membership change never resumes anybody: only a resume by someone allowed to does. Call it BEFORE the membership changes. Strict: it throws
 * when the org's pause cannot be read (after one retry) or a copy cannot be written, and the caller then must not change the membership. A corrupt org
 * row counts as paused. A person whose own row is already paused is left as is. Returns the users whose own row was paused now.
 */
export async function carryOrgPauseToMembers(orgId: string, userIds: string[], actor: Actor, why: OrgDeparture): Promise<string[]> {
  if (!isNonEmptyString(orgId)) return [];
  const orgRow = await withOneRetry(() => readRow({ kind: 'org', id: orgId }));
  if (!isPaused(orgRow)) return [];
  const reason = CARRIED_REASONS[why];
  const carried: string[] = [];
  for (const userId of [...new Set(userIds.filter(isNonEmptyString))]) {
    if (await changeRow({ kind: 'user', id: userId }, 'pause', actor, reason, orgId)) carried.push(userId);
  }
  return carried;
}

/** The caller as the audit records it, from what authenticateToken set on the request. A delegate session is recorded as the staff member behind it. */
export function actorFromRequest(req: {
  user: { userId: string; email?: string };
  isSelfCall?: boolean;
  isOutsideAgentCall?: boolean;
  delegateInfo?: { isDelegated?: boolean; adminUserId?: string; adminEmail?: string };
}): Actor {
  if (req.isSelfCall) return { userId: req.user.userId, email: req.user.email, kind: 'agent', via: req.isOutsideAgentCall ? 'api_key' : 'mcp' };
  if (req.delegateInfo?.isDelegated && req.delegateInfo.adminUserId) {
    return { userId: req.delegateInfo.adminUserId, email: req.delegateInfo.adminEmail, kind: 'human', via: 'delegated' };
  }
  return { userId: req.user.userId, email: req.user.email, kind: 'human', via: 'session' };
}

/** Resumes exactly the rows `unpauseAllowance` allowed this caller: this function does not check who is asking. */
export async function unpauseOutreach(userId: string, actor: Actor, reason: string, allowed: PauseScope[]): Promise<PauseStatus & { changed: boolean }> {
  let changed = false;
  for (const scope of allowed) changed = (await changeRow(scope, 'unpause', actor, reason)) || changed;
  return { ...(await getPauseStatus(userId)), changed };
}

/** What the route knows about the caller, from authenticateToken. */
export interface UnpauseCaller {
  userId: string;
  isSelfCall?: boolean;
  isDelegated?: boolean;
  restrictionProfile?: unknown;
  isOutsideAgentCall?: boolean;
}

export type UnpauseAllowance = { ok: true; scopes: PauseScope[] } | { ok: false; message: string };

/**
 * Which rows this caller may resume, or why none. Only an ordinary login session of a person counts:
 * - a self-call token (`_svc`: every MCP tool call, Emma's own calls, an outside agent's API key, a share-link visitor) never;
 * - a delegate token never: staff "delegate access" and the tokens the MCP layer mints for an admin's `client_id` calls are the same kind of token,
 *   and agents are routinely run through delegate sessions, so the server cannot tell a person from an agent there. Staff ask the customer instead.
 * - then the account owner: a user with no org, or an org owner or admin (read consistently). An org member may resume only a pause of their own from
 *   before they joined, and only while the org itself is not paused.
 * What it cannot see: a person's own login token handed to a program. That is a person's full session, for this and for everything else.
 */
export async function unpauseAllowance(caller: UnpauseCaller): Promise<UnpauseAllowance> {
  const no = (message: string): UnpauseAllowance => ({ ok: false, message });
  if (caller.isSelfCall || caller.isDelegated || caller.restrictionProfile || caller.isOutsideAgentCall) {
    return no('Only an owner or admin can resume outreach, signed in to AgentWeb themselves. Agents, API keys, scheduled runs and delegate sessions can pause outreach but cannot resume it.');
  }
  const user = await userDb.getUserByIdConsistent(caller.userId);
  if (!user || user.userId !== caller.userId) return no('Could not read your account, so outreach was not resumed. Try again shortly.');
  const own: PauseScope = { kind: 'user', id: caller.userId };
  if (!isNonEmptyString(user.orgId)) return { ok: true, scopes: [own] };
  const org = await orgDb.getOrgById(user.orgId, undefined, true);
  const orgScope: PauseScope = { kind: 'org', id: user.orgId };
  // The org is gone (a consistent read found no item; a failed read throws, and the route answers 503). This is a person the org deletion missed
  // because the members index lagged: their record still points at the deleted org, so its pause row (kept on purpose) still pauses them, and the
  // deletion resumed nobody. With no org left they own what remains, so they may lift it themselves, in their own login session, like a solo account.
  // Lifting the orphan row also lifts it for any other person the same deletion missed; nobody else can reach it.
  if (!org) return { ok: true, scopes: [own, orgScope] };
  const role = roleOf({ userId: user.userId, orgId: user.orgId, orgRole: user.orgRole }, org);
  if (role === 'owner' || role === 'admin') return { ok: true, scopes: [own, orgScope] };
  const [ownRow, orgRow] = await Promise.all([readRow(own), readRow(orgScope)]);
  if (isPaused(ownRow) && !isPaused(orgRow)) return { ok: true, scopes: [own] };
  return no('Only an owner or admin of your organization can resume outreach. Ask one of them.');
}
