import { crmDb, ENGAGED_EVENT_KEYWORDS } from './db';
import type { SendAsSenderResult } from './sendAsSender';

/**
 * ENG-3214: a CRM group-email send is recorded on the lead as an engagement so the
 * "Latest Signal" column (contactDedupService.pickLastContact → latestEventType) shows it.
 *
 * Dotted like every other lead engagement ('email.received', 'email.opened', 'status.changed');
 * the customer portal already renders 'email.sent' as "Email sent <n>d ago".
 */
export const GROUP_EMAIL_SENT_EVENT = 'email.sent';

export type GroupEmailEngagementSource = 'group_email' | 'group_email_backfill';

export interface GroupEmailSentEngagement {
  eventType: typeof GROUP_EMAIL_SENT_EVENT;
  eventData: Record<string, string>;
  createdAt: string;
}

// db.ts raises the lead's isEngaged flag when an engagement's eventType or serialised eventData
// contains one of ENGAGED_EVENT_KEYWORDS. An outbound send is not engagement, so a value that
// happens to contain one (a subject like "We received your order") is dropped, not stored.
function mentionsEngagement(value: string): boolean {
  const lower = value.toLowerCase();
  return ENGAGED_EVENT_KEYWORDS.some((k) => lower.includes(k));
}

export function buildGroupEmailSentEngagement(input: {
  subject?: string;
  senderEmail?: string;
  senderProvider?: string;
  providerMessageId?: string;
  threadId?: string;
  source: GroupEmailEngagementSource;
  createdAt: string;
}): GroupEmailSentEngagement {
  const eventData: Record<string, string> = {};
  const fields: Array<[string, string | undefined]> = [
    ['subject', input.subject],
    ['senderEmail', input.senderEmail],
    ['senderProvider', input.senderProvider],
    ['providerMessageId', input.providerMessageId],
    ['threadId', input.threadId],
    ['source', input.source],
  ];
  for (const [key, value] of fields) {
    if (typeof value !== 'string' || !value) continue;
    if (mentionsEngagement(value)) continue;
    eventData[key] = value;
  }
  return { eventType: GROUP_EMAIL_SENT_EVENT, eventData, createdAt: input.createdAt };
}

/**
 * Records one successful group-email send on the lead. Never throws: the email already went
 * out, so a failed write must not fail, retry or re-send it — it is logged and dropped.
 */
export async function recordGroupEmailSent(
  listId: string,
  leadId: string,
  input: {
    subject: string;
    sender: { email: string; senderProvider: string };
    result: SendAsSenderResult | undefined;
  },
): Promise<void> {
  try {
    await crmDb.addLeadEngagement(listId, leadId, buildGroupEmailSentEngagement({
      subject: input.subject,
      senderEmail: input.sender.email,
      senderProvider: input.result?.provider ?? input.sender.senderProvider,
      providerMessageId: input.result?.messageId,
      threadId: input.result?.threadId,
      source: 'group_email',
      createdAt: new Date().toISOString(),
    }));
  } catch (err: any) {
    console.error(`[ENG-3214] Could not record group email send on lead ${listId}/${leadId}:`, err?.message || err);
  }
}

/** True when the lead already carries an engagement for this provider message id. */
export function hasEngagementForMessage(lead: any, providerMessageId: string): boolean {
  const engagements = Array.isArray(lead?.engagements) ? lead.engagements : [];
  return engagements.some((e: any) => String(e?.eventData?.providerMessageId ?? '') === providerMessageId);
}

// ── Backfill planning (scripts/backfill-group-email-engagements.ts) ─────────────────────────────

/** The subset of an AW-SentMessages row (sentMessageShadow.recordSuccessfulSend) the backfill reads. */
export interface SentMessageRow {
  channel?: string;
  userId?: string;
  recipients?: string[];
  providerId?: string;
  adapter?: string;
  sentAt?: string;
}

export interface PlannedEngagementWrite {
  listId: string;
  leadId: string;
  email: string;
  engagement: GroupEmailSentEngagement;
}

export interface BackfillPlan {
  writes: PlannedEngagementWrite[];
  skippedAlreadyRecorded: number;
  skippedNoLeadMatch: number;
  skippedIneligibleRow: number;
}

const SEND_AS_SENDER_ADAPTER_PREFIX = 'sendAsSender:';

function bareEmail(addr: unknown): string {
  const s = String(addr || '').trim();
  const m = s.match(/<([^>]+)>/);
  return (m ? m[1] : s).trim().toLowerCase();
}

/**
 * Pure: which email.sent engagements to append for a set of ledger rows and one list's leads.
 * Only email rows written by sendAsSender (the group-email path) with a provider message id are
 * used — the id is the idempotency key, so a row without one is skipped rather than risk a
 * duplicate on re-run. A lead that already has an engagement with the same providerMessageId is
 * skipped, which makes re-running the backfill (or running it over live-recorded sends) a no-op.
 */
export function planGroupEmailEngagementBackfill(input: {
  rows: SentMessageRow[];
  leads: any[];
  listId: string;
  userId?: string;
}): BackfillPlan {
  const leadsByEmail = new Map<string, any[]>();
  for (const lead of input.leads) {
    const email = bareEmail(lead?.email);
    if (!email || !lead?.leadId) continue;
    const bucket = leadsByEmail.get(email) ?? [];
    bucket.push(lead);
    leadsByEmail.set(email, bucket);
  }

  const plan: BackfillPlan = { writes: [], skippedAlreadyRecorded: 0, skippedNoLeadMatch: 0, skippedIneligibleRow: 0 };
  const planned = new Set<string>();

  for (const row of input.rows) {
    const providerId = typeof row.providerId === 'string' ? row.providerId.trim() : '';
    const eligible = row.channel === 'email'
      && typeof row.adapter === 'string' && row.adapter.startsWith(SEND_AS_SENDER_ADAPTER_PREFIX)
      && !!providerId
      && !!row.sentAt
      && (!input.userId || row.userId === input.userId);
    if (!eligible) {
      plan.skippedIneligibleRow++;
      continue;
    }
    for (const recipient of row.recipients ?? []) {
      const email = bareEmail(recipient);
      const leads = leadsByEmail.get(email);
      if (!leads) {
        plan.skippedNoLeadMatch++;
        continue;
      }
      for (const lead of leads) {
        const key = `${lead.leadId}|${providerId}`;
        if (planned.has(key) || hasEngagementForMessage(lead, providerId)) {
          plan.skippedAlreadyRecorded++;
          continue;
        }
        planned.add(key);
        plan.writes.push({
          listId: input.listId,
          leadId: lead.leadId,
          email,
          engagement: buildGroupEmailSentEngagement({
            senderProvider: row.adapter!.slice(SEND_AS_SENDER_ADAPTER_PREFIX.length),
            providerMessageId: providerId,
            source: 'group_email_backfill',
            createdAt: row.sentAt!,
          }),
        });
      }
    }
  }
  return plan;
}
