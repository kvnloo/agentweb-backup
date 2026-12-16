/**
 * ENG-3401: did a lead reply to, or bounce, the emails a drip enrollment sent from the owner's
 * connected Gmail/Outlook mailbox?
 *
 * Reads only the conversations of the exact messages the enrollment sent, through the sequence
 * owner's own mailbox. Fails closed: if any of them cannot be read or understood, it throws
 * NativeMailCheckDeferredError and the caller must not send.
 */
import type { DripSequence, SequenceEmailSend, SequenceEnrollment, SequenceStep } from './dripSequenceDb';
import type { CrmSender } from './crmSenderTypes';
import { bootstrapEmailProviders, getEmailProvider, type ThreadMessage } from './emailProviderService';
import { classifyInboundReply } from './dripInboundReplyClassifier';

export const NATIVE_MAIL_CHECK_TIMEOUT_MS = 30 * 1000;

export class NativeMailCheckDeferredError extends Error {
  constructor(reason: string) {
    super(`Could not verify replies and bounces in the sending mailbox: ${reason}`);
    this.name = 'NativeMailCheckDeferredError';
  }
}

// ── Bounce classification ──────────────────────────────────────────────────

/**
 * hard: the address cannot receive mail. policy: the receiver refused this sender or message, which
 * says nothing about the address. soft: temporary, or specific to this message. unknown: unreadable.
 */
export type NativeBounceKind = 'hard' | 'policy' | 'soft' | 'unknown';

