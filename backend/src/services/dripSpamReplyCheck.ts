/**
 * ENG-3401: a reply that Gmail filed in the sending mailbox's Spam is never seen by the drip worker's mailbox check (dripNativeMailCheck reads the
 * sent conversation and searches `-in:spam`), so the sequence kept writing to someone who had answered.
 *
 * This module is a LAST-MOMENT, FAIL-OPEN VETO on one email step, kept apart from everything the mailbox check does:
 *  - it is asked only right before a step that main would SEND goes out (after every check, exit, hold and cap of main ran and let it through),
 *    only when the sequence ends on a reply, and only for a step sent through a Gmail mailbox;
 *  - it makes its own Gmail calls (one `in:spam` list per mailbox that sent this enrollment's recorded Gmail emails; headers only), under its own
 *    short deadline, and never touches the mailbox check's state (no mailbox marked down, no hold, no failure noted);
 *  - any error, timeout or missing message is "nothing found": the step is sent exactly as main sends it;
 *  - it never writes anything (no stop, no do-not-contact, no opt-out): those paths keep rejecting Spam.
 *
 * A Spam message proves the lead replied only when ALL hold (provenSpamReply):
 *  - it answers one of OUR recorded sends of this enrollment exactly: answeredMessageId (In-Reply-To, or the last References id when there is no
 *    In-Reply-To) equals that send's Message-ID, case-sensitive, never a substring;
 *  - exactly one plainly written From address, equal to the address that send went to;
 *  - Google's own Authentication-Results ties it to the lead's domain (isSenderAuthenticated, the rule the inbox opt-out uses);
 *  - the shared classifier does not drop it (not a bounce, an automatic reply or a receipt).
 * Logs carry the enrollment id and Gmail ids only, never an address or text.
 */
import type { SequenceEmailSend, SequenceEnrollment } from './dripSequenceDb';
import type { ThreadMessage } from './emailProviderService';
import { classifyReply, NOT_A_REPLY } from './dripInboundReplyClassifier';
import { plainMailbox } from './strictAddress';
import { answeredMessageId } from './gmailOptOutSweep';
import { isSenderAuthenticated, senderOf } from './optOutReply';

/** The whole check, every Gmail call of it, ends within this; past it the step is sent as main sends it. */
export const SPAM_REPLY_CHECK_TIMEOUT_MS = 10 * 1000;
/** At most this many Spam messages from the lead are read per mailbox (the newest). */
export const SPAM_REPLY_LIST_MAX = 10;

/** The Gmail reads this check needs (gmailService.listSpamFrom / getMessageHeaders). Both read headers only and may throw. */
export interface SpamReplyMailbox {
  listSpamFrom(userId: string, accountId: string, query: { from: string; after: Date; max: number }, signal?: AbortSignal): Promise<ThreadMessage[]>;
  getMessageHeaders(userId: string, accountId: string, messageId: string, signal?: AbortSignal): Promise<ThreadMessage>;
}

/** One of our recorded sends, as the proof needs it: its Message-ID (without brackets), its subject, and the address it went to. */
export interface OurSend { messageId: string; subject: string; to: string }

export interface ProvenSpamReply {
  /** Gmail id of the Spam message. */
  spamId: string;
  /** Gmail id of our send it answers. */
  answersSendId: string;
}

const MESSAGE_ID = /^[^<>\s]{1,300}$/;
const header = (m: ThreadMessage, name: string) => [m.headers?.[name] ?? ''].flat().join(' ');
/** As evaluateSentThread reads our subject for the classifier: `Re:`/`Fwd:` prefixes and a gateway's `[EXTERNAL]` tag are not part of it. */
const baseSubject = (subject: string) => subject.replace(/^\s*(?:(?:re|fw|fwd|aw|sv|antw)\s*:\s*|\[(?:ext(?:ernal)?\b|caution\b|warning\b)[^\]]{0,30}\]\s*)+/i, '').trim().toLowerCase();

/**
 * Pure: the one of `sends` that the Spam message `m` proves the lead answered, or null. `own`: the sending mailbox's address (its own mail is never a reply).
 * Never throws (a message that cannot be read proves nothing).
 */
