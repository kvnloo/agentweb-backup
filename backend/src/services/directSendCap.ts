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
 * sender (Gmail or Outlook entry) has no limit to apply and is unchanged.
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

/** The configured MAILBOX senders (Gmail/Outlook entries) that are this mailbox, by its address or its connected account id. */
export function sendersForMailbox(senders: CrmSender[], accountId: unknown): CrmSender[] {
  return senders.filter((s) => isMailboxSender(s) && (same(s.email, accountId) || same(s.connectedAccountId, accountId)));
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
  let senders: CrmSender[];
  let rawSenders: any[];
  try {
    const loaded = await (deps.load ?? loadSenderConfigStrict)(ownerUserId);
    senders = loaded.senders;
    rawSenders = (loaded as { rawSenders?: any[] }).rawSenders ?? senders;
  } catch {
    return UNVERIFIED;
  }
  const entries = sendersForMailbox(senders, accountId);
  // A limit on THIS mailbox's entry that is set but is not a whole number cannot be read as a limit: refuse rather than guess (a "0" string must not
  // mean unlimited). Checked on the raw stored entry, since the normalizer drops it.
  const rawById = new Map(rawSenders.filter((r) => r && typeof r === 'object' && typeof r.id === 'string').map((r) => [r.id, r]));
  if (entries.some((s) => { const r = rawById.get(s.id) ?? s; return r.dailyLimit != null && !isWholeNumber(r.dailyLimit); })) return UNVERIFIED;
  // The strictest limit of every entry that is this mailbox (two entries for one mailbox must not double its allowance).
  let chosen: { sender: CrmSender; limit: number } | null = null;
  for (const sender of entries) {
    const limit = effectiveDailyLimit(sender, deps.now);
    if (limit !== null && (!chosen || limit < chosen.limit)) chosen = { sender, limit };
  }
  if (!chosen) return null; // no limit configured for this mailbox: unchanged
  // One slot per distinct recipient across to, cc and bcc.
  // The guard's reader also returns the part after an apostrophe (o'brien@ is looked up as brien@ too): that reading is not a second person.
  const read = new Set(recipients.flatMap((r) => addressesOf(r)));
  const people = [...read].filter((a) => ![...read].some((b) => b !== a && b.endsWith(`'${a}`))).length;
  // ...but a real second recipient can look like such a tail (o'neil@x and neil@x): also count the written pieces that hold an address, and take the higher.
  const pieces = new Set(recipients.flatMap((r) => (Array.isArray(r) ? r.flat(Infinity) : [r])).filter((r): r is string => typeof r === 'string')
    .flatMap((r) => r.split(/[,;]/)).map((p) => p.trim().toLowerCase()).filter((p) => p.includes('@'))).size;
  const recipientCount = Math.max(people, pieces);
  const mailbox = chosen.sender.email;
  const refusal = (limit: number): DirectSendRefusal => ({
    status: 429,
    code: 'mailbox_daily_limit',
    message: limit === 0
      ? `Not sent: sending from ${mailbox} is paused (its daily limit is 0 in the CRM sender settings). Nothing was sent. Do not try another mailbox to get around it; tell the user.`
      : `Not sent: ${mailbox} does not have ${Math.max(1, recipientCount)} send${recipientCount === 1 ? '' : 's'} left today (its limit is ${limit} a day). Nothing was sent. It resets at midnight UTC; do not try another mailbox or split the send to get around it, tell the user.`,
  });
  const needed = Math.max(1, Math.floor(recipientCount) || 1);
  if (needed > chosen.limit) return refusal(chosen.limit);
  const tracker = deps.tracker ?? senderUsageTracker;
  const reserved: string[] = [];
  try {
    for (let i = 0; i < needed; i++) reserved.push(await tracker.reserveSend(ownerUserId, chosen.sender.id, chosen.limit));
    return null;
  } catch (error) {
    // Nothing was dispatched: give back what this call took, then refuse.
    for (const day of reserved) await tracker.releaseSend(ownerUserId, chosen.sender.id, day).catch(() => undefined);
    return error instanceof SenderDailyLimitExceededError ? refusal(chosen.limit) : UNVERIFIED;
  }
}
