/**
 * ENG-3401: a mailbox's daily sending limit applies to a DIRECT send too (Emma's email tool and POST /api/emma/email), not only to sequence sends.
 *
 * The limit is set per sender in the CRM sender settings (`dailyLimit`, `warmupStartedAt`); 0 means sending from that mailbox is paused. Sequence sends
 * reserve a slot in senderUsageTracker before dispatch (sendAsSender). Direct sends called the mailbox provider straight away, so a paused mailbox
 * (all six of Keensight's, 2026-12-17) still sent whatever Emma was asked to send. This reserves from the SAME counter, atomically, before a
 * direct send: one slot per recipient (a sequence send is one recipient per slot), so a list in to/cc/bcc cannot step past the limit.
 *
 * Who can reach it: Emma (in-app, including unattended runs) and an API or agent caller of /api/emma/email, always for the account owner's own
 * mailboxes. What it writes: slots of the owner's per-sender daily counter. Strict by default: sender settings that cannot be read, that have the
 * wrong shape, or a limit that is not a whole number refuse the send (the limit cannot be checked). A mailbox that is not a configured mailbox
 * sender (Gmail or Outlook entry) has no limit to apply: a direct send from it is unchanged. sendAsSender uses the same rule, and refuses such a mailbox.
 */
import { addressesOf } from './contactGuard';
import { isMailboxSender, normalizeSenderConfig, senderSettingName } from './crmSenderService';
import type { CrmSender, CrmSenderConfig } from './crmSenderTypes';
import { settingsService } from './settingsService';
import { effectiveDailyLimit, SenderDailyLimitExceededError } from './senderUsageTracker';
import { senderUsageTracker } from './senderUsageTrackerFactory';

export type DirectSendRefusal = { status: 429 | 503; code: 'mailbox_daily_limit' | 'mailbox_limit_unverified'; message: string };

const UNVERIFIED: DirectSendRefusal = {
  status: 503,
  code: 'mailbox_limit_unverified',
  message: "Not sent: could not check this mailbox's daily sending limit, so nothing was sent. Try again shortly.",
};

const isWholeNumber = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

const same = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' && typeof b === 'string' && a.trim() !== '' && a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The sender settings, read consistently, and REFUSING what cannot be read (the shared loader turns a corrupt value into "no senders", which for a
 * limit would mean "no limit"). No settings at all is an empty list (nothing configured, nothing to limit).
 */
export async function loadSenderConfigStrict(userId: string): Promise<CrmSenderConfig & { rawSenders?: any[] }> {
  const setting = await settingsService.getSettingConsistent(senderSettingName(userId));
  if (!setting?.settingValue) return { senders: [], defaultSenderId: null, defaultLinkedInAccountId: null, rawSenders: [] };
  const raw = JSON.parse(setting.settingValue); // throws on a corrupt value: the caller refuses (no mailbox's limit can be known)
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || (raw.senders !== undefined && !Array.isArray(raw.senders))) {
    throw new Error('Sender settings have an unexpected shape');
  }
  // The raw entries are kept: the shared normalizer drops a limit that is not a number (a "0" string would become "no limit"), so the limit of the
  // mailbox being sent from is checked on its raw entry. Another sender's bad entry does not stop this mailbox.
  return { ...normalizeSenderConfig(raw), rawSenders: Array.isArray(raw.senders) ? raw.senders : [] };
}

/**
 * The configured MAILBOX senders (Gmail/Outlook entries) that are this mailbox, by its address or its connected account id, plus any entry that shares
 * an address or account id with one of those: a direct send may name the mailbox by address and a sequence by account id, and both must see one set.
 */
export function sendersForMailbox(senders: CrmSender[], accountId: unknown): CrmSender[] {
  const mailboxes = senders.filter((s) => isMailboxSender(s));
  const keys = (s: CrmSender): unknown[] => [s.email, s.connectedAccountId];
  let found = mailboxes.filter((s) => keys(s).some((k) => same(k, accountId)));
  for (;;) {
    const next = mailboxes.filter((s) => found.includes(s) || found.some((f) => keys(f).some((a) => keys(s).some((b) => same(a, b)))));
    if (next.length === found.length) return found;
    found = next;
  }
}

