/**
 * ENG-3401: reads the replies a connected Gmail mailbox received and finds the people who answered an email it sent with a request to stop. Runs beside the bounce sweep
 * (cron/gmailBounceMonitorCron). What counts as proof and as a request is decided in optOutReply; here: the reply cites an email THIS mailbox sent (exact Message-ID, SENT label) and its
 * author is a recipient of that email. The headers are read first; the body is fetched only for a reply that passed every other check. Mode `detect` only counts.
 * Logs carry counts and Gmail message ids, never an address or text.
 */
import { suppressAddress } from './bounceSuppression';
import type { IEmailService, ThreadMessage } from './emailProviderService';
import { isPersonalMail, isSenderAuthenticated, readOptOut, senderOf } from './optOutReply';
import type { ReplyOptOutMode } from './replyOptOutMode';

export interface GmailOptOutSweepResult {
  /** New messages whose headers were read. */
  scanned: number;
  /** Authenticated replies, by a recipient, to an email this mailbox sent. */
  replies: number;
  /** Replies that are a request to stop. */
  optOuts: number;
  /** Replies with opt-out words that were not understood as a request: left for a person. */
  unclear: number;
  /** Leads marked do-not-contact (mode `mark` only). */
  flagged: number;
  /** Messages whose reading or marking failed: looked at again by the next run. */
  failed: number;
}

type Provider = Pick<IEmailService, 'listInboundHeaders' | 'getInboundMessage' | 'getSentRecipients'>;

const SEEN_LIMIT = 50_000;
/** A reply may be ahead of the Sent search index: one that cites an email not found yet is looked at again until it is this old. */
const YOUNG_MS = 30 * 60 * 1000;

/** The Message-IDs a reply cites, the one it answers first. */
export const citedMessageIds = (m: Pick<ThreadMessage, 'headers'>): string[] => {
  const raw = [m.headers['in-reply-to'] ?? '', m.headers['references'] ?? ''].map((v) => [v].flat().join(' ').slice(0, 8000)).join(' ');
  return [...new Set([...raw.matchAll(/<([^<>\s]{1,300})>/g)].map((r) => r[1]))].slice(0, 5);
};

export async function sweepGmailOptOuts(
  userId: string,
  accountId: string,
  provider: Provider,
  opts: { after: Date; mode: Exclude<ReplyOptOutMode, 'off'>; seen: Set<string>; max?: number; /** No new message is begun after this time (ms). */ deadline?: number },
): Promise<GmailOptOutSweepResult> {
  const result: GmailOptOutSweepResult = { scanned: 0, replies: 0, optOuts: 0, unclear: 0, flagged: 0, failed: 0 };
  if (!provider.listInboundHeaders || !provider.getInboundMessage || !provider.getSentRecipients) return result;
  // The mode is part of the key: what `detect` only counted is read again after a switch to `mark`.
  const keyOf = (id: string) => `${opts.mode}|${userId}|${accountId}|${id}`;
  const inbound = await provider.listInboundHeaders(userId, accountId, { after: opts.after, max: opts.max, skip: (id) => opts.seen.has(keyOf(id)) });
  for (const head of inbound) {
    if (opts.deadline !== undefined && Date.now() > opts.deadline) break;
    result.scanned++;
    try {
      const refs = citedMessageIds(head);
      const sender = senderOf(head);
      if (refs.length === 0 || !sender || !isPersonalMail(head) || !isSenderAuthenticated(head.authenticationResults, sender)) { opts.seen.add(keyOf(head.id)); continue; }

      let foundSent = false;
      let isRecipient = false;
      for (const ref of refs) {
        const sent = await provider.getSentRecipients(userId, accountId, ref);
        if (!sent) continue;
        foundSent = true;
        if (sent.recipients.includes(sender)) { isRecipient = true; break; }
      }
      if (!isRecipient) {
        const young = !foundSent && Date.now() - (Date.parse(head.receivedAt ?? '') || 0) < YOUNG_MS;
        if (!young) opts.seen.add(keyOf(head.id));
        continue;
      }

      const reply = await provider.getInboundMessage(userId, accountId, head.id);
      if (reply.id !== head.id || senderOf(reply) !== sender || !isPersonalMail(reply)) { opts.seen.add(keyOf(head.id)); continue; }
      result.replies++;
      const reading = readOptOut(reply.bodyText, reply.from);
      if (reading === 'unclear') result.unclear++;
      if (reading === 'opt_out') {
        result.optOuts++;
        if (opts.mode === 'mark') {
          const { flagged, failed } = await suppressAddress({ userId }, sender, {
            reason: 'opted-out', note: `Asked to unsubscribe in a reply to an email sent from a connected Gmail mailbox (message ${reply.id})`, askedAt: reply.receivedAt,
          });
          result.flagged += flagged;
          if (failed > 0) { result.failed++; continue; } // not remembered: the next run tries again
        }
      }
      opts.seen.add(keyOf(head.id));
    } catch (error) {
      result.failed++;
      console.error(`[gmailOptOutSweep] message ${head.id} of user ${userId}:`, (error as Error).name);
    }
  }
  for (const key of opts.seen) { if (opts.seen.size <= SEEN_LIMIT) break; opts.seen.delete(key); } // oldest first
  return result;
}