const POLICY_TEXT = /\b(spam|blocked|block ?list(ed)?|black ?list(ed)?|polic(y|ies)|reputation|dmarc|dkim|spf|unsolicited|not authori[sz]ed)\b/i;
const HARD_TEXT = /\b(user unknown|unknown user|no such (user|recipient|mailbox)|recipient unknown|does(n't| not) exist|address not found|(wasn't|couldn't be|could not be|not) found|invalid recipient|no longer (valid|in use)|account (is )?(disabled|deactivated))\b/i;
const SOFT_TEXT = /\b(mailbox (is )?full|over quota|quota exceeded|temporar(y|ily)|try again later|greylist(ed)?|delivery incomplete|delayed|message too large)\b/i;

function kindOfStatus(code: string): NativeBounceKind | null {
  if (code.startsWith('4.')) return 'soft';
  if (/^5\.7\.|^5\.1\.[78]$/.test(code)) return 'policy'; // 5.1.7/5.1.8 reject the SENDER's address
  if (/^5\.1\.(1|2|3|6|10)$|^5\.2\.1$|^5\.4\.(1|4|310)$/.test(code)) return 'hard';
  if (/^5\.2\.[23]$|^5\.3\.4$/.test(code)) return 'soft'; // full mailbox, message too large
  return null; // generic (5.0.0, 5.5.0 ...): the text decides
}

export function classifyNativeBounce(message: Pick<ThreadMessage, 'subject' | 'bodyText' | 'deliveryStatusText'>): NativeBounceKind {
  // Some bounces append the original mail as text. Its words are ours, not the server's.
  const body = message.bodyText.split(/^-{2,}\s*(?:original message|forwarded message)/im)[0];
  const report = message.deliveryStatusText ?? '';
  const text = `${message.subject}\n${report}\n${body}`.replace(/\u2019/g, "'");

  // The server's own diagnostic outranks a relay's summary Status field, which is often generic.
  const diagnostic = /^diagnostic-code:(.*(?:\r?\n[ \t].*)*)/im.exec(report)?.[1] ?? '';
  for (const source of [diagnostic, report, text]) {
    for (const [code] of source.matchAll(/(?<![\d.])[45]\.\d{1,3}\.\d{1,3}(?!\.?\d)/g)) {
      const kind = kindOfStatus(code);
      if (kind) return kind;
    }
  }
  if (POLICY_TEXT.test(text)) return 'policy';
  if (HARD_TEXT.test(text)) return 'hard';
  if (SOFT_TEXT.test(text)) return 'soft';
  return 'unknown';
}

// ── Conversation evaluation ────────────────────────────────────────────────

const addressOf = (value: string) => (/<([^<>]+)>/.exec(value)?.[1] ?? value).trim().toLowerCase();
const headerOf = (m: ThreadMessage, name: string) => [m.headers[name] ?? ''].flat().join(' ');

/** The addresses a bounce names as failed, where it names any. */
function failedRecipients(m: ThreadMessage): string[] {
  const named = [...(m.deliveryStatusText ?? '').matchAll(/^(?:final|original)-recipient:\s*(?:[\w-]+;)?\s*(\S+)/gim)].map((r) => r[1]);
  return [...headerOf(m, 'x-failed-recipients').split(','), ...named].map(addressOf).filter(Boolean);
}

export interface ThreadVerdict {
  replied: boolean;
  bounce: NativeBounceKind | null;
}

/** Pure: what the conversation of one sent message says about the person it was sent to. */
export function evaluateSentThread(messages: ThreadMessage[], sentTo: string): ThreadVerdict {
  const to = addressOf(sentTo);
  const sent = messages.find((m) => m.isCorrelatedSend);
  if (!sent) throw new Error('the sent message was not found in the conversation');
  const sentMessageId = headerOf(sent, 'message-id').trim();
  const sentAt = sent.receivedAt ? Date.parse(sent.receivedAt) : NaN;
  const bounces: NativeBounceKind[] = [];
  let replied = false;

  for (const m of messages) {
    if (m.isCorrelatedSend || m.fromMailbox) continue;
    if (m.receivedAt && Date.parse(m.receivedAt) < sentAt) continue;

    const { kind } = classifyInboundReply(m);
    if (kind === 'bounce') {
      const failed = failedRecipients(m);
      // e.g. the owner forwarded the thread and THAT copy bounced.
      if (failed.length === 0 || failed.includes(to)) bounces.push(classifyNativeBounce(m));
      continue;
    }
    if (kind === 'auto_reply' || kind === 'out_of_office') continue;

    // 'unknown' (an image-only or bottom-posted reply has no readable new text) still counts: it is
    // not an auto-reply, and stopping is the safe reading. Someone else in the thread counts only
    // when their message answers ours, which covers a lead replying from a second address.
    const answersOurs = !!sentMessageId
      && `${headerOf(m, 'in-reply-to')} ${headerOf(m, 'references')}`.includes(sentMessageId);
    if (addressOf(m.from) === to || answersOurs) replied = true;
  }

  const bounce = (['hard', 'unknown', 'policy', 'soft'] as const).find((k) => bounces.includes(k)) ?? null;
  return { replied, bounce };
}

// ── Mailbox reads ──────────────────────────────────────────────────────────

async function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('mailbox read timed out')), NATIVE_MAIL_CHECK_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface NativeMailCheckDeps {
  resolveStepSender: (step: SequenceStep) => Promise<CrmSender | null>;
}

/**
 * The mailbox messages this enrollment sent. An enrollment already in flight when send ids started
 * being recorded has none stored, so its latest email is looked up in the mailbox by recipient and
 * send time instead.
 */
async function mailboxSends(
  enrollment: SequenceEnrollment,
  sequence: DripSequence,
  deps: NativeMailCheckDeps,
): Promise<SequenceEmailSend[]> {
  if (enrollment.emailSends) return enrollment.emailSends.filter((s) => s.provider !== 'resend');
  if (!enrollment.lastEmailSentAt) return [];

  const lastEmailStep = sequence.steps
    .slice(0, enrollment.currentStep)
    .reverse()
    .find((s) => String(s.channel ?? 'email').trim().toLowerCase() === 'email');
  if (!lastEmailStep) return [];
  const sender = await deps.resolveStepSender(lastEmailStep);
  if (!sender) throw new Error('the sender of the previous email is no longer configured');
  if (sender.senderProvider === 'resend') return [];
  if (!sender.connectedAccountId) throw new Error('the previous sender has no connected account');

  await bootstrapEmailProviders();
  const provider = getEmailProvider(sender.senderProvider);
  if (!provider.findSentMessages) throw new Error(`${sender.senderProvider} cannot look up sent messages`);
  // lastEmailSentAt is stamped just after the send returns.
  const stampedAt = Date.parse(enrollment.lastEmailSentAt);
  const found = await withTimeout(provider.findSentMessages(enrollment.userId, sender.connectedAccountId, {
    to: enrollment.leadEmail,
    from: new Date(stampedAt - 5 * 60 * 1000),
    until: new Date(stampedAt + 60 * 1000),
  }));
  if (found.length !== 1) throw new Error('the previous email could not be uniquely identified in the mailbox');
  return found.map((ref) => ({
    ...ref,
    provider: sender.senderProvider,
    accountId: sender.connectedAccountId,
    to: enrollment.leadEmail,
  }));
}

/**
 * Returns the exit this enrollment has earned, or null when it is verified safe to continue.
 * A reply exits only if the sequence asks for it; a hard bounce always does. Policy and temporary
 * bounces never exit, because the address may be perfectly good.
 */
export async function checkNativeMailbox(
  enrollment: SequenceEnrollment,
  sequence: DripSequence,
  deps: NativeMailCheckDeps,
): Promise<'engagement' | 'bounced' | null> {
  const exitOnReply = !!sequence.exitConditions.onEmailEngagement?.includes('replied');
  let hardBounce = false;
  let problem: string | null = null;

  try {
    for (const send of await mailboxSends(enrollment, sequence, deps)) {
      try {
        if (!send.accountId) throw new Error('the sent email has no mailbox account');
        await bootstrapEmailProviders();
        const provider = getEmailProvider(send.provider);
        if (!provider.getSentThread) throw new Error(`${send.provider} cannot read sent threads`);
        // enrollment.userId is the sequence owner; the account lookup is scoped to them.
        const messages = await withTimeout(provider.getSentThread(enrollment.userId, send.accountId, send));
        const verdict = evaluateSentThread(messages, send.to);

        if (verdict.replied && exitOnReply) return 'engagement';
        if (verdict.bounce === 'hard') hardBounce = true;
        else if (verdict.bounce === 'unknown') problem = 'a bounce could not be classified';
        else if (verdict.bounce) {
          console.warn(`[dripNativeMailCheck] Enrollment ${enrollment.enrollmentId}: ${verdict.bounce} bounce, address not treated as dead`);
        }
      } catch (error) {
        problem = error instanceof Error ? error.message : 'unknown error'; // a later thread may still hold a definite answer
      }
    }
  } catch (error) {
    problem = error instanceof Error ? error.message : 'unknown error';
  }

  if (hardBounce) return 'bounced';
  if (problem) throw new NativeMailCheckDeferredError(problem);
  return null;
}
