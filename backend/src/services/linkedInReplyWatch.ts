/**
 * ENG-3261: notice a LinkedIn reply to a sequence within a quarter of an hour, also after its last step, when the sequence worker no longer looks.
 *
 * For every LinkedIn account that wrote to somebody from a sequence with a connection-request step: list its conversations of the last day (one call a run), and
 * read only those of people being watched. A reply ends the enrollment, goes on the contact's timeline and is told to the owner once. Read-only on LinkedIn.
 * Nothing is stored between runs: the window overlaps, every write can be repeated, and the alert has a claim, so restarts and a second instance are harmless.
 */
import { dripSequenceDb, type DripSequence, type SequenceEnrollment } from './dripSequenceDb';
import { accountToRead, findLinkedInReply, type LinkedInReply } from './dripLinkedInReply';
import { backingOffMs, newMemberIdCache, type MemberIdCache } from './dripLinkedInReads';
import { linkedInOutreachService } from './linkedInOutreachService';
import { settingsService } from './settingsService';
import { replyExitCause } from './dripEngagementExit';

export const LINKEDIN_REPLY_WATCH_SETTING = 'linkedin_reply_watch_mode';
/** Conversations that moved in the last day are looked at; a run comes every 15 minutes, so a day covers any outage we would not notice. */
export const REPLY_WATCH_WINDOW_MS = 24 * 60 * 60 * 1000;
/** An invitation can be accepted, and answered, weeks later. */
const WATCHED_FOR_MS = 30 * 24 * 60 * 60 * 1000;

export interface WatchedConversation { enrollment: SequenceEnrollment; sequence: DripSequence }
export interface ReplyWatchResult { read: number; replies: number; alerts: number; failed: number }

/** On unless the app setting says "off" (`PUT /api/settings/linkedin_reply_watch_mode`). Any other value, or a failed read, is off too. */
export async function isLinkedInReplyWatchOn(): Promise<boolean> {
  try {
    const setting = await settingsService.getSettingConsistent(LINKEDIN_REPLY_WATCH_SETTING);
    return !setting || String(setting.settingValue ?? '').trim().toLowerCase() === 'on';
  } catch (error) {
    console.warn('[linkedInReplyWatch] The setting could not be read; treated as off:', (error as Error).message);
    return false;
  }
}

/** Who is watched, by owner and account. */
export async function watchedConversations(): Promise<Map<string, WatchedConversation[]>> {
  const groups = new Map<string, WatchedConversation[]>();
  const from = new Date(Date.now() - WATCHED_FOR_MS).toISOString();
  for (const sequence of await dripSequenceDb.getSequencesThatInvite(from)) {
    if (sequence.exitConditions?.onLinkedInReply !== true) continue;
    for (const enrollment of await dripSequenceDb.listWatchedLinkedInEnrollments(sequence.sequenceId, from)) {
      if (!enrollment.linkedInAccountId || !enrollment.linkedInProviderId || enrollment.linkedInReplyAt) continue;
      // Watched for 30 days from our last LinkedIn contact with them: a send, or finding them already connected or invited (not from the enrolment).
      const last = [enrollment.lastLinkedInSentAt, enrollment.linkedInWatchFrom].filter((t): t is string => !!t).sort().pop() ?? enrollment.enrolledAt;
      if (last < from) continue;
      const key = `${enrollment.userId}|${enrollment.linkedInAccountId}`;
      groups.set(key, [...(groups.get(key) ?? []), { enrollment, sequence }]);
    }
  }
  return groups;
}

