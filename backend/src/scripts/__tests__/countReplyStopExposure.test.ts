/** ENG-3401: the read-only count of what the reply stop changes prints counts only. */
import { countExposure } from '../count-reply-stop-exposure';

const NOW = Date.parse('2026-12-18T00:00:00Z');
const day = (n: number) => new Date(NOW - n * 86_400_000).toISOString();

it('counts sequences a reply does not end, by status and with an email step, and email sends of the last 30 days by adapter and purpose', () => {
  const report = countExposure(
    [
      { status: 'active', exitConditions: { onEmailEngagement: ['replied'] }, steps: [{ channel: 'email' }] },
      { status: 'active', exitConditions: { onEmailEngagement: ['clicked'] }, steps: [{ channel: 'email' }] },
      { status: 'paused', steps: [{ channel: 'linkedin' }] },
      { status: 'pat@acme.com', exitConditions: { onEmailEngagement: 'replied' } }, // not a list: a reply does not end it; an odd status is not printed
    ],
    [
      { channel: 'email', adapter: 'emma:email', purpose: 'outreach', sentAt: day(1) },
      { channel: 'email', adapter: 'emma:email', purpose: 'transactional', sentAt: day(2) },
      { channel: 'email', adapter: 'sendAsSender:gmail', sentAt: day(29) },
      { channel: 'email', adapter: 'sendAsSender:gmail', sentAt: day(31) },
      { channel: 'linkedin', adapter: 'linkedin:inmail', sentAt: day(1) },
      { channel: 'email', adapter: 'x', sentAt: 'not a date' },
    ],
    NOW,
  );
  expect(report).toEqual({
    sequences: { total: 4, replyDoesNotStop: { total: 3, byStatus: { active: 1, paused: 1, '(other)': 1 }, withEmailStep: 1 } },
    sentEmailLast30Days: {
      total: 3,
      byAdapter: { 'emma:email': { total: 2, outreach: 1, transactional: 1, noPurpose: 0 }, 'sendAsSender:gmail': { total: 1, outreach: 0, transactional: 0, noPurpose: 1 } },
    },
  });
  expect(JSON.stringify(report)).not.toContain('@');
});