/**
 * The ONE daily counter of a mailbox with these entries: the smallest entry id, whatever the limits are. It must not depend on the limits: if it were
 * the strictest entry's id, editing a limit mid-day could move the mailbox to another entry's unused counter and hand it a second day's allowance.
 * A mailbox with a single entry keeps that entry's id, so its count of today carries on.
 */
export function mailboxCounterId(entries: CrmSender[]): string {
  return entries.map((s) => s.id).reduce((a, b) => (b < a ? b : a));
}

/** How many daily slots a send to these recipients costs: one per distinct person across to, cc and bcc (at least one). */
export function recipientSlots(recipients: unknown[]): number {
  // The guard's reader also returns the part after an apostrophe (o'brien@ is looked up as brien@ too): that reading is not a second person.
  const read = new Set(recipients.flatMap((r) => addressesOf(r)));
  const tails = new Set<string>(); // looked up, not compared pair by pair: a recipient text may hold tens of thousands of addresses
  for (const a of read) for (let i = a.indexOf("'"); i !== -1; i = a.indexOf("'", i + 1)) tails.add(a.slice(i + 1));
  const people = [...read].filter((a) => !tails.has(a)).length;
  // ...but a real second recipient can look like such a tail (o'neil@x and neil@x): also count the written pieces that hold an address, and take the higher.
  const pieces = new Set(recipients.flatMap((r) => (Array.isArray(r) ? r.flat(Infinity) : [r])).filter((r): r is string => typeof r === 'string')
    .flatMap((r) => r.split(/[,;]/)).map((p) => p.trim().toLowerCase()).filter((p) => p.includes('@'))).size;
  return Math.max(1, Math.floor(Math.max(people, pieces)) || 1);
}

/** The outcome of reserveMailboxSends. `limit` refusals carry what a message needs; nothing was reserved in any refusal. */
export type MailboxReservation =
  | { ok: true; reserved: number; counterId?: string; limit?: number }
  | { ok: false; reason: 'limit'; limit: number; mailbox: string; needed: number; counterId: string }
  | { ok: false; reason: 'unverified'; detail: string };

/**
 * ENG-3401: THE rule for a mailbox's daily limit, used by every send from a connected Gmail/Outlook mailbox: a direct send (reserveDirectSend) and
 * every send through sendAsSender (sequences, group email, CRM lead send/reply, Emma's sender tools). Read FRESH at each send, from the sender
 * settings of `ownerUserId` (the user whose settings hold the mailbox: the caller passes the same user it resolved the sender from):
 * - strict settings (loadSenderConfigStrict: consistent read; unreadable or wrong shape refuses),
 * - every MAILBOX entry that is this mailbox counts, and the strictest limit applies (a second entry with no limit does not lift it),
 * - a limit on one of those entries that is set but not a whole number refuses (a stored "0" must not read as no limit),
 * - `floor` (the sender entry the caller was handed, possibly a snapshot from before a change) is a ceiling too: the result is never weaker than it,
 * - one counter per mailbox (mailboxCounterId), so a direct send and a sequence or group send of one mailbox draw from the same daily total,
 * - one slot per distinct recipient; a partial reservation is given back when a later slot is refused (nothing was dispatched).
 * No limit configured anywhere: { ok: true, reserved: 0 } and no counter is touched (unchanged legacy behaviour).
 */
