const mockGetSettingConsistent = jest.fn();
jest.mock('../settingsService', () => ({ settingsService: { getSettingConsistent: (...a: any[]) => mockGetSettingConsistent(...a) } }));

import { loadSenderConfigStrict, reserveDirectSend, sendersForMailbox } from '../directSendCap';
import { InMemorySenderUsageTracker } from '../senderUsageTracker';
import type { CrmSender } from '../crmSenderTypes';

const sender = (over: Partial<CrmSender>): CrmSender => ({ id: 's1', email: 'Rep@KeenSight.example', fromName: 'Rep', senderProvider: 'gmail', connectedAccountId: 'rep@keensight.example', ...over });
const config = (senders: CrmSender[]) => async () => ({ senders, defaultSenderId: senders[0]?.id ?? null, defaultLinkedInAccountId: null });
const ONE = ['pat@clinic.example'];

describe('reserveDirectSend: a direct send uses the mailbox daily limit, from the same counter as sequence sends (ENG-3401)', () => {
  it('a paused mailbox (limit 0) refuses with 429 and says it is paused and not to switch mailboxes', async () => {
    const r = await reserveDirectSend('u1', 'rep@keensight.example', ONE, { load: config([sender({ dailyLimit: 0 })]), tracker: new InMemorySenderUsageTracker() });
    expect(r).toEqual(expect.objectContaining({ status: 429, code: 'mailbox_daily_limit' }));
    expect(r!.message).toMatch(/paused/);
    expect(r!.message).toMatch(/do not try another mailbox/i);
  });

  it('a limit of 2 lets one more send through after one sequence send, then refuses, sharing the counter', async () => {
    const tracker = new InMemorySenderUsageTracker();
    const deps = { load: config([sender({ dailyLimit: 2 })]), tracker };
    await tracker.reserveSend('u1', 's1', 2);
    expect(await reserveDirectSend('u1', 'rep@keensight.example', ONE, deps)).toBeNull();
    expect((await reserveDirectSend('u1', 'rep@keensight.example', ONE, deps))?.status).toBe(429);
  });

  it('one slot per distinct recipient across to, cc and bcc: a list cannot step past the limit, and a refused list gives back what it took', async () => {
    const tracker = new InMemorySenderUsageTracker();
    const deps = { load: config([sender({ dailyLimit: 3 })]), tracker };
    expect(await reserveDirectSend('u1', 'rep@keensight.example', ['a@x.example, b@x.example', ['c@x.example'], 'A@x.example'], deps)).toBeNull(); // 3 distinct
    expect((await tracker.getUsage('u1', 's1')).sentCount).toBe(3);
    const t2 = new InMemorySenderUsageTracker();
    const d2 = { load: config([sender({ dailyLimit: 3 })]), tracker: t2 };
    await t2.reserveSend('u1', 's1', 3); // 1 used, 2 left
    const r = await reserveDirectSend('u1', 'rep@keensight.example', ['a@x.example', 'b@x.example', 'c@x.example'], d2);
    expect(r?.status).toBe(429);
    expect(r!.message).toMatch(/3 sends left/);
    expect((await t2.getUsage('u1', 's1')).sentCount).toBe(1); // the two it took were given back
    expect((await reserveDirectSend('u1', 'rep@keensight.example', Array.from({ length: 300 }, (_, i) => `l${i}@x.example`), { load: config([sender({ dailyLimit: 10 })]), tracker: new InMemorySenderUsageTracker() }))?.status).toBe(429);
  });

  it("an apostrophe address is one recipient (o'brien@ is not also counted as brien@)", async () => {
    const tracker = new InMemorySenderUsageTracker();
    expect(await reserveDirectSend('u1', 'rep@keensight.example', ["o'brien@x.example"], { load: config([sender({ dailyLimit: 1 })]), tracker })).toBeNull();
    expect((await tracker.getUsage('u1', 's1')).sentCount).toBe(1);
  });

  it('a hostile list of 40,000 addresses is refused at once, not compared pair by pair', async () => {
    const tracker = new InMemorySenderUsageTracker();
    const to = Array.from({ length: 40_000 }, (_, i) => `a'b${i}@x.example`).join(',');
    const started = Date.now();
    const r = await reserveDirectSend('u1', 'rep@keensight.example', [to], { load: config([sender({ dailyLimit: 5 })]), tracker });
    expect(r).toMatchObject({ status: 429, code: 'mailbox_daily_limit' });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("o'neil@ and neil@ in one send are two recipients, not one (a tail reading must not hide a real person)", async () => {
    const tracker = new InMemorySenderUsageTracker();
    expect((await reserveDirectSend('u1', 'rep@keensight.example', ["o'neil@acme.example, neil@acme.example"], { load: config([sender({ dailyLimit: 1 })]), tracker }))?.status).toBe(429);
    expect(await reserveDirectSend('u1', 'rep@keensight.example', ["o'neil@acme.example, neil@acme.example"], { load: config([sender({ dailyLimit: 2 })]), tracker: new InMemorySenderUsageTracker() })).toBeNull();
  });

  it('matches only MAILBOX entries (Gmail/Outlook) by address or connected account id, case-insensitively, and uses the strictest', async () => {
    expect(sendersForMailbox([sender({}), sender({ id: 's2', email: 'other@x.example', connectedAccountId: 'acct-9' })], 'ACCT-9').map((s) => s.id)).toEqual(['s2']);
    expect(sendersForMailbox([sender({ senderProvider: 'resend', connectedAccountId: undefined })], 'rep@keensight.example')).toEqual([]);
    const r = await reserveDirectSend('u1', 'REP@keensight.example', ONE, { load: config([sender({ dailyLimit: 5 }), sender({ id: 's2', dailyLimit: 0 })]), tracker: new InMemorySenderUsageTracker() });
    expect(r?.status).toBe(429);
  });

  it('no limit configured, or not a configured mailbox sender: unchanged (no counter used)', async () => {
    const tracker = { reserveSend: jest.fn(), releaseSend: jest.fn() };
    expect(await reserveDirectSend('u1', 'rep@keensight.example', ONE, { load: config([sender({})]), tracker })).toBeNull();
    expect(await reserveDirectSend('u1', 'unknown@x.example', ONE, { load: config([sender({ dailyLimit: 0 })]), tracker })).toBeNull();
    expect(tracker.reserveSend).not.toHaveBeenCalled();
  });

  it('strict by default: unreadable settings, a limit that is not a whole number, or a failing counter refuse with 503', async () => {
    expect(await reserveDirectSend('u1', 'rep@keensight.example', ONE, { load: async () => { throw new Error('x'); } })).toEqual(expect.objectContaining({ status: 503, code: 'mailbox_limit_unverified' }));
    for (const bad of ['0', -1, 1.5, NaN] as any[]) {
      expect((await reserveDirectSend('u1', 'rep@keensight.example', ONE, { load: config([sender({ dailyLimit: bad })]), tracker: new InMemorySenderUsageTracker() }))?.status).toBe(503);
    }
    const broken = { reserveSend: jest.fn().mockRejectedValue(new Error('throttled')), releaseSend: jest.fn() };
    expect((await reserveDirectSend('u1', 'rep@keensight.example', ONE, { load: config([sender({ dailyLimit: 10 })]), tracker: broken }))?.status).toBe(503);
  });

  it('a warmup ramp is honoured like for sequence sends', async () => {
    const now = new Date('2026-12-17T12:00:00Z');
    const deps = { load: config([sender({ warmupStartedAt: '2026-12-17T00:00:00Z' })]), tracker: new InMemorySenderUsageTracker(), now };
    for (let i = 0; i < 10; i++) expect(await reserveDirectSend('u1', 'rep@keensight.example', ONE, deps)).toBeNull();
    expect((await reserveDirectSend('u1', 'rep@keensight.example', ONE, deps))?.status).toBe(429);
  });
});

describe('loadSenderConfigStrict: what cannot be read is an error, not "no senders" (Opslane P1)', () => {
  it('reads consistently and normalizes a good value; no settings at all is an empty list', async () => {
    mockGetSettingConsistent.mockResolvedValueOnce({ settingValue: JSON.stringify({ senders: [{ id: 's1', email: 'a@x.example', senderType: 'gmail', connectedAccountId: 'a@x.example', dailyLimit: 0 }] }) });
    expect((await loadSenderConfigStrict('u1')).senders[0]).toEqual(expect.objectContaining({ id: 's1', dailyLimit: 0 }));
    expect(mockGetSettingConsistent).toHaveBeenCalledWith('crm_sender_emails_u1');
    mockGetSettingConsistent.mockResolvedValueOnce(null);
    expect((await loadSenderConfigStrict('u1')).senders).toEqual([]);
  });
  it.each(['{not json', '[]', 'null', '"x"', JSON.stringify({ senders: 'nope' })])('refuses %j', async (value) => {
    mockGetSettingConsistent.mockResolvedValueOnce({ settingValue: value });
    await expect(loadSenderConfigStrict('u1')).rejects.toThrow();
  });
  const stored = (senders: any[]) => mockGetSettingConsistent.mockResolvedValueOnce({ settingValue: JSON.stringify({ senders }) });
  it.each(['0', -1, 2.5, 'ten'])('a stored limit %j on THIS mailbox refuses with 503 (the normalizer would drop it and read no limit)', async (bad) => {
    stored([{ id: 's1', email: 'rep@keensight.example', senderType: 'gmail', connectedAccountId: 'rep@keensight.example', dailyLimit: bad }]);
    expect((await reserveDirectSend('u1', 'rep@keensight.example', ONE, { tracker: new InMemorySenderUsageTracker() }))?.status).toBe(503);
  });
  it("another sender's bad entry does not stop a mailbox that has a clean entry or none (Opslane P1)", async () => {
    const others = [{ id: 'bad', email: 'other@keensight.example', senderType: 'gmail', connectedAccountId: 'other@keensight.example', dailyLimit: '0' }, null, 'junk'];
    stored([...others, { id: 's1', email: 'rep@keensight.example', senderType: 'gmail', connectedAccountId: 'rep@keensight.example', dailyLimit: 0 }]);
    expect((await reserveDirectSend('u1', 'rep@keensight.example', ONE, { tracker: new InMemorySenderUsageTracker() }))?.status).toBe(429); // its own 0 still pauses it
    stored(others);
    expect(await reserveDirectSend('u1', 'free@keensight.example', ONE, { tracker: new InMemorySenderUsageTracker() })).toBeNull(); // not a configured sender: unchanged
  });
  it('a corrupt value makes a direct send refuse with 503 (it must not read as "no limit")', async () => {
    mockGetSettingConsistent.mockResolvedValueOnce({ settingValue: '{broken' });
    expect((await reserveDirectSend('u1', 'rep@keensight.example', ONE))?.status).toBe(503);
  });
});
