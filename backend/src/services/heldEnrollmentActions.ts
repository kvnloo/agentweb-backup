/**
 * ENG-3401 (B2, design v2.4 PR 3): the owner's two actions on one lead of a sequence, End and Continue, as rules and words. The routes
 * (routes/sequences.ts) and the writes (dripSequenceDb.endEnrollmentByOwner, excuseSend) follow what is here.
 *
 * WHO MAY ACT is decided in one place, `OWNER_ACTION_RULES` below. Design decision D1 (who gets the answer card: list editors, or only the person whose
 * outreach was answered) is still open with the owner. It is about the answer card (B4), not about these actions, whose callers the design names directly:
 * End = the sequence's owner, staff signed in as the customer included (it only stops sending); Continue = the sequence's owner, as a person in the app
 * (section 1.3 personRequest), never staff signed in as them, an agent, a schedule or a share-link visitor. If D1's answer should also widen or narrow these,
 * change OWNER_ACTION_RULES only.
 *
 * Every sentence a customer reads is in ACTION_COPY and needs the owner's approval before it ships.
 */
import type { Request } from 'express';
import { personRequest, type AuthenticatedRequest } from '../middleware/auth';
import type { DripSequence, ExitActor, SequenceEnrollment } from './dripSequenceDb';
import { isMailboxHoldReason } from './mailFailureClass';
import { FALLBACK_MAILBOX_LABEL, LINKEDIN_LABEL } from './mailboxHoldWording';

/** Who may take each action (see the note above on D1). */
export const OWNER_ACTION_RULES = {
  end: { sequenceOwner: true, staffSignedInAsCustomer: true, personOnly: false },
  continue: { sequenceOwner: true, staffSignedInAsCustomer: false, personOnly: true },
} as const;

export type OwnerAction = keyof typeof OWNER_ACTION_RULES;

/** Whether this request may take `action` on a lead of `sequence`; 'forbidden' with a sentence otherwise. */
export function mayAct(action: OwnerAction, req: Request, sequence: Pick<DripSequence, 'userId'>): { ok: true } | { ok: false; message: string } {
  const authReq = req as AuthenticatedRequest;
  const rule = OWNER_ACTION_RULES[action];
  if (rule.sequenceOwner && sequence.userId !== authReq.user?.userId) return { ok: false, message: ACTION_COPY.notYourSequence };
  if (!rule.staffSignedInAsCustomer && authReq.delegateInfo?.isDelegated) return { ok: false, message: ACTION_COPY.personOnly };
  if (rule.personOnly && !personRequest(req)) return { ok: false, message: ACTION_COPY.personOnly };
  return { ok: true };
}

/**
 * Who ended it, for the record (exitCause): staff signed in as the customer -> their own id (as bring-back does); a call an MCP tool made (`_svc`: an agent, a
 * share-link visitor, an outside agent) -> what it was, and no person (it was not the owner's own choice); otherwise the owner, by their id.
 */
export function actorOf(req: Request): { actor: ExitActor; by?: string } {
  const authReq = req as AuthenticatedRequest;
  if (authReq.isSelfCall === true || authReq.isOutsideAgentCall === true) {
    return { actor: authReq.isOutsideAgentCall === true ? 'outside_agent' : authReq.restrictionProfile ? 'share_link_visitor' : 'agent' };
  }
  if (authReq.delegateInfo?.isDelegated && authReq.delegateInfo.adminUserId) return { actor: 'staff', by: authReq.delegateInfo.adminUserId };
  return { actor: 'owner', by: authReq.user.userId };
}

/** The person who continued a lead (Continue is only ever a person signed in as themselves: mayAct('continue')). */
export const personOf = (req: Request): string => (req as AuthenticatedRequest).user.userId;

/** The holds Continue may move past: one sent email that cannot be found, or a delivery notice about it that cannot be read. */
export const CONTINUABLE: Readonly<Record<string, readonly string[]>> = { message_unreadable: ['thread_missing', 'bounce_unclassified'] };
export const isContinuable = (heldReason: unknown, heldDetail: unknown): boolean =>
  typeof heldReason === 'string' && typeof heldDetail === 'string' && Object.prototype.hasOwnProperty.call(CONTINUABLE, heldReason)
  && CONTINUABLE[heldReason].includes(heldDetail);