export async function reserveMailboxSends(
  ownerUserId: string,
  accountId: unknown,
  recipients: unknown[],
  deps: {
    load?: typeof loadSenderConfigStrict;
    tracker?: Pick<typeof senderUsageTracker, 'reserveSend' | 'releaseSend'>;
    now?: Date;
    floor?: CrmSender;
  } = {},
): Promise<MailboxReservation> {
  let senders: CrmSender[];
  let rawSenders: any[];
  try {
    const loaded = await (deps.load ?? loadSenderConfigStrict)(ownerUserId);
    senders = loaded.senders;
    rawSenders = (loaded as { rawSenders?: any[] }).rawSenders ?? senders;
  } catch {
    return { ok: false, reason: 'unverified', detail: 'the sender settings could not be read' };
  }
  const entries = sendersForMailbox(senders, accountId);
  // The mailbox of the handed entry must still be in the owner's settings (any entry of it): a mailbox sender deleted after the caller
  // resolved it (a background group send that was running) is not sent from on an old copy.
  if (deps.floor && entries.length === 0) {
    return { ok: false, reason: 'unverified', detail: 'this sender is no longer in the sender settings' };
  }
  // A limit on THIS mailbox's entry that is set but is not a whole number cannot be read as a limit: refuse rather than guess (a "0" string must not
  // mean unlimited). Checked on the raw stored entry, since the normalizer drops it; by position, since ids can be missing or repeated.
  if (senders.some((s, i) => { const limit = (rawSenders[i] ?? s).dailyLimit; return entries.includes(s) && limit != null && !isWholeNumber(limit); })) {
    return { ok: false, reason: 'unverified', detail: "this mailbox's daily limit in the sender settings is not a whole number" };
  }
  // The strictest limit of every entry that is this mailbox (two entries for one mailbox must not double its allowance).
  let chosen: { sender: CrmSender; limit: number } | null = null;
  for (const sender of entries) {
    const limit = effectiveDailyLimit(sender, deps.now);
    if (limit !== null && (!chosen || limit < chosen.limit)) chosen = { sender, limit };
  }
  if (deps.floor) {
    const floorLimit = effectiveDailyLimit(deps.floor, deps.now);
    if (floorLimit !== null && (floorLimit < 0 || !Number.isSafeInteger(floorLimit))) {
      return { ok: false, reason: 'unverified', detail: "this sender's daily limit is not a whole number" };
    }
    if (floorLimit !== null && (!chosen || floorLimit < chosen.limit)) chosen = { sender: chosen?.sender ?? deps.floor, limit: floorLimit };
  }
  if (!chosen) return { ok: true, reserved: 0 }; // no limit configured for this mailbox: unchanged
  const needed = recipientSlots(recipients);
  const counterId = mailboxCounterId(entries); // never empty here: a limit came from an entry, or from `floor`, which needs one
  const mailbox = chosen.sender.email ?? deps.floor?.email ?? String(accountId ?? '');
  if (needed > chosen.limit) return { ok: false, reason: 'limit', limit: chosen.limit, mailbox, needed, counterId };
  const tracker = deps.tracker ?? senderUsageTracker;
  const reserved: string[] = [];
  try {
    for (let i = 0; i < needed; i++) reserved.push(await tracker.reserveSend(ownerUserId, counterId, chosen.limit));
    return { ok: true, reserved: needed, counterId, limit: chosen.limit };
  } catch (error) {
    // Nothing was dispatched: give back what this call took, then refuse.
    for (const day of reserved) await tracker.releaseSend(ownerUserId, counterId, day).catch(() => undefined);
    return error instanceof SenderDailyLimitExceededError
      ? { ok: false, reason: 'limit', limit: chosen.limit, mailbox, needed, counterId }
      : { ok: false, reason: 'unverified', detail: "this mailbox's sending counter could not be updated" };
  }
}

/**
 * Reserves one slot per recipient from the mailbox's daily limit, or says why the send must not happen. Call it AFTER every other refusal
 * (do-not-contact, the outreach gate, preparing the body), right before dispatch, so a refused send never uses a slot. A partial reservation is given
 * back when a later slot is refused (nothing was dispatched). Like sequence sends, slots are not given back after a dispatch is attempted.
 */
export async function reserveDirectSend(
  ownerUserId: string,
  accountId: unknown,
  recipients: unknown[],
  deps: { load?: typeof loadSenderConfigStrict; tracker?: Pick<typeof senderUsageTracker, 'reserveSend' | 'releaseSend'>; now?: Date } = {},
): Promise<DirectSendRefusal | null> {
  const r = await reserveMailboxSends(ownerUserId, accountId, recipients, deps);
  if (r.ok) return null;
  if (r.reason === 'unverified') return UNVERIFIED;
  return {
    status: 429,
    code: 'mailbox_daily_limit',
    message: r.limit === 0
      ? `Not sent: sending from ${r.mailbox} is paused (its daily limit is 0 in the CRM sender settings). Nothing was sent. Do not try another mailbox to get around it; tell the user.`
      : `Not sent: ${r.mailbox} does not have ${r.needed} send${r.needed === 1 ? '' : 's'} left today (its limit is ${r.limit} a day). Nothing was sent. It resets at midnight UTC; do not try another mailbox or split the send to get around it, tell the user.`,
  };
}
