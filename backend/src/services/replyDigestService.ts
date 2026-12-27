/**
 * The daily reply digest: per account, an email at a local time on chosen weekdays with what happened to the account's sequences since the previous
 * digest (who replied, who asked to stop, bounced or unsubscribed), so nobody has to compile one by hand. Email only.
 *
 *   settings      replyDigestConfig.ts (one AW-Settings row per account; off by default)
 *   the clock     replyDigestSchedule.ts (local time and weekdays in an IANA zone, daylight saving handled per date)
 *   the content   replyDigestCollect.ts (only what the product already records) and replyDigestEmail.ts (the email)
 *   stopping      replyDigestStopLink.ts (each recipient's signed "stop sending me this digest" link, also sent as List-Unsubscribe)
 *
 * Who sees what: each recipient sees only items for lead lists they may read (or their own sequences), and reply text only for replies that came into their
 * own mailbox, unless they are an owner or admin of the account (a solo user owns everything).
 *
 * Exactly once per account and slot, across every backend instance: the run that wins a conditional write of `reply_digest_slot:<scope>:<slotIso>`
 * sends it; every other instance, and every later tick, loses that write and sends nothing. The claim is taken BEFORE sending, so a crash after it loses that
 * digest rather than sending it twice; the next digest covers its period (it starts where the last one that was sent ended). Only the latest slot is ever
 * due, and only for CATCH_UP_MS after its time: after downtime at most one missed digest goes out, late, and says so.
 */
import { buildDigestEmail } from './replyDigestEmail';
import { collectDigest, visibleTo, type CollectedDigest, type DigestItem } from './replyDigestCollect';
import {
  accountOfScope, accountOfUser, canManage, defaultConfig, enabledScopes, readConfig, readState, reconcileAccountsSet, scopeKey, writeState,
  type DigestAccount, type DigestScope, type DigestState, type ReplyDigestConfig, type StoredConfig,
} from './replyDigestConfig';
import { dueSlot, isValidTimeZone, nextSlotAfter, previousSlotBefore } from './replyDigestSchedule';

const DAY_MS = 86_400_000;
/** A digest covers at most this much (the last one sent may be long ago). */
export const MAX_PERIOD_MS = 8 * DAY_MS;
/** A digest sent this long after its slot or later says it is late. */
const LATE_AFTER_MS = 15 * 60 * 1000;
const SLOT_TTL_DAYS = 30;
/** A period ends this long before the run: an exit written just before it may not be readable from the index yet, and the next period starts here. */
export const INGEST_LAG_MS = 30_000;
/** How long a scheduled digest may spend reading before it sends what it has (marked as possibly incomplete). */
export const COLLECT_BUDGET_MS = 2 * 60 * 1000;
/** The same for a test digest, which the person waits for. */
export const TEST_COLLECT_BUDGET_MS = 25_000;

export type SkipReason = 'not_a_member' | 'address_bounced' | 'notifications_off' | 'no_address' | 'nothing_new' | 'send_failed';

export interface RunDeps {
  now(): number;
  readConfig(scope: DigestScope): Promise<StoredConfig>;
  accountOfScope(scope: DigestScope): Promise<DigestAccount>;
  readState(scope: DigestScope): Promise<DigestState>;
  writeState(scope: DigestScope, state: DigestState): Promise<void>;
  /** The conditional write: true for exactly one caller per scope and slot. */
  claimSlot(scope: DigestScope, slotIso: string, value: Record<string, unknown>): Promise<boolean>;
  /** Records how the claimed slot went (best effort). */
  markSlot(scope: DigestScope, slotIso: string, value: Record<string, unknown>): Promise<void>;
  /**
   * `textWanted(ownerUserId)`: whether anyone getting this digest may read the reply text of that member's sequences (else their mailbox is not read).
   * `deadlineMs`: reading stops then; what was read is sent, marked as possibly incomplete.
   */
  collect(account: DigestAccount, sinceMs: number, untilMs: number, textWanted?: (ownerUserId: string) => boolean, deadlineMs?: number): Promise<CollectedDigest>;
  /** 'failed' (or a throw) when it could not be sent. */
  sendEmail(to: string, subject: string, text: string, html: string, headers?: Record<string, string>): Promise<string | void>;
  canReadList(userId: string, listOwnerId: string, listId: string): Promise<boolean>;
  /** This recipient's signed "stop sending me this digest" link. */
  stopUrl(scope: DigestScope, userId: string): string;
  portalUrl: string;
}

