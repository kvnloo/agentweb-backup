/**
 * ENG-2548 (ENG-325 slice): decide which stored email event, if any, exits a
 * drip enrollment — gating opens/clicks on dripEngagementClassifier so link
 * scanners and image proxies no longer exit a lead.
 *
 * Pure: takes the already-fetched emailEvents rows, no I/O. A reply (email.received) counts unless
 * the Resend webhook stored a class saying a machine wrote it (`replyClass` auto_reply or receipt, from
 * dripInboundReplyClassifier, ENG-3401 AR); a reply with no class (not yet read, or the read failed)
 * counts, because a person's reply is never to be lost. A delivery report (`replyClass` bounce) is not a
 * reply, but a dead-address or unreadable report about this lead ends the enrollment as BOUNCED, whatever
 * the sequence asks for, like a hard bounce in the connected mailbox (Opslane run 3279 P2): nothing more
 * goes to that address. A temporary or policy report, or one that names only other recipients, does not. When the send time is unknown
 * the classifier cannot judge the event, so we fall back to the pre-ENG-2548
 * behaviour (the event exits) rather than silently keeping a live lead enrolled.
 */
import { classifyEngagementEvent, ClassifyReason, EngagementEvent } from './dripEngagementClassifier';
import { NOT_A_REPLY, type ReplyClass } from './dripInboundReplyClassifier';
import type { ExitCause } from './dripSequenceDb';

export type EngagementExitCondition = 'opened' | 'clicked' | 'replied';

export interface SuppressedEngagement {
  event: any;
  /** Why an open or click was a machine's, or (for a reply) the class a machine's reply was given. */
  reason: ClassifyReason | ReplyClass;
}

export interface EngagementExitDecision {
  trigger: any | null;
  suppressed: SuppressedEngagement[];
  /** Set with `trigger` when the event that ends the enrollment is a delivery report about this lead: the exit is 'bounced', not 'engagement'. */
  bounced?: true;
}

/**
 * A stored delivery report ends the enrollment (as bounced) when it is about this lead and says the address is dead or cannot be read. `leadEmail`: the
 * address the events were read for. A report written before its detail was stored reads as unknown, and ends it (the safe side: nothing more is sent).
 */
function bounceEndsEnrollment(e: any, leadEmail: string): boolean {
  const detail = e?.replyBounce;
  const kind = typeof detail?.kind === 'string' ? detail.kind : 'unknown';
  const recipients: string[] = Array.isArray(detail?.recipients) ? detail.recipients.filter((r: unknown): r is string => typeof r === 'string') : [];
  const lead = String(leadEmail ?? '').trim().toLowerCase();
  if (recipients.length > 0 && lead && !recipients.some((r) => r.trim().toLowerCase() === lead)) return false; // about someone else
  return kind === 'hard' || kind === 'unknown';
}

function parseSentAt(e: any): number {
  const raw = e?.data?.created_at;
  if (!raw) return NaN;
  // Resend stores e.g. "2026-10-24 07:59:00.123456+00": swap the space for
  // "T" and widen a bare "+HH"/"-HH" offset to "+HH:00" so Date can parse it.
  const iso = String(raw).trim().replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
  return new Date(iso).getTime();
}

function toEngagement(e: any): EngagementEvent | null {
  const type = e?.eventType === 'email.opened' ? 'open' : e?.eventType === 'email.clicked' ? 'click' : null;
  if (!type) return null;
  const detail = e?.data?.click || e?.data?.open || {};
  return {
    type,
    occurredAt: e.createdAt,
    userAgent: detail.userAgent ?? null,
    ip: detail.ipAddress ?? detail.ip ?? null,
    link: detail.link ?? null,
  };
}

export function selectEngagementExitTrigger(
  events: any[],
  enrolledAtMs: number,
  wanted: readonly EngagementExitCondition[],
  opts: { emailEverSent?: boolean; leadEmail?: string } = {},
): EngagementExitDecision {
  const suppressed: SuppressedEngagement[] = [];
  const inWindow = events.filter((e) => {
    const at = e?.createdAt ? new Date(e.createdAt).getTime() : NaN;
    return Number.isFinite(at) && at > enrolledAtMs;
  });
  const engagements = inWindow.map(toEngagement);

  for (let i = 0; i < inWindow.length; i++) {
    const e = inWindow[i];
    if (e.eventType === 'email.received' && e?.replyClass === 'bounce') {
      if (bounceEndsEnrollment(e, opts.leadEmail ?? e?.leadEmail)) return { trigger: e, suppressed, bounced: true };
      suppressed.push({ event: e, reason: 'bounce' });
      continue;
    }
    if (wanted.includes('replied') && e.eventType === 'email.received') {
      if (NOT_A_REPLY.has(e?.replyClass)) { suppressed.push({ event: e, reason: e.replyClass }); continue; }
      return { trigger: e, suppressed };
    }
    const isOpen = wanted.includes('opened') && e.eventType === 'email.opened';
    const isClick = wanted.includes('clicked') && e.eventType === 'email.clicked';
    if (!isOpen && !isClick) continue;

    // Opens/clicks are only attributable to this sequence if it has sent this lead an
    // email, and the engaged email was sent after enrollment. The events lookup is keyed
    // on domain + lead only, so without this an open of an unrelated email exits the lead.
    if (opts.emailEverSent === false) continue;
    const sentAt = parseSentAt(e);
    if (Number.isFinite(sentAt) && sentAt < enrolledAtMs) continue;

    if (!Number.isFinite(sentAt)) return { trigger: e, suppressed }; // cannot classify: legacy behaviour

    const priorEvents = engagements.filter((x, j): x is EngagementEvent => j !== i && x !== null);
    const result = classifyEngagementEvent({ ...(engagements[i] as EngagementEvent), sentAt, priorEvents });
    if (result.human) return { trigger: e, suppressed };
    suppressed.push({ event: e, reason: result.reason });
  }
  return { trigger: null, suppressed };
}

/**
 * The cause an exit on a person's reply records (`exitCause: { cause: 'reply' }`), so an `engagement` exit can be told from an open or a click later. `extra`: the stop
 * the reply wrote, when it wrote one (its kind and time).
 */
export function replyExitCause(extra: Partial<Pick<ExitCause, 'stopAt' | 'stopKind' | 'channel'>> = {}): ExitCause {
  return { cause: 'reply', at: new Date().toISOString(), ...extra };
}

/** The cause of an engagement exit triggered by this stored event: `reply` for an inbound reply (email.received), `open` or `click` for those. */
export function exitCauseOfTrigger(trigger: { eventType?: unknown } | null | undefined): ExitCause | undefined {
  switch (trigger?.eventType) {
    case 'email.received': return replyExitCause();
    case 'email.opened': return { cause: 'open', at: new Date().toISOString() };
    case 'email.clicked': return { cause: 'click', at: new Date().toISOString() };
    default: return undefined;
  }
}
