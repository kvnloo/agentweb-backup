/**
 * ENG-3401 (AR): classify a Resend inbound email (email.received) after the webhook has been answered, and store the verdict on its event.
 *
 * The webhook does not wait for this: Resend retries a slow answer, and a retry is a duplicate. So the event is first stored without a class, which
 * counts as a reply (dripEngagementExit), and the class is added a moment later. When the message cannot be fetched (Resend down, a timeout) or the write
 * fails, nothing is stored and the reply keeps counting: a person's reply is never lost to a failed read.
 */
import { classifyReply, type ReplyClassification } from './dripInboundReplyClassifier';
import { replyForAlert } from './lemlistEvents';

/** An html body is cut to this before it is read (a stranger writes it). */
const MAX_HTML = 200 * 1024;

export interface ResendReplyClassDeps {
  /** One API call that yields to sends and is not made after `deadline` (epoch ms) (resendService.getReceivedEmailForClassify). */
  getReceivedEmail(emailId: string, deadline: number): Promise<{ text?: string; html?: string; headers?: Record<string, unknown> } | null>;
  setReplyClass(eventId: string, verdict: ReplyClassification): Promise<void>;
  log(line: string): void;
}

/** The longest the fetch may take before the reply is left to count as one. */
export const RESEND_CLASSIFY_TIMEOUT_MS = 20_000;

/** Never throws. Returns the stored verdict, or null when none was stored. */
export async function classifyResendReply(
  eventId: string,
  data: { email_id?: unknown; from?: unknown; subject?: unknown },
  deps: ResendReplyClassDeps,
  timeoutMs = RESEND_CLASSIFY_TIMEOUT_MS,
): Promise<ReplyClassification | null> {
  const emailId = typeof data.email_id === 'string' ? data.email_id : '';
  if (!emailId) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const content = await Promise.race([
      deps.getReceivedEmail(emailId, Date.now() + timeoutMs),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), timeoutMs); }),
    ]);
    if (!content) {
      deps.log(`[ResendReplyClass] ${eventId}: content unavailable; the reply counts`);
      return null;
    }
    const verdict = classifyReply({
      headers: content.headers && typeof content.headers === 'object' ? content.headers : null,
      from: typeof data.from === 'string' ? data.from : '',
      subject: typeof data.subject === 'string' ? data.subject : '',
      // An html-only message: the person's own words above the quoted part (the same reading the reply alerts use), so an html-only "Read:" is a receipt
      // only when it holds nothing of the person's own.
      bodyText: typeof content.text === 'string' && content.text.trim() ? content.text : typeof content.html === 'string' ? (replyForAlert(content.html.slice(0, MAX_HTML)) ?? '') : '',
      // Our sent subject is not known here, so only a label at the start of theirs counts (dripInboundReplyClassifier, rule 5).
      subjectScope: 'unknown',
    });
    await deps.setReplyClass(eventId, verdict);
    if (verdict.cls !== 'human' && verdict.cls !== 'unknown') deps.log(`[ResendReplyClass] ${eventId}: ${verdict.cls} (${verdict.signals.join(',')}); not a reply`);
    return verdict;
  } catch (err) {
    deps.log(`[ResendReplyClass] ${eventId}: not classified (${err instanceof Error ? err.message : String(err)}); the reply counts`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