export interface Recipient { userId: string; email: string }

/** The stored recipients who can get the digest now, and why the others cannot. */
export function resolveRecipients(config: ReplyDigestConfig, account: DigestAccount): { recipients: Recipient[]; skipped: Array<{ userId: string; why: SkipReason }> } {
  const recipients: Recipient[] = [];
  const skipped: Array<{ userId: string; why: SkipReason }> = [];
  for (const userId of config.recipientUserIds) {
    const member = account.members.get(userId);
    const email = typeof member?.email === 'string' ? member.email.trim() : '';
    if (!member) skipped.push({ userId, why: 'not_a_member' });
    else if (member.emailUndeliverable === true) skipped.push({ userId, why: 'address_bounced' }); // ENG-720: a hard bounce of this address
    else if (member.emailNotificationsEnabled === false) skipped.push({ userId, why: 'notifications_off' }); // Settings > Preferences
    else if (!/^[^\s@]+@[^\s@]+$/.test(email)) skipped.push({ userId, why: 'no_address' });
    else recipients.push({ userId, email });
  }
  return { recipients, skipped };
}

/** Where a digest's period starts: where the last one sent ended (within MAX_PERIOD_MS), else the previous scheduled slot, else a day back. */
export function periodStartFor(slot: number, end: number, config: ReplyDigestConfig, state: DigestState): number {
  const last = Date.parse(state.lastPeriodEnd ?? '');
  if (Number.isFinite(last) && last < end && end - last <= MAX_PERIOD_MS) return last;
  const previous = previousSlotBefore(slot, config);
  return previous !== null && end - previous <= MAX_PERIOD_MS ? previous : end - DAY_MS;
}

/**
 * One recipient's copy: the items they may see (their own sequences, or a lead on a list they may read), with the reply text only where they may read it:
 * a reply that came into their own mailbox (they own the sequence that sent it), or any reply when they are an owner or admin of the account.
 */
export async function itemsFor(collected: CollectedDigest, userId: string, account: DigestAccount, deps: Pick<RunDeps, 'canReadList'>): Promise<DigestItem[]> {
  const cache = new Map<string, Promise<boolean>>();
  const canRead = (u: string, owner: string, listId: string) => {
    if (!cache.has(listId)) cache.set(listId, deps.canReadList(u, owner, listId));
    return cache.get(listId)!;
  };
  const admin = canManage(account, userId);
  const out: DigestItem[] = [];
  for (const item of collected.items) {
    if (!(await visibleTo(item, userId, canRead))) continue;
    if (!item.snippet || admin || item.ownerUserId === userId) out.push({ ...item });
    else out.push({ ...item, snippet: undefined, snippetHidden: true });
  }
  return out;
}

