import { reserveDirectSend, sendersForMailbox } from '../directSendCap';
import { InMemorySenderUsageTracker } from '../senderUsageTracker';
import type { CrmSender } from '../crmSenderTypes';

const sender = (over: Partial<CrmSender>): CrmSender => ({ id: 's1', email: 'Rep@KeenSight.example', fromName: 'Rep', senderProvider: 'gmail', connectedAccountId: 'rep@keensight.example', ...over });
const config = (senders: CrmSender[]) => async () => ({ senders, defaultSenderId: senders[0]?.id ?? null, defaultLinkedInAccountId: null });

describe('reserveDirectSend: a direct send uses the mailbox daily limit, from the same counter as sequence sends (ENG-3401)', () => {
  it('a paused mailbox (limit 0) refuses with 429 and says it is paused and not to switch mailboxes', async () => {
    const r = await reserveDirectSend('u1', 'rep@keensight.example', { load: config([sender({ dailyLimit: 0 })]), tracker: new InMemorySenderUsageTracker() });
    expect(r).toEqual(expect.objectContaining({ status: 429, code: 'mailbox_daily_limit' }));
    expect(r!.message).toMatch(/paused/);
    expect(r!.message).toMatch(/do not try another mailbox/i);
  });

  it('a limit of 2 lets two sends through and refuses the third, sharing the counter with sequence sends', async () => {
    const tracker = new InMemorySenderUsageTracker();
    const deps = { load: config([sender({ dailyLimit: 2 })]), tracker };
    await tracker.reserveSend('u1', 's1', 2); // one sequence send today already
    expect(await reserveDirectSend('u1', 'rep@keensight.example', deps)).toBeNull();
    const third = await reserveDirectSend('u1', 'rep@keensight.example', deps);
    expect(third).toEqual(expect.objectContaining({ status: 429 }));
    expect(third!.message).toMatch(/2 a day/);
  });

  it('matches the mailbox by its address or its connected account id, case-insensitively, and uses the strictest of two entries', async () => {
    const tracker = new InMemorySenderUsageTracker();
    expect(sendersForMailbox([sender({}), sender({ id: 's2', email: 'other@x.example', connectedAccountId: 'acct-9' })], 'ACCT-9').map((s) => s.id)).toEqual(['s2']);
    const r = await reserveDirectSend('u1', 'REP@keensight.example', { load: config([sender({ dailyLimit: 5 }), sender({ id: 's2', dailyLimit: 0 })]), tracker });
    expect(r?.status).toBe(429);
  });

  it('a mailbox with no limit configured, or not a configured sender, is unchanged (no counter used)', async () => {
    const tracker = { reserveSend: jest.fn() };
    expect(await reserveDirectSend('u1', 'rep@keensight.example', { load: config([sender({})]), tracker })).toBeNull();
    expect(await reserveDirectSend('u1', 'unknown@x.example', { load: config([sender({ dailyLimit: 0 })]), tracker })).toBeNull();
    expect(await reserveDirectSend('u1', undefined, { load: config([sender({ dailyLimit: 0 })]), tracker })).toBeNull();
    expect(tracker.reserveSend).not.toHaveBeenCalled();
  });

  it('strict by default: settings that cannot be read, or a counter that fails, refuse with 503 (nothing is sent)', async () => {
    const failing = async () => { throw new Error('dynamo down'); };
    expect(await reserveDirectSend('u1', 'rep@keensight.example', { load: failing as any })).toEqual(expect.objectContaining({ status: 503, code: 'mailbox_limit_unverified' }));
    const brokenTracker = { reserveSend: jest.fn().mockRejectedValue(new Error('throttled')) };
    expect(await reserveDirectSend('u1', 'rep@keensight.example', { load: config([sender({ dailyLimit: 10 })]), tracker: brokenTracker })).toEqual(expect.objectContaining({ status: 503 }));
  });

  it('a warmup ramp is honoured like for sequence sends', async () => {
    const now = new Date('2026-12-17T12:00:00Z');
    const tracker = new InMemorySenderUsageTracker();
    const deps = { load: config([sender({ warmupStartedAt: '2026-12-17T00:00:00Z' })]), tracker, now };
    for (let i = 0; i < 10; i++) expect(await reserveDirectSend('u1', 'rep@keensight.example', deps)).toBeNull(); // ramp day 1 allows 10
    expect((await reserveDirectSend('u1', 'rep@keensight.example', deps))?.status).toBe(429);
  });
});
