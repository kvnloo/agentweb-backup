/**
 * ENG-3401: a mailbox's daily sending limit applies to a DIRECT send too (Emma's email tool and POST /api/emma/email), not only to sequence sends.
 *
 * The limit is set per sender in the CRM sender settings (`dailyLimit`, `warmupStartedAt`); 0 means sending from that mailbox is paused. Sequence sends
 * reserve a slot in senderUsageTracker before dispatch (sendAsSender). Direct sends called the mailbox provider straight away, so a paused mailbox
 * (all six of Keensight's, 2026-12-17) still sent whatever Emma was asked to send. This reserves from the SAME counter, atomically, before a
 * direct send, so both paths share one daily total per mailbox.
 *
 * Who can reach it: Emma (in-app, including unattended runs) and an API or agent caller of /api/emma/email, always for the account owner's own
 * mailboxes. What it writes: one slot of the owner's per-sender daily counter. Strict by default: when the sender settings cannot be read, the send is
 * refused (the limit cannot be checked). A mailbox that is not a configured sender has no limit to apply and is unchanged (documented).
 */
import { loadSenderConfig } from './crmSenderService';
import type { CrmSender } from './crmSenderTypes';
import { effectiveDailyLimit, SenderDailyLimitExceededError } from './senderUsageTracker';
import { senderUsageTracker } from './senderUsageTrackerFactory';

export type DirectSendRefusal = { status: 429 | 503; code: 'mailbox_daily_limit' | 'mailbox_limit_unverified'; message: string };

const same = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' && typeof b === 'string' && a.trim() !== '' && a.trim().toLowerCase() === b.trim().toLowerCase();

/** The configured senders that ARE this mailbox (by its address or its connected account id). */
export function sendersForMailbox(senders: CrmSender[], accountId: unknown): CrmSender[] {
  return senders.filter((s) => same(s.email, accountId) || same(s.connectedAccountId, accountId));
}

/**
 * Reserves one send from the mailbox's daily limit, or says why the send must not happen. Call it AFTER every other refusal (do-not-contact, the
 * outreach gate), right before dispatch, so a refused send never uses a slot. Like sequence sends, a slot is not given back after a dispatch is
 * attempted (a failure does not prove nothing went out).
 */
export async function reserveDirectSend(
  ownerUserId: string,
  accountId: unknown,
  deps: { load?: typeof loadSenderConfig; tracker?: Pick<typeof senderUsageTracker, 'reserveSend'>; now?: Date } = {},
): Promise<DirectSendRefusal | null> {
  let senders: CrmSender[];
  try {
    senders = (await (deps.load ?? loadSenderConfig)(ownerUserId))?.senders ?? [];
  } catch {
    return { status: 503, code: 'mailbox_limit_unverified', message: "Not sent: could not check this mailbox's daily sending limit, so nothing was sent. Try again shortly." };
  }
  // The strictest limit of every configured sender that is this mailbox (two entries for one mailbox must not double its allowance).
  let chosen: { sender: CrmSender; limit: number } | null = null;
  for (const sender of sendersForMailbox(senders, accountId)) {
    const limit = effectiveDailyLimit(sender, deps.now);
    if (limit !== null && (!chosen || limit < chosen.limit)) chosen = { sender, limit };
  }
  if (!chosen) return null; // no limit configured for this mailbox: unchanged
  try {
    await (deps.tracker ?? senderUsageTracker).reserveSend(ownerUserId, chosen.sender.id, chosen.limit);
    return null;
  } catch (error) {
    if (error instanceof SenderDailyLimitExceededError) {
      const mailbox = chosen.sender.email;
      return {
        status: 429,
        code: 'mailbox_daily_limit',
        message: chosen.limit === 0
          ? `Not sent: sending from ${mailbox} is paused (its daily limit is 0 in the CRM sender settings). Nothing was sent. Do not try another mailbox to get around it; tell the user.`
          : `Not sent: ${mailbox} has reached its daily sending limit (${chosen.limit} a day). Nothing was sent. It resets at midnight UTC; do not try another mailbox to get around it, tell the user.`,
      };
    }
    return { status: 503, code: 'mailbox_limit_unverified', message: "Not sent: could not check this mailbox's daily sending limit, so nothing was sent. Try again shortly." };
  }
}
