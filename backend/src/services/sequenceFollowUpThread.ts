/**
 * A sequence follow-up that says "Re:" must really be a reply, or it is a misleading subject line (CAN-SPAM). This decides, per email step, whether the
 * step goes out as a reply in the thread of the lead's previous email from this enrollment, and with which subject.
 *
 * Threaded when the enrollment's last recorded send went to the same address from the same mailbox (same provider and connected account), the provider
 * can tell us what a reply to it needs (IEmailService.getReplyThread: Gmail), and the step's subject is empty or the same subject (a leading "Re:"/"Fwd:"
 * aside). The subject is then "Re: <the original subject>".
 *
 * Otherwise the step is a new email, and any leading "Re:"/"Fw:"/"Fwd:" is removed from its subject so it never poses as a reply: the first step, a step
 * with a subject of its own, an enrollment whose earlier sends were not recorded, a changed mailbox or lead address, a message that is gone, a lookup that
 * failed or took too long, and every Outlook and custom-domain (Resend) sender (see below).
 *
 * Outlook: Graph's sendMail sets no In-Reply-To or References (only x- headers), and a reply created from the sent item needs Mail.ReadWrite, which
 * connected Outlook accounts are not asked for (Graph's /reply on the sent item is the candidate, untested here). Custom domain (Resend): the send answers
 * with Resend's own id only; the Message-ID it sent would need a second call (GET /emails/:id) per step, which is not built. Both get the honest
 * fallback until a real reply path exists for them.
 *
 * A step with an empty subject that cannot be threaded takes the subject of the nearest earlier email step that has one (rendered the same way, markers
 * removed), so it is never sent with an empty subject line when the sequence has a subject to give it.
 *
 * Never throws: the worst case is a new email with a plain subject.
 */
import type { CrmSender } from './crmSenderTypes';
import type { SequenceEmailSend } from './dripSequenceDb';
import { bootstrapEmailProviders, getEmailProvider, type ReplyThread } from './emailProviderService';
import { substituteVariables } from '../utils/emailVariables';

export const FOLLOW_UP_LOOKUP_TIMEOUT_MS = 10 * 1000;

/** Leading reply/forward markers, repeated or mixed ("RE: Fwd: re:"). */
const REPLY_PREFIX = /^\s*(?:(?:re|fwd?)\s*(?:\[\d+\])?\s*:\s*)+/i;

/** The subject without any leading "Re:"/"Fw:"/"Fwd:" markers. */
export function stripReplyPrefix(subject: string): string {
  return String(subject ?? '').replace(REPLY_PREFIX, '').trim();
}

export interface FollowUpPlan {
  subject: string;
  replyThread?: ReplyThread;
}

/**
 * The subject and threading for a step, given the reply target found (if any). Pure.
 * Threaded only when the original subject is known and the step's subject is empty or that subject; anything else is a new email.
 */
export function planFollowUpSubject(stepSubject: string, target: ReplyThread | null | undefined): FollowUpPlan {
  const own = stripReplyPrefix(stepSubject);
  const original = target ? stripReplyPrefix(target.subject) : '';
  if (target && original && (own === '' || own.toLowerCase() === original.toLowerCase())) {
    return { subject: `Re: ${original}`, replyThread: target };
  }
  return { subject: own };
}

const sameAddress = (a: string | undefined, b: string): boolean => String(a ?? '').trim().toLowerCase() === b.trim().toLowerCase();

/** The send a follow-up would answer: the enrollment's last recorded send to this address from this very mailbox, when its provider can thread. */
export function previousSendForThread(sends: SequenceEmailSend[] | undefined, sender: Pick<CrmSender, 'senderProvider' | 'connectedAccountId'>, recipient: string): SequenceEmailSend | null {
  if (sender.senderProvider !== 'gmail' || !sender.connectedAccountId || !Array.isArray(sends)) return null;
  for (let i = sends.length - 1; i >= 0; i--) {
    const s = sends[i];
    if (!s || s.provider !== sender.senderProvider || s.accountId !== sender.connectedAccountId || !sameAddress(s.to, recipient)) continue;
    return s.messageId ? s : null; // the last one to this address from this mailbox, or none: never an older one past it
  }
  return null;
}

export interface FollowUpDeps {
  lookup?: (userId: string, send: SequenceEmailSend, signal: AbortSignal) => Promise<ReplyThread | null>;
  loadSteps?: (sequenceId: string) => Promise<unknown>;
  timeoutMs?: number;
}