/** Sends one recipient's copy. Never throws: a failure is logged and returned as false (not retried; the next digest covers the period again for nobody). */
async function sendTo(r: Recipient, email: { subject: string; text: string; html: string }, deps: RunDeps, tag: string, stop?: string): Promise<boolean> {
  try {
    const headers = stop ? { 'List-Unsubscribe': `<${stop}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } : undefined;
    const outcome = await deps.sendEmail(r.email, email.subject, email.text, email.html, headers);
    if (outcome === 'failed') { console.warn(`${tag} the digest to member ${r.userId} could not be sent`); return false; }
    return true;
  } catch (error) {
    console.warn(`${tag} the digest to member ${r.userId} could not be sent:`, (error as Error)?.message);
    return false;
  }
}

export type RunOutcome = 'off' | 'invalid_settings' | 'invalid_timezone' | 'not_due' | 'claimed_elsewhere' | 'no_recipients' | 'sent' | 'nothing_sent' | 'failed';

/** One account's scheduled digest, if one is due now. Never throws for one account's problem: it returns `failed` and logs. */
export async function runScheduledDigest(scope: DigestScope, deps: RunDeps): Promise<RunOutcome> {
  const tag = `[replyDigest] ${scopeKey(scope)}`;
  const stored = await deps.readConfig(scope);
  if (!stored.exists) return 'off';
  const config = stored.config;
  if (!config) return 'invalid_settings';
  if (!config.enabled) return 'off';
  const now = deps.now();
  if (!isValidTimeZone(config.timeZone)) {
    const state = await deps.readState(scope);
    if (state.lastStatus !== 'invalid_timezone') await deps.writeState(scope, { ...state, lastStatus: 'invalid_timezone' });
    return 'invalid_timezone';
  }
  const slot = dueSlot(now, config, config.scheduleChangedAt);
  if (slot === null) return 'not_due';
  const slotIso = new Date(slot).toISOString();
  // Done already (the common case on every later tick of the catch-up window): a read, not a refused conditional write. The claim below still decides.
  if ((await deps.readState(scope)).lastSlot === slotIso) return 'claimed_elsewhere';
  if (!(await deps.claimSlot(scope, slotIso, { claimedAt: new Date(now).toISOString(), status: 'claimed' }))) return 'claimed_elsewhere';

  // From here on this run alone owns the slot: whatever happens, it is not sent again.
  try {
    const [account, state] = await Promise.all([deps.accountOfScope(scope), deps.readState(scope)]);
    const end = now - INGEST_LAG_MS;
    const start = periodStartFor(slot, end, config, state);
    const { recipients, skipped } = resolveRecipients(config, account);
    let reading: { truncated: boolean; cutShort: boolean } = { truncated: false, cutShort: false };
    const done = async (status: string, sent: number, failed = 0) => {
      // Where the next digest starts:
      // - the reading deadline cut the reading short (some members, or some of their pages, were not read): THIS run's start, so the next digest reads this
      //   period again. That also holds for a first digest (no previous end) and past the 8-day cap (start is then the fallback, not the stale end). Its
      //   items then appear again too; showing a reply twice is preferred over never showing it;
      // - every copy failed: where the last digest that went out ended (a first digest leaves none, so the next covers the usual period);
      // - otherwise this run's end. A page cap or a failed read is not retried this way: it would hit again.
      const periodEnd = reading.cutShort ? new Date(start).toISOString() : sent === 0 && failed > 0 ? state.lastPeriodEnd : new Date(end).toISOString();
      const next: DigestState = {
        lastSlot: slotIso, ...(periodEnd ? { lastPeriodEnd: periodEnd } : {}), lastStatus: status, lastSentAt: new Date(now).toISOString(), sent,
        ...(failed ? { failed } : {}), ...(reading.truncated ? { truncated: true } : {}), ...(reading.cutShort ? { cutShort: true } : {}), skipped,
      };
      await deps.writeState(scope, next);
      await deps.markSlot(scope, slotIso, {
        status, sent, failed, periodStart: new Date(start).toISOString(), periodEnd: next.lastPeriodEnd, truncated: reading.truncated, cutShort: reading.cutShort,
      }).catch(() => undefined);
    };
    if (recipients.length === 0) {
      console.warn(`${tag} no one can get the digest (${skipped.map((s) => s.why).join(', ') || 'no recipients'})`);
      await done('no_recipients', 0);
      return 'no_recipients';
    }
    const textForAll = recipients.some((r) => canManage(account, r.userId));
    const collected = await deps.collect(account, start, end, (owner) => textForAll || recipients.some((r) => r.userId === owner), deps.now() + COLLECT_BUDGET_MS);
    reading = { truncated: collected.truncated, cutShort: !!collected.cutShort };
    if (collected.truncated) console.warn(`[replyDigest] incomplete ${scopeKey(scope)} slot ${slotIso}`, JSON.stringify({ cutShort: reading.cutShort, items: collected.items.length }));
    const lateFor = now - slot >= LATE_AFTER_MS ? slot : undefined;
    let sent = 0;
    let failed = 0;
    for (const r of recipients) {
      // One recipient's problem (a list that cannot be checked, a send that fails) is theirs alone: the others still get theirs.
      let ok = false;
      try {
        const items = await itemsFor(collected, r.userId, account, deps);
        if (config.skipWhenEmpty && items.length === 0) { skipped.push({ userId: r.userId, why: 'nothing_new' }); continue; }
        const stop = deps.stopUrl(scope, r.userId);
        const email = buildDigestEmail({ items, periodStart: start, periodEnd: end, timeZone: config.timeZone, lateFor, truncated: collected.truncated, readAgain: !!collected.cutShort, portalUrl: deps.portalUrl, stopUrl: stop });
        ok = await sendTo(r, email, deps, tag, stop);
      } catch (error) {
        console.warn(`${tag} the digest for member ${r.userId} could not be built:`, (error as Error)?.message);
      }
      if (ok) sent++;
      else { failed++; skipped.push({ userId: r.userId, why: 'send_failed' }); }
    }
    console.log(`${tag} slot ${slotIso}: ${sent} sent, ${failed} failed, ${skipped.length} skipped, ${collected.items.length} item(s)`);
    const status = sent > 0 ? 'sent' : failed > 0 ? 'failed' : 'nothing_sent';
    await done(status, sent, failed);
    return status;
  } catch (error) {
    console.error(`${tag} slot ${slotIso} failed after the claim (not retried, so never sent twice):`, (error as Error)?.message);
    await deps.markSlot(scope, slotIso, { status: 'failed' }).catch(() => undefined);
    return 'failed';
  }
}

export type TestOutcome = { sent: true; items: number } | { sent: false; code: 'not_a_member' | 'no_address' | 'address_bounced' | 'send_failed' };

/** "Send a test digest to me now": the caller's own digest (since the last digest sent, within 8 days, else the last 24 hours), to the caller only. Claims no slot, moves no state. */
export async function sendTestDigest(
  userId: string, deps: RunDeps & { accountOfUser(userId: string): Promise<DigestAccount> },
  /**
   * `toEmail`: a staff member viewing the account gets the test at their own address, with what this user may see but WITHOUT any reply text (names, tags
   * and links only): a copy outside AgentWeb should not carry the account's conversations. No mailbox is read for it.
   */
  opts: { toEmail?: string } = {},
): Promise<TestOutcome> {
  const account = await deps.accountOfUser(userId);
  const member = account.members.get(userId);
  if (!member) return { sent: false, code: 'not_a_member' };
  const email = (opts.toEmail ?? (typeof member.email === 'string' ? member.email : '')).trim();
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) return { sent: false, code: 'no_address' };
  if (opts.toEmail === undefined && member.emailUndeliverable === true) return { sent: false, code: 'address_bounced' };
  const [stored, state] = await Promise.all([deps.readConfig(account.scope), deps.readState(account.scope)]);
  const timeZone = stored.config && isValidTimeZone(stored.config.timeZone) ? stored.config.timeZone : 'UTC';
  const now = deps.now();
  const last = Date.parse(state.lastPeriodEnd ?? '');
  const start = Number.isFinite(last) && last < now && now - last <= MAX_PERIOD_MS ? last : now - DAY_MS;
  const admin = canManage(account, userId);
  const staffCopy = opts.toEmail !== undefined;
  const textWanted = (owner: string) => !staffCopy && (admin || owner === userId); // a member's test reads only their own mailbox; a staff copy none
  const collected = await deps.collect(account, start, now, textWanted, now + TEST_COLLECT_BUDGET_MS);
  const visible = await itemsFor(collected, userId, account, deps);
  const items = staffCopy ? visible.map((item) => ({ ...item, snippet: undefined, snippetHidden: undefined })) : visible;
  const built = buildDigestEmail({ items, periodStart: start, periodEnd: now, timeZone, truncated: collected.truncated, readAgain: !!collected.cutShort, portalUrl: deps.portalUrl, test: true, staffCopy });
  const ok = await sendTo({ userId, email }, built, deps, `[replyDigest] test ${scopeKey(account.scope)}`);
  return ok ? { sent: true, items: items.length } : { sent: false, code: 'send_failed' };
}

/** The settings as the portal, Emma and the MCP tool read them. Members and skipped addresses only for someone who may change the settings. */
export async function digestView(userId: string, deps: Pick<RunDeps, 'readConfig' | 'readState' | 'now'> & { accountOfUser(userId: string): Promise<DigestAccount> }, browserTimeZone?: string) {
  const account = await deps.accountOfUser(userId);
  const [stored, state] = await Promise.all([deps.readConfig(account.scope), deps.readState(account.scope)]);
  const manage = canManage(account, userId);
  const config = stored.config ?? defaultConfig(browserTimeZone ?? 'UTC', userId);
  const next = config.enabled && isValidTimeZone(config.timeZone) ? nextSlotAfter(deps.now(), config) : null;
  const emailOf = (id: string) => account.members.get(id)?.email ?? null;
  return {
    scope: account.scope.kind,
    canManage: manage,
    stored: stored.exists,
    storedInvalid: stored.exists && !stored.config,
    enabled: config.enabled,
    weekdays: config.weekdays,
    time: config.time,
    timeZone: config.timeZone,
    timeZoneValid: isValidTimeZone(config.timeZone),
    skipWhenEmpty: config.skipWhenEmpty,
    recipientCount: config.recipientUserIds.length,
    youAreRecipient: config.recipientUserIds.includes(userId),
    nextRunAt: next !== null ? new Date(next).toISOString() : null,
    last: state.lastStatus ? { status: state.lastStatus, at: state.lastSentAt ?? null, sent: state.sent ?? 0, failed: state.failed ?? 0 } : null,
    ...(manage ? {
      recipientUserIds: config.recipientUserIds,
      members: [...account.members.values()].map((m) => ({ userId: m.userId, email: m.email ?? null, name: m.displayName || m.name || null })),
      skipped: (state.skipped ?? []).map((s) => ({ userId: s.userId, email: emailOf(s.userId), why: s.why })),
      optedOutUserIds: (config.optedOutUserIds ?? []).filter((id) => account.members.has(id)),
    } : {}),
  };
}

// ─── Production wiring ──────────────────────────────────────────────────

/**
 * The digest's send, on the app's email service: the one-click unsubscribe headers go in the service's `headers` argument (6th, after cc), never in cc.
 * Exported for its test: a positional slip would silently drop List-Unsubscribe.
 */
export function digestEmailSender(service: Pick<typeof import('./emailService')['emailService'], 'sendEmail'>): RunDeps['sendEmail'] {
  return (to, subject, text, html, headers) => service.sendEmail(to, subject, text, html, undefined, headers);
}

export async function realRunDeps(): Promise<RunDeps & { accountOfUser(userId: string): Promise<DigestAccount>; reconcile(): Promise<void> }> {
  const { settingsService } = await import('./settingsService');
  const { emailService } = await import('./emailService');
  const { canAccessCrmList } = await import('./crmAccessControl');
  const { realCollectDeps } = await import('./replyDigestCollect');
  const { stopUrl } = await import('./replyDigestStopLink');
  const collectDeps = await realCollectDeps();
  const slotName = (scope: DigestScope, slotIso: string) => `reply_digest_slot:${scopeKey(scope)}:${slotIso}`;
  const ttl = () => Math.floor(Date.now() / 1000) + SLOT_TTL_DAYS * 86_400;
  return {
    now: () => Date.now(),
    readConfig, readState, writeState, accountOfScope, accountOfUser,
    claimSlot: (scope, slotIso, value) => settingsService.setSettingIfAbsent(slotName(scope, slotIso), JSON.stringify(value), 'Claim of one scheduled reply digest (sent at most once).', 'system', ttl()),
    markSlot: async (scope, slotIso, value) => { await settingsService.setSetting(slotName(scope, slotIso), JSON.stringify(value), 'Claim of one scheduled reply digest (sent at most once).', 'system', ttl()); },
    collect: (account, since, until, textWanted, deadlineMs) => collectDigest(account, since, until, collectDeps, Date.now, textWanted, deadlineMs),
    reconcile: async () => { console.log('[replyDigest] accounts list re-derived', JSON.stringify(await reconcileAccountsSet())); },
    sendEmail: digestEmailSender(emailService),
    canReadList: (userId, listOwnerId) => canAccessCrmList(userId, { userId: listOwnerId }),
    stopUrl: (scope, userId) => stopUrl(scope, userId),
    portalUrl: process.env.CUSTOMER_FRONTEND_URL || 'https://app.agentweb.pro',
  };
}

/**
 * Every digest (scheduled and test) stops, without a deploy, when either switch is off: the environment variable REPLY_DIGEST_DISABLED (true or 1), or the
 * setting reply_digest_mode = off. Both are read on every tick and every test send. A switch that cannot be read counts as off (fails safe: the next tick
 * reads it again).
 */
export async function digestsSwitchedOff(
  env: NodeJS.ProcessEnv = process.env,
  readMode: () => Promise<{ settingValue?: unknown } | null> = async () => (await import('./settingsService')).settingsService.getSettingConsistent('reply_digest_mode'),
): Promise<boolean> {
  if (/^(1|true|yes|on)$/i.test(String(env.REPLY_DIGEST_DISABLED ?? '').trim())) return true;
  try {
    const s = await readMode();
    return String(s?.settingValue ?? '').trim().toLowerCase() === 'off';
  } catch (error) {
    console.warn('[replyDigest] could not read reply_digest_mode; treating digests as switched off for now:', (error as Error)?.message);
    return true;
  }
}

/** How many accounts one instance works on at once: one slow account (reply text reads take up to a minute) does not hold up the rest. */
export const ACCOUNT_CONCURRENCY = 4;
/** How often an instance re-derives the accounts list from the stored settings (and on its first tick). */
export const RECONCILE_EVERY_MS = 24 * 60 * 60 * 1000;
let running = false;
let lastReconcile = 0;

/** One tick of the scheduler (every 5 minutes, every instance): each enabled account's digest, if due. One account's failure never stops the others. */
export async function runReplyDigestTick(depsIn?: RunDeps & { reconcile?: () => Promise<void> }, switchedOff: () => Promise<boolean> = () => digestsSwitchedOff()): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  if (running) return counts;
  running = true;
  try {
    if (await switchedOff()) return counts;
    const deps = depsIn ?? (await realRunDeps());
    if (deps.reconcile && deps.now() - lastReconcile >= RECONCILE_EVERY_MS) {
      const at = deps.now();
      // Recorded only after a run that worked: a failed one is tried again on the next tick, not a day later.
      await deps.reconcile().then(() => { lastReconcile = at; }, (error) => console.warn('[replyDigest] could not re-derive the accounts list:', (error as Error)?.message));
    }
    const queue = await enabledScopes();
    // A worker is only freed when its account is really done: never more than ACCOUNT_CONCURRENCY at once. Only the reading has a deadline
    // (COLLECT_BUDGET_MS); the visibility checks and the sends are bounded by their own client timeouts, so a slow email service can hold a worker (and this
    // instance's next ticks) until it answers. Other instances carry on, and the slot claim means nothing is sent twice.
    const one = async (scope: DigestScope) => {
      try {
        const outcome = await runScheduledDigest(scope, deps);
        counts[outcome] = (counts[outcome] ?? 0) + 1;
      } catch (error) {
        counts.failed = (counts.failed ?? 0) + 1;
        console.error(`[replyDigest] ${scopeKey(scope)}:`, (error as Error)?.message);
      }
    };
    // A small pool: at most ACCOUNT_CONCURRENCY accounts at a time, each worker taking the next account when it is done.
    await Promise.all(Array.from({ length: Math.min(ACCOUNT_CONCURRENCY, queue.length) }, async () => {
      for (let scope = queue.shift(); scope; scope = queue.shift()) await one(scope);
    }));
  } catch (error) {
    console.error('[replyDigest] tick failed:', (error as Error)?.message);
  } finally {
    running = false;
  }
  if (counts.sent || counts.failed || counts.no_recipients) console.log('[replyDigest] tick', JSON.stringify(counts));
  return counts;
}