export function provenSpamReply(m: ThreadMessage, sends: OurSend[], own?: string): OurSend | null {
  try {
    if (!m.labelIds?.includes('SPAM') || m.fromMailbox) return null;
    const answered = answeredMessageId(m);
    if (!answered) return null;
    const send = sends.find((s) => MESSAGE_ID.test(s.messageId) && s.messageId === answered);
    if (!send) return null;
    const lead = plainMailbox(send.to);
    if (!lead) return null;
    const from = senderOf(m);
    if (from !== lead) return null;
    if (own && from === plainMailbox(own)) return null;
    if (!isSenderAuthenticated(m.authenticationResults, lead)) return null;
    if (NOT_A_REPLY.has(classifyReply({ ...m, ourSubject: baseSubject(send.subject) }).cls)) return null;
    return send;
  } catch {
    return null;
  }
}

/** Gmail mailbox sends of this enrollment, grouped by the mailbox that sent them. */
function gmailSendsByAccount(enrollment: SequenceEnrollment): Map<string, SequenceEmailSend[]> {
  const out = new Map<string, SequenceEmailSend[]>();
  for (const s of Array.isArray(enrollment.emailSends) ? enrollment.emailSends : []) {
    if (!s || s.provider !== 'gmail' || !s.accountId || !s.messageId || !plainMailbox(s.to)) continue;
    out.set(s.accountId, [...(out.get(s.accountId) ?? []), s]);
  }
  return out;
}

async function defaultMailbox(): Promise<SpamReplyMailbox> {
  const { gmailService } = await import('./gmailService');
  return gmailService;
}

/**
 * Whether the lead answered one of this enrollment's recorded Gmail sends with a reply Gmail filed in Spam (proof: provenSpamReply).
 * Never throws: any error, a timeout (SPAM_REPLY_CHECK_TIMEOUT_MS for the whole check) or a missing message returns null, logged as a count.
 */
export async function findProvenSpamReply(
  enrollment: SequenceEnrollment,
  opts: { mailbox?: SpamReplyMailbox; timeoutMs?: number } = {},
): Promise<ProvenSpamReply | null> {
  const tag = `[dripSpamReplyCheck] Enrollment ${enrollment.enrollmentId}:`;
  const byAccount = gmailSendsByAccount(enrollment);
  if (byAccount.size === 0) return null;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), opts.timeoutMs ?? SPAM_REPLY_CHECK_TIMEOUT_MS); });
  const work = (async (): Promise<ProvenSpamReply | null> => {
    const mailbox = opts.mailbox ?? (await defaultMailbox());
    const after = new Date(Date.parse(enrollment.enrolledAt) || 0);
    const listed: string[] = [];
    for (const [accountId, sends] of byAccount) {
      const own = accountId.includes('@') ? accountId : undefined;
      for (const to of new Set(sends.map((s) => plainMailbox(s.to)!))) {
        const found = await mailbox.listSpamFrom(enrollment.userId, accountId, { from: to, after, max: SPAM_REPLY_LIST_MAX }, controller.signal);
        if (found.length === 0) continue;
        listed.push(...found.map((m) => m.id));
        // Our sends to this address, as the proof needs them (read only when the lead has mail in Spam at all).
        const ours: Array<OurSend & { id: string }> = [];
        for (const s of sends.filter((x) => plainMailbox(x.to) === to)) {
          const sent = await mailbox.getMessageHeaders(enrollment.userId, accountId, s.messageId, controller.signal);
          ours.push({ id: s.messageId, messageId: header(sent, 'message-id').trim().replace(/^<|>$/g, ''), subject: sent.subject ?? '', to: s.to });
        }
        for (const m of found) {
          const send = provenSpamReply(m, ours, own) as (OurSend & { id: string }) | null;
          if (send) return { spamId: m.id, answersSendId: send.id };
        }
      }
    }
    if (listed.length) console.log(`${tag} spamListed=${listed.length} (${listed.join(',')}) proven=0`);
    return null;
  })();
  try {
    const result = await Promise.race([work, timeout]);
    if (result === 'timeout') {
      controller.abort();
      work.catch(() => undefined); // it ends on its own; its outcome no longer matters
      console.warn(`${tag} Spam check timed out; the step goes on as without it`);
      return null;
    }
    if (result) console.log(`${tag} spamReplyProven=${result.spamId} answers=${result.answersSendId}`);
    return result;
  } catch (err) {
    console.warn(`${tag} Spam check failed (${(err as Error)?.name ?? 'Error'}); the step goes on as without it`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