/** Ids from the path: anything else is answered "not in this sequence" without a read (DynamoDB refuses keys over 2048 bytes; `claim#` rows are not enrollments). */
export const plausibleId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 256 && !id.startsWith('claim#') && !/[\u0000-\u001f]/.test(id);

/** The words for why a lead's sequence already ended, inside "This lead's sequence had already ended (…)". */
const ENDED_BECAUSE: Readonly<Record<string, string>> = {
  replied: 'they replied',
  engagement: 'they replied or engaged',
  unsubscribed: 'they unsubscribed',
  bounced: 'their email bounced',
  completed: 'every step was done',
  completed_no_sends: 'it finished without sending anything',
  converted: 'they converted',
  manual: 'someone ended it',
  not_messageable: "they can't be messaged",
  account_disconnected: 'the account it sent from was disconnected',
  reply_check_unavailable: "their LinkedIn profile couldn't be checked for replies",
};

/** Every customer-facing sentence of these actions [OWNER: needs approval]. */
export const ACTION_COPY = {
  sequenceNotFound: 'Sequence not found',
  notYourSequence: 'Only the owner of this sequence can do this.',
  personOnly: 'Only the owner of this sequence can continue it, signed in as themselves in the app.',
  enrollmentNotFound: "This lead isn't in this sequence.",
  alreadyEnded: (exitReason: unknown): string =>
    `This lead's sequence had already ended (${(typeof exitReason === 'string' && Object.prototype.hasOwnProperty.call(ENDED_BECAUSE, exitReason) && ENDED_BECAUSE[exitReason]) || 'for another reason'}).`,
  endFailed: 'The sequence was not ended for this lead. Try again.',
  holdChanged: 'This lead is no longer on hold for the reason shown. Look at it again before you continue.',
  /** Spec wording for a hold of the wrong class: `{mailbox}` is the held account's label. */
  cannotContinueUntilReadable: (mailbox: string): string => `This lead can't be continued until ${mailbox} can be read again.`,
  cannotContinueNotAnEmail: "This lead can't be continued from here: it isn't waiting on an email we couldn't check.",
  cannotContinueIncompleteRecord: "This lead can't be continued: our record of the email it was sent is incomplete, so it can't be checked for a reply. You can end the sequence for this lead instead.",
  sendKeyMissing: 'Reload the page to see which email this lead is waiting on, then try again.',
  sequenceNotFoundMessage: "This sequence doesn't exist anymore.",
  holdNotIdentified: "We're still finding out which email this is about. Try again in a few minutes.",
  continueFailed: 'The sequence was not continued for this lead. Try again.',
  badRequest: 'Reload the page and try again.',
} as const;

/** The sentence for a Continue refused because of the hold's class. */
export function notContinuableMessage(enrollment: Pick<SequenceEnrollment, 'heldReason' | 'heldDetail' | 'heldAccount'>): string {
  if (!isMailboxHoldReason(enrollment.heldReason)) return ACTION_COPY.cannotContinueNotAnEmail;
  if (enrollment.heldReason === 'reply_record_unavailable') return ACTION_COPY.cannotContinueNotAnEmail;
  if (enrollment.heldDetail === 'send_record_incomplete') return ACTION_COPY.cannotContinueIncompleteRecord; // reconnecting does not fix our own record
  const label = enrollment.heldAccount?.provider === 'linkedin' || enrollment.heldReason === 'linkedin_account_unreadable'
    ? LINKEDIN_LABEL
    : (typeof enrollment.heldAccount?.label === 'string' && enrollment.heldAccount.label) || FALLBACK_MAILBOX_LABEL;
  return ACTION_COPY.cannotContinueUntilReadable(label);
}

/** The state a 409 hands back so the page can show where the lead stands now (never the lead's address or anything beyond the row's own status). */
export function stateOf(e: SequenceEnrollment): Record<string, unknown> {
  return {
    enrollmentId: e.enrollmentId, status: e.status, exitReason: e.exitReason, completedAt: e.completedAt,
    heldReason: e.heldReason, heldDetail: e.heldDetail, heldAt: e.heldAt,
  };
}