/** `seen`: conversations read without finding a reply, by enrollment and time of the last message; they are read again only when they move. */
export async function watchAccount(watched: WatchedConversation[], seen: Set<string>, memberIds: MemberIdCache = newMemberIdCache()): Promise<ReplyWatchResult> {
  const result: ReplyWatchResult = { read: 0, replies: 0, alerts: 0, failed: 0 };
  const accountId = await accountToRead(watched[0].enrollment, watched[0].sequence, true, memberIds);
  if (!accountId) return result; // signed out: the owner is told of that elsewhere
  // LinkedIn refused the account a moment ago: nothing is read on it for the hour. The worker holds every send on it meanwhile, so no reply is missed for good.
  if (backingOffMs(accountId) > 0) return result;
  for (const chat of await linkedInOutreachService.listRecentChats(accountId, Date.now() - REPLY_WATCH_WINDOW_MS)) {
    for (const { enrollment, sequence } of watched) {
      const mark = `${enrollment.enrollmentId}|${chat.timestamp}`;
      if (enrollment.linkedInProviderId !== chat.attendee_provider_id || seen.has(mark)) continue;
      try {
        result.read++;
        const reply = await findLinkedInReply(enrollment, sequence, null, { id: chat.id, type: chat.type }, memberIds); // the conversation that moved, read directly
        if (reply) {
          result.replies++;
          if (await handleReply(enrollment, sequence, reply)) result.alerts++;
        }
        seen.add(mark);
      } catch (error) {
        result.failed++;
        console.error(`[linkedInReplyWatch] Enrollment ${enrollment.enrollmentId}:`, (error as Error)?.message);
      }
    }
  }
  return result;
}

/** Every step can be repeated. The enrollment is marked last, so a run that fails half-way is finished by the next one. True when the owner was told. */
async function handleReply(enrollment: SequenceEnrollment, sequence: DripSequence, reply: LinkedInReply): Promise<boolean> {
  const { userId, listId, leadId, enrollmentId } = enrollment;
  const current = await dripSequenceDb.getEnrollment(enrollmentId);
  // The reply came after the person had been through every step: the alert says they finished it. Any other end (a reply, an opt-out, a bounce, removed
  // by hand) reads "stopped". Judged before this run changes anything.
  const sequenceEnded = current?.status === 'completed';
  if (current?.status === 'active') await dripSequenceDb.exitEnrollment(enrollmentId, 'engagement', undefined, undefined, replyExitCause({ channel: 'linkedin' })); // a reply, recorded as one

  const { crmDb } = await import('./db');
  const [list, lead] = await Promise.all([crmDb.getLeadListById(listId), crmDb.getLeadById(listId, leadId, { consistentRead: true })]) as [any, any];
  let told = false;
  if (list && lead) {
    if (lead.linkedin) {
      // The row the contact panel writes when it syncs the conversation: same id, so it is never there twice.
      const { emailEventsDb } = await import('./emailEventsDb');
      await emailEventsDb.addLinkedInMessageEvent({
        eventId: `linkedin_msg_${reply.provider_id}`, emailDomain: `linkedin-${listId}`, leadEmail: String(lead.linkedin).toLowerCase(), eventType: 'linkedin.message.received',
        text: reply.text ?? null, timestamp: reply.timestamp, senderId: enrollment.linkedInProviderId as string, messageProviderId: reply.provider_id,
      });
    }
    // One alert per person and day: several messages, several sequences and several instances are one reply to the owner.
    if (await dripSequenceDb.claimLinkedInReplyAlert(userId, enrollment.linkedInProviderId as string)) {
      try {
        const { leadListAlertService } = await import('./leadListAlertService');
        await leadListAlertService.notifyLeadListOwnerIfConfigured(list, lead, 'email.received', { source: 'linkedin', replyText: reply.text ?? undefined, campaign: sequence.name, ...(sequenceEnded ? { sequenceEnded: true } : {}) }, new Date(reply.timestamp).toISOString());
        told = true;
      } catch (error) {
        await dripSequenceDb.releaseLinkedInReplyAlert(userId, enrollment.linkedInProviderId as string);
        throw error;
      }
    }
  }
  await dripSequenceDb.markLinkedInReply(enrollmentId, reply.timestamp);
  return told;
}
