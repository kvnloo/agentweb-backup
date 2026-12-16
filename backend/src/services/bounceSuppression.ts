/**
 * ENG-3401: an address that hard-bounced stays out of every later enrollment, import and send.
 *
 * A bounce that comes back through Resend (routes/webhooks.ts) or an Outlook mailbox (cron/outlookBounceMonitorCron.ts) marks the lead do-not-contact. A bounce found by the
 * drip worker in a connected Gmail or Outlook mailbox used to end only that ENROLLMENT: the lead stayed contactable, so a re-import or a new enrollment of the same
 * address would send to it again. The import path inherits do-not-contact from any row of the same list owner (services/leadImportFollowups.ts), so one marked row is enough there.
 */
import { crmDb } from './db';
import { isDoNotContact } from '../utils/leadContactStatus';

export interface BounceTarget {
  /** The owner of the sequence (and of the mailbox that sent). */
  userId: string;
  /** The enrolled row. Its list may belong to a teammate (org-shared lists), so its owner is swept as well. */
  listId?: string;
  leadId?: string;
}

/**
 * Marks as do-not-contact (reason `bounced`): the enrolled lead itself when it carries the address, and every lead carrying the address (one per list) in the lists of the
 * sequence owner and of the owner of the enrolled list. A step that fails does not stop the others; `failed` counts them so the caller can retry.
 */
export async function suppressBouncedAddress(target: BounceTarget, address: string, note: string): Promise<{ flagged: number; failed: number }> {
  const email = String(address ?? '').trim().toLowerCase();
  if (!target?.userId || !/^[^@\s]+@[^@\s]+$/.test(email)) return { flagged: 0, failed: 0 };
  const now = new Date().toISOString();
  let flagged = 0;
  let failed = 0;
  const marked = new Set<string>();
  const mark = async (listId: string, leadId: string) => {
    await crmDb.updateLead(listId, leadId, {
      contactStatus: 'do-not-contact',
      contactStatusReason: 'bounced',
      contactStatusNote: note,
      contactStatusUpdatedAt: now,
      contactStatusUpdatedBy: 'system',
      unsubscribedFromGroupEmail: true,
      unsubscribedFromGroupEmailAt: now,
    } as any);
    marked.add(`${listId}|${leadId}`);
    flagged++;
  };

  // The enrolled list may belong to a teammate (org-shared). It counts only while the sequence owner still has access to it: an enrollment that outlived the sharing
  // (or the membership) must not write into another person's lists.
  const owners = new Set<string>([target.userId]);
  let enrolledListUsable = !target.listId;
  if (target.listId) {
    try {
      const list: any = await crmDb.getLeadListById(target.listId);
      if (list?.userId && list.userId !== target.userId) {
        if (await crmDb.canOrgMemberAccessList(target.userId, list)) {
          owners.add(list.userId);
          enrolledListUsable = true;
        }
      } else {
        enrolledListUsable = !!list;
      }
    } catch (err) {
      failed++;
      console.error(`[bounceSuppression] could not read list ${target.listId}:`, (err as Error).message);
    }
  }

  // 1. The enrolled row itself: it is the one that will be enrolled again, whoever owns its list.
  if (target.listId && target.leadId && enrolledListUsable) {
    try {
      const row: any = await crmDb.getLeadById(target.listId, target.leadId, { consistentRead: true } as any);
      if (row && String(row.email ?? '').trim().toLowerCase() === email && !isDoNotContact(row)) await mark(target.listId, target.leadId);
    } catch (err) {
      failed++;
      console.error(`[bounceSuppression] could not mark the enrolled lead ${target.leadId}:`, (err as Error).message);
    }
  }

  // 2. Every other row with the address in the lists of the sequence owner and of the owner of the enrolled list.
  const seenLists = new Set<string>();
  for (const owner of owners) {
    let lists: Array<{ listId: string }> = [];
    try {
      lists = ((await crmDb.getLeadListsByUserId(owner)) || []) as Array<{ listId: string }>;
    } catch (err) {
      failed++;
      console.error(`[bounceSuppression] could not read the lists of ${owner}:`, (err as Error).message);
      continue;
    }
    for (const list of lists) {
      if (seenLists.has(list.listId)) continue;
      seenLists.add(list.listId);
      try {
        const lead: any = await crmDb.getLeadByEmail(list.listId, email);
        if (!lead || isDoNotContact(lead) || marked.has(`${list.listId}|${lead.leadId}`)) continue;
        await mark(list.listId, lead.leadId);
      } catch (err) {
        failed++;
        console.error(`[bounceSuppression] could not flag the lead in list ${list.listId}:`, (err as Error).message);
      }
    }
  }
  return { flagged, failed };
}
