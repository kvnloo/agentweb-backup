/**
 * ENG-3401 (AR): classify a Resend inbound email (email.received) after the webhook has been answered, and store the verdict on its event.
 *
 * The webhook does not wait for this: Resend retries a slow answer, and a retry is a duplicate. So the event is first stored without a class, which
 * counts as a reply (dripEngagementExit), and the class is added a moment later. When the message cannot be fetched (Resend down, a timeout) or the write
 * fails, nothing is stored and the reply keeps counting: a person's reply is never lost to a failed read.
 */
import { classifyReply, type ReplyClassification } from './dripInboundReplyClassifier';
import type { ReplyBounce } from './emailEventsDb';
import { replyForAlert } from './lemlistEvents';

/** An html body is cut to this before it is read (a stranger writes it). */
const MAX_HTML = 200 * 1024;

export interface ResendReplyClassDeps {
  /** One API call that yields to sends and is not made after `deadline` (epoch ms) (resendService.getReceivedEmailForClassify). */
  getReceivedEmail(emailId: string, deadline: number): Promise<{ text?: string; html?: string; headers?: Record<string, unknown> } | null>;
  setReplyClass(eventId: string, verdict: ReplyClassification, bounce?: ReplyBounce): Promise<void>;
  /**
   * The connected-mailbox reader's verdict on a delivery report (dripNativeMailCheck.classifyNativeBounceWithBasis), for the recipient `to`. Injected so
   * this module stays light; without it a bounce is stored with kind 'unknown'.
   */
  readBounce?(message: { subject: string; bodyText: string; deliveryStatusText?: string }, to: string): { kind: ReplyBounce['kind'] };
  log(line: string): void;
}

/** How much of a report is read for the addresses it names. */
const MAX_REPORT = 64 * 1024;
const FAILED_RECIPIENT = /^(?:final-recipient|original-recipient)[ \t]*:[ \t]*(?:[\w-]+[ \t]*;[ \t]*)?<?([^\s<>;]{1,254}@[^\s<>;]{1,254})>?/gim;
const plain = (v: string): string => v.trim().replace(/^<|>$/g, '').toLowerCase();

/**
 * What a delivery report says about whom (Opslane run 3279 P2): its kind as the connected-mailbox reader reads it, for the address it came from (the
 * event's leadEmail, the only lead whose enrollment can read it), and the addresses it names as failed. Bounded and never throws.
 */
export function readReplyBounce(
  content: { text?: string; headers?: Record<string, unknown> | null },
  from: string,
  subject: string,
  readBounce: ResendReplyClassDeps['readBounce'],
): ReplyBounce {
  const text = typeof content.text === 'string' ? content.text.slice(0, MAX_REPORT) : '';
  const recipients = new Set<string>();
  for (const m of text.matchAll(FAILED_RECIPIENT)) { recipients.add(plain(m[1])); if (recipients.size >= 10) break; }
  const failedHeader = content.headers && typeof content.headers === 'object'
    ? Object.entries(content.headers).find(([k]) => k.trim().toLowerCase() === 'x-failed-recipients')?.[1] : undefined;
  for (const v of [failedHeader].flat()) {
    if (typeof v !== 'string') continue;
    for (const a of v.slice(0, 2000).split(',')) { const p = plain(a); if (p.includes('@') && recipients.size < 10) recipients.add(p); }
  }
  let kind: ReplyBounce['kind'] = 'unknown';
  if (readBounce) {
    try {
      // A report part inline in the text (Final-Recipient / Action / Status fields) is read as the report; otherwise only the text.
      kind = readBounce({ subject, bodyText: text, deliveryStatusText: /^final-recipient[ \t]*:/im.test(text) ? text : undefined }, from).kind;
    } catch { kind = 'unknown'; }
  }
  return { kind, recipients: [...recipients] };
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
    });
    const fromAddress = plain(/<([^<>]{1,254})>/.exec(typeof data.from === 'string' ? data.from : '')?.[1] ?? (typeof data.from === 'string' ? data.from : ''));
    const bounce = verdict.cls === 'bounce' ? readReplyBounce(content, fromAddress, typeof data.subject === 'string' ? data.subject : '', deps.readBounce) : undefined;
    await deps.setReplyClass(eventId, verdict, bounce);
    if (verdict.cls !== 'human' && verdict.cls !== 'unknown') deps.log(`[ResendReplyClass] ${eventId}: ${verdict.cls} (${verdict.signals.join(',')}); not a reply`);
    return verdict;
  } catch (err) {
    deps.log(`[ResendReplyClass] ${eventId}: not classified (${err instanceof Error ? err.message : String(err)}); the reply counts`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
