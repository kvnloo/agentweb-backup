/**
 * ENG-3401 (AR): classify a Resend inbound email (email.received) after the webhook has been answered, and store the verdict on its event.
 *
 * The webhook does not wait for this: Resend retries a slow answer, and a retry is a duplicate. So the event is first stored without a class, which
 * counts as a reply (dripEngagementExit), and the class is added a moment later. When the message cannot be fetched (Resend down, a timeout) or the write
 * fails, nothing is stored and the reply keeps counting: a person's reply is never lost to a failed read.
 */
import { classifyReply, type ReplyClassification } from './dripInboundReplyClassifier';

export interface ResendReplyClassDeps {
  getReceivedEmailContent(emailId: string): Promise<{ text?: string; html?: string; headers?: Record<string, unknown> } | null>;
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
      deps.getReceivedEmailContent(emailId),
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
      bodyText: typeof content.text === 'string' ? content.text : '',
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
