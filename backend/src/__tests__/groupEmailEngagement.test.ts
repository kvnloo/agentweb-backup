jest.mock('../services/db', () => ({
  ENGAGED_EVENT_KEYWORDS: jest.requireActual('../services/db').ENGAGED_EVENT_KEYWORDS,
  crmDb: { addLeadEngagement: jest.fn() },
}));

import { crmDb } from '../services/db';
import {
  buildGroupEmailSentEngagement,
  hasEngagementForMessage,
  planGroupEmailEngagementBackfill,
  recordGroupEmailSent,
  SentMessageRow,
} from '../services/groupEmailEngagement';

describe('ENG-3214 group email engagements', () => {
  describe('buildGroupEmailSentEngagement', () => {
    it('drops a value that would wrongly raise the lead to engaged (an outbound send is not engagement)', () => {
      const e = buildGroupEmailSentEngagement({
        subject: 'We received your order', senderEmail: 'a@b.com', providerMessageId: 'm1', source: 'group_email', createdAt: '2026-11-01T00:00:00.000Z',
      });
      expect(e.eventType).toBe('email.sent');
      expect(e.eventData).toEqual({ senderEmail: 'a@b.com', providerMessageId: 'm1', source: 'group_email' });
    });
  });

  describe('recordGroupEmailSent', () => {
    it('swallows a write failure so the caller never fails or retries the send', async () => {
      (crmDb.addLeadEngagement as jest.Mock).mockRejectedValueOnce(new Error('dynamo down'));
      const err = jest.spyOn(console, 'error').mockImplementation(() => {});
      await expect(recordGroupEmailSent('list-1', 'lead-1', {
        subject: 'Hi', sender: { email: 'a@b.com', senderProvider: 'resend' }, result: { provider: 'resend', messageId: 're_1' },
      })).resolves.toBeUndefined();
      expect(err).toHaveBeenCalled();
      err.mockRestore();
    });
  });

  describe('planGroupEmailEngagementBackfill', () => {
    const row = (over: Partial<SentMessageRow> = {}): SentMessageRow => ({
      channel: 'email', userId: 'u1', recipients: ['Ada@Test.com'], providerId: 'msg-1', adapter: 'sendAsSender:gmail', sentAt: '2026-11-20T10:00:00.000Z', ...over,
    });
    const leads = () => [
      { leadId: 'L1', email: 'ada@test.com', engagements: [] },
      { leadId: 'L2', email: 'bob@test.com', engagements: [] },
    ];

    it('plans one email.sent per matched lead, dated at the original send', () => {
      const plan = planGroupEmailEngagementBackfill({ rows: [row()], leads: leads(), listId: 'list-1', userId: 'u1' });
      expect(plan.writes).toEqual([{
        listId: 'list-1', leadId: 'L1', email: 'ada@test.com',
        engagement: {
          eventType: 'email.sent',
          eventData: { senderProvider: 'gmail', providerMessageId: 'msg-1', source: 'group_email_backfill' },
          createdAt: '2026-11-20T10:00:00.000Z',
        },
      }]);
    });

    it('is idempotent: a lead already carrying the providerMessageId (from live recording or a prior run) is skipped', () => {
      const first = planGroupEmailEngagementBackfill({ rows: [row()], leads: leads(), listId: 'list-1' });
      const afterFirstRun = leads().map((l) => ({
        ...l,
        engagements: first.writes.filter((w) => w.leadId === l.leadId).map((w) => w.engagement),
      }));
      const second = planGroupEmailEngagementBackfill({ rows: [row()], leads: afterFirstRun, listId: 'list-1' });
      expect(first.writes).toHaveLength(1);
      expect(second.writes).toHaveLength(0);
      expect(second.skippedAlreadyRecorded).toBe(1);
      expect(hasEngagementForMessage(afterFirstRun[0], 'msg-1')).toBe(true);
    });

    it('does not plan the same lead + message twice within one run (duplicate ledger rows)', () => {
      const plan = planGroupEmailEngagementBackfill({ rows: [row(), row()], leads: leads(), listId: 'list-1' });
      expect(plan.writes).toHaveLength(1);
      expect(plan.skippedAlreadyRecorded).toBe(1);
    });

    it('skips rows that are not sendAsSender email sends, lack a message id, or belong to another user', () => {
      const plan = planGroupEmailEngagementBackfill({
        rows: [
          row({ channel: 'linkedin' }),
          row({ adapter: 'resendService' }),
          row({ providerId: undefined }),
          row({ userId: 'someone-else' }),
          row({ recipients: ['stranger@test.com'] }),
        ],
        leads: leads(),
        listId: 'list-1',
        userId: 'u1',
      });
      expect(plan.writes).toHaveLength(0);
      expect(plan.skippedIneligibleRow).toBe(4);
      expect(plan.skippedNoLeadMatch).toBe(1);
    });
  });
});