/** The subject of the nearest email step before `stepNumber` that has one, rendered with the lead's fields and stripped of markers; '' when none. */
export function earlierStepSubject(steps: unknown, stepNumber: number, msgVars: Record<string, any>): string {
  if (!Array.isArray(steps) || !Number.isFinite(stepNumber)) return '';
  const earlier = steps
    .filter((s: any) => s && typeof s === 'object' && String(s.channel ?? 'email').trim().toLowerCase() !== 'linkedin' && Number(s.stepNumber) < stepNumber)
    .sort((a: any, b: any) => Number(b.stepNumber) - Number(a.stepNumber));
  for (const s of earlier) {
    const subject = stripReplyPrefix(substituteVariables(String((s as any).subject ?? ''), msgVars));
    if (subject) return subject;
  }
  return '';
}

async function defaultLoadSteps(sequenceId: string): Promise<unknown> {
  const { dripSequenceDb } = await import('./dripSequenceDb');
  return (await dripSequenceDb.getSequence(sequenceId))?.steps;
}

/** An unthreaded step left with an empty subject takes the earlier step's subject (see the header). A failed read leaves it as it is. */
async function withFallbackSubject(plan: FollowUpPlan, input: { enrollmentId: string; sequenceId?: string; stepNumber?: number; msgVars?: Record<string, any> }, deps: FollowUpDeps): Promise<FollowUpPlan> {
  if (plan.subject || plan.replyThread || !input.sequenceId || input.stepNumber === undefined) return plan;
  try {
    const subject = earlierStepSubject(await (deps.loadSteps ?? defaultLoadSteps)(input.sequenceId), Number(input.stepNumber), input.msgVars ?? {});
    return subject ? { subject } : plan;
  } catch (error) {
    console.warn(`[sequenceFollowUp] Enrollment ${input.enrollmentId}: could not read the sequence for a subject (${(error as Error)?.name ?? 'Error'}); the step's empty subject stays`);
    return plan;
  }
}

async function defaultLookup(userId: string, send: SequenceEmailSend, signal: AbortSignal): Promise<ReplyThread | null> {
  await bootstrapEmailProviders();
  const provider = getEmailProvider(send.provider);
  if (!provider.getReplyThread || !send.accountId) return null;
  return provider.getReplyThread(userId, send.accountId, send, signal);
}

/**
 * The subject to send and, when the step can be a real reply, the thread to send it in. `userId` is the sequence owner (the mailbox's account owner, as
 * for the send itself). Logs carry ids only, never an address or a subject.
 */
export async function planFollowUp(
  input: {
    userId: string; enrollmentId: string; sends?: SequenceEmailSend[]; sender: Pick<CrmSender, 'senderProvider' | 'connectedAccountId'>; recipient: string; stepSubject: string;
    /** For the empty-subject fallback: the sequence, this step's number and the lead's merge fields. */
    sequenceId?: string; stepNumber?: number; msgVars?: Record<string, any>;
  },
  deps: FollowUpDeps = {},
): Promise<FollowUpPlan> {
  return withFallbackSubject(await threadPlan(input, deps), input, deps);
}

async function threadPlan(
  input: { userId: string; enrollmentId: string; sends?: SequenceEmailSend[]; sender: Pick<CrmSender, 'senderProvider' | 'connectedAccountId'>; recipient: string; stepSubject: string },
  deps: FollowUpDeps,
): Promise<FollowUpPlan> {
  const previous = previousSendForThread(input.sends, input.sender, input.recipient);
  if (!previous) return planFollowUpSubject(input.stepSubject, null);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const target = await Promise.race([
      (deps.lookup ?? defaultLookup)(input.userId, previous, controller.signal),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => { controller.abort(); resolve(null); }, deps.timeoutMs ?? FOLLOW_UP_LOOKUP_TIMEOUT_MS);
      }),
    ]);
    if (!target) console.log(`[sequenceFollowUp] Enrollment ${input.enrollmentId}: previous email ${previous.messageId} not found or timed out; sending as a new email`);
    return planFollowUpSubject(input.stepSubject, target);
  } catch (error) {
    console.warn(`[sequenceFollowUp] Enrollment ${input.enrollmentId}: could not read previous email ${previous.messageId} (${(error as Error)?.name ?? 'Error'}); sending as a new email`);
    return planFollowUpSubject(input.stepSubject, null);
  } finally {
    clearTimeout(timer);
  }
}
