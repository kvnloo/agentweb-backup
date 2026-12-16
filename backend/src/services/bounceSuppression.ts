/**
 * ENG-3401: an address that hard-bounced stays out of every later enrollment, import and send.
 *
 * A bounce that comes back through Resend (routes/webhooks.ts) or an Outlook mailbox (cron/outlookBounceMonitorCron.ts) marks the lead do-not-contact. A bounce found by the
 * drip worker in a connected Gmail or Outlook mailbox used to end only that ENROLLMENT: the lead stayed contactable, so a re-import or a new enrollment of the same
 * address would send to it again. The import path inherits do-not-contact from any row of the same owner (services/leadImportFollowups.ts), so one marked row is enough there.
 */
import { crmDb } from './db';
import { isDoNotContact } from '../utils/leadContactStatus';

/** Marks every lead of this owner that carries the address (one per list) as do-not-contact because it bounced. Returns how many were marked; a list that fails does not stop the others. */
export async function suppressBouncedAddress(ownerUserId: string, address: string, note: string): Promise<{ flagged: number; failed: number }> {
  const email = String(address ?? '').trim().toLowerCase();
  if (!ownerUserId || !/^[^@\s]+@[^@\s]+$/.test(email)) return { flagged: 0, failed: 0 };
  const lists = (await crmDb.getLeadListsByUserId(ownerUserId)) || [];
  const now = new Date().toISOString();
  let flagged = 0;
  let failed = 0;
  for (const list of lists as Array<{ listId: string }>) {
    try {
      const lead: any = await crmDb.getLeadByEmail(list.listId, email);
      if (!lead || isDoNotContact(lead)) continue;
      await crmDb.updateLead(list.listId, lead.leadId, {
        contactStatus: 'do-not-contact',
        contactStatusReason: 'bounced',
        contactStatusNote: note,
        contactStatusUpdatedAt: now,
        contactStatusUpdatedBy: 'system',
        unsubscribedFromGroupEmail: true,
        unsubscribedFromGroupEmailAt: now,
      } as any);
      flagged++;
    } catch (err) {
      failed++;
      console.error(`[bounceSuppression] could not flag the lead in list ${list.listId}:`, (err as Error).message);
    }
  }
  return { flagged, failed };
}
